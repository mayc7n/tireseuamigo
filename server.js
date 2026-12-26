import { catalogStores, getCatalog } from './catalog.js';
import http from 'node:http';
import { createClient } from '@libsql/client';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as oidc from 'openid-client';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { randomBytes, randomInt, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { parseGift } from './gifts.js';

if (process.env.VERCEL && !process.env.TURSO_DATABASE_URL) throw new Error('Configure TURSO_DATABASE_URL e TURSO_AUTH_TOKEN antes de usar o aplicativo na Vercel.');
const db = createClient({ url: process.env.TURSO_DATABASE_URL || pathToFileURL(resolve(process.env.DB_PATH || 'amigo.sqlite')).href, authToken: process.env.TURSO_AUTH_TOKEN || undefined });
await db.executeMultiple(`PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL, password TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS groups(id INTEGER PRIMARY KEY, name TEXT NOT NULL, owner INTEGER NOT NULL REFERENCES users(id), date TEXT, place TEXT, budget TEXT, rules TEXT, invite TEXT UNIQUE NOT NULL, state TEXT NOT NULL DEFAULT 'open');
CREATE TABLE IF NOT EXISTS members(group_id INTEGER NOT NULL REFERENCES groups(id), user_id INTEGER NOT NULL REFERENCES users(id), wishes TEXT NOT NULL DEFAULT '', recipient INTEGER REFERENCES users(id), PRIMARY KEY(group_id,user_id));
CREATE TABLE IF NOT EXISTS gift_links(
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 group_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
 url TEXT NOT NULL, title TEXT NOT NULL, store TEXT NOT NULL,
 FOREIGN KEY(group_id,user_id) REFERENCES members(group_id,user_id) ON DELETE CASCADE,
 UNIQUE(group_id,user_id,url)
);
CREATE TABLE IF NOT EXISTS identities(provider TEXT NOT NULL, subject TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id), PRIMARY KEY(provider,subject));
CREATE TABLE IF NOT EXISTS oauth_attempts(state TEXT PRIMARY KEY, provider TEXT NOT NULL, nonce TEXT NOT NULL, verifier TEXT, invite TEXT, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS login_attempts(identity TEXT PRIMARY KEY, attempts INTEGER NOT NULL, expires INTEGER NOT NULL);`);
const query=(client,sql,...args)=>client.execute({sql,args});
const get=async(q,...p)=>(await query(db,q,...p)).rows[0], all=async(q,...p)=>(await query(db,q,...p)).rows, run=(q,...p)=>query(db,q,...p);
const token=()=>randomBytes(32).toString('hex');
const derivePassword=promisify(scrypt);
const passwordHash=async(password,salt=randomBytes(16).toString('hex'))=>`${salt}:${(await derivePassword(password,salt,64)).toString('hex')}`;
const verify=async(password,stored)=>{const [salt,hash]=stored.split(':');if(!salt||!hash)return false;const a=Buffer.from(hash,'hex'),b=await derivePassword(password,salt,64);return a.length===b.length && timingSafeEqual(a,b)};
const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};
const text=(v,max=200)=>String(v??'').trim().slice(0,max);
const cookie=(req)=>Object.fromEntries((req.headers.cookie||'').split(';').map(x=>x.trim().split('=')));
const session=(req)=>get('SELECT users.id,users.name,users.email FROM sessions JOIN users ON users.id=sessions.user_id WHERE token=? AND expires>?',cookie(req).session||'',Date.now());
const groupFor=(id,uid)=>get('SELECT groups.* FROM groups JOIN members ON members.group_id=groups.id WHERE groups.id=? AND members.user_id=?',id,uid);
async function giftsFor(client,groupId,userId) {
 return (await query(client,
  'SELECT id,url,title,store FROM gift_links WHERE group_id=? AND user_id=? ORDER BY id DESC',
  groupId,userId)).rows;
}

async function updateGifts(groupId,userId,data) {
 const removing = Object.hasOwn(data,'remove');
 if (removing && (!Number.isSafeInteger(data.remove) || data.remove<1)) fail(400,'Escolha um presente válido.');
 const gift = removing ? null : parseGift({url:data.url,title:data.title});
 const tx = await db.transaction('write');
 try {
  // A pessoa pode ter saído entre a autorização inicial e o início da transação.
  const member = await query(tx,'SELECT 1 FROM members WHERE group_id=? AND user_id=?',groupId,userId);
  if (!member.rows.length) fail(404,'Grupo não encontrado.');
  if (removing) {
   const deleted = await query(tx,'DELETE FROM gift_links WHERE group_id=? AND user_id=? AND id=?',groupId,userId,data.remove);
   if (!deleted.rowsAffected) fail(404,'Presente não encontrado na sua lista.');
  } else {
   const links = await giftsFor(tx,groupId,userId);
   if (links.some(item=>item.url===gift.url)) fail(409,'Esse link já está na sua lista.');
   if (links.length>=12) fail(400,'Sua lista já tem 12 links. Remova um antes de adicionar outro.');
   await query(tx,'INSERT INTO gift_links(group_id,user_id,url,title,store) VALUES(?,?,?,?,?)',
    groupId,userId,gift.url,gift.title,gift.store);
  }
  const gifts = await giftsFor(tx,groupId,userId);
  await tx.commit();
  return gifts;
 } catch (error) {
  if (!tx.closed) await tx.rollback();
  throw error;
 } finally {tx.close()}
}
function body(req){return new Promise((resolve,reject)=>{
 const chunks=[];let length=0;
 req.on('data',chunk=>{length+=chunk.length;if(length<=20000)chunks.push(chunk)});
 req.on('end',()=>{
  if(length>20000)return reject(Object.assign(new Error('Dados muito grandes.'),{status:413}));
  try{const value=length?JSON.parse(Buffer.concat(chunks).toString('utf8')):{};if(!value||typeof value!=='object'||Array.isArray(value))throw new Error();resolve(value)}
  catch{return reject(Object.assign(new Error('Dados inválidos.'),{status:400}))}
 });req.on('error',reject);
})}
function send(res,status,data,headers={}){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',...headers});res.end(JSON.stringify(data))}
const authOrigin=()=>process.env.AUTH_ORIGIN || (process.env.VERCEL?'https://tireseuamigo.vercel.app':`http://localhost:${process.env.PORT||3000}`);
// O ID público do botão só é válido na origem cadastrada no Google.
const productionGoogleId = '449373423225-3bocck6jl5counmc286ermlrjbtsv2ui.apps.googleusercontent.com';
const configuredGoogleId = process.env.GOOGLE_CLIENT_ID?.trim();
const googleClientId = configuredGoogleId ?? (
 process.env.VERCEL_ENV === 'production' && authOrigin() === 'https://tireseuamigo.vercel.app'
  ? productionGoogleId : undefined
);
const available = () => Boolean(configuredGoogleId && process.env.GOOGLE_CLIENT_SECRET);
const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
const secureCookie = process.env.VERCEL || process.env.SECURE_COOKIE === '1' ? '; Secure' : '';

async function googleSession(claims, nonce) {
 if (!claims.sub || typeof claims.sub !== 'string') fail(401, 'Não foi possível identificar sua conta.');
 const tx = await db.transaction('write');
 try {
  if (nonce) {
   const consumed = await query(tx,
    "DELETE FROM oauth_attempts WHERE state=? AND provider='google-popup' AND expires>? RETURNING state",
    nonce, Date.now());
   if (!consumed.rows.length) fail(401, 'O login expirou. Abra a tela de entrada novamente.');
  }
  const identity = await query(tx, "SELECT user_id FROM identities WHERE provider='google' AND subject=?", claims.sub);
  let id = identity.rows[0]?.user_id;
  if (!id) {
   // O identificador do Google é independente das contas de senha.
   const display = text(claims.name, 80) || 'Participante';
   const created = await query(tx, 'INSERT INTO users(name,email,password) VALUES(?,?,?)',
    display, 'social-' + token() + '@accounts.invalid', 'social-only');
   id = Number(created.lastInsertRowid);
   await query(tx, "INSERT INTO identities(provider,subject,user_id) VALUES('google',?,?)", claims.sub, id);
  }
  const sessionToken = token();
  await query(tx, 'INSERT INTO sessions VALUES(?,?,?)', sessionToken, id, Date.now()+30*86400000);
  await tx.commit();
  return `session=${sessionToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secureCookie}`;
 } catch (error) {
  if (!tx.closed) await tx.rollback();
  throw error;
 } finally { tx.close(); }
}

async function handleGooglePopup(req, res, path) {
 if (!googleClientId) fail(503, 'O login com Google ainda não está configurado.');
 if (req.method !== 'POST' || req.headers.origin !== new URL(authOrigin()).origin ||
     req.headers['content-type']?.split(';')[0] !== 'application/json') {
  fail(403, 'Abra o login no próprio aplicativo.');
 }
 const data = await body(req);
 const cookieOptions = 'HttpOnly; SameSite=Strict; Path=/api/auth/google/' + secureCookie;
 if (path.endsWith('/nonce')) {
  const nonce = token();
  await db.batch([
   {sql:'DELETE FROM oauth_attempts WHERE expires<=?',args:[Date.now()]},
   {sql:"INSERT INTO oauth_attempts(state,provider,nonce,expires) VALUES(?,'google-popup',?,?)",
    args:[nonce,nonce,Date.now()+900000]}
  ], 'write');
  return send(res,200,{nonce},{'Set-Cookie':`google_nonce=${nonce}; Max-Age=900; ${cookieOptions}`});
 }
 const nonce = cookie(req).google_nonce;
 if (!nonce || typeof data.credential !== 'string') fail(401, 'Abra o login com Google novamente.');
 let claims;
 try {
  const result = await jwtVerify(data.credential, googleKeys, {
   issuer:['https://accounts.google.com','accounts.google.com'],
   audience:googleClientId, algorithms:['RS256'], requiredClaims:['sub','iat','exp','nonce']
  });
  claims = result.payload;
 } catch {
  fail(401, 'Não foi possível confirmar sua conta Google. Tente novamente.');
 }
 if (claims.nonce !== nonce) fail(401, 'Abra o login com Google novamente.');
 const sessionCookie = await googleSession(claims,nonce);
 return send(res,200,{ok:true},{'Set-Cookie':[sessionCookie,`google_nonce=; Max-Age=0; ${cookieOptions}`]});
}
async function providerConfig(){
 if(!available()) fail(503,'O login com Google ainda não está configurado.');
 const config=await oidc.discovery(new URL('https://accounts.google.com'),process.env.GOOGLE_CLIENT_ID,process.env.GOOGLE_CLIENT_SECRET);
 oidc.enableNonRepudiationChecks(config);
 return config;
}
const loginKey=(email)=>createHash('sha256').update(email).digest('hex');
async function countLoginAttempt(email){
 const now=Date.now(),key=loginKey(email),tx=await db.transaction('write');
 try{
  await query(tx,'DELETE FROM login_attempts WHERE expires<=?',now);
  const row=(await query(tx,`INSERT INTO login_attempts(identity,attempts,expires) VALUES(?,1,?) ON CONFLICT(identity) DO UPDATE SET attempts=CASE WHEN expires<=? THEN 1 ELSE attempts+1 END, expires=CASE WHEN expires<=? THEN ? ELSE expires END RETURNING attempts`,key,now+900000,now,now,now+900000)).rows[0];
  await tx.commit();if(row.attempts>10)fail(429,'Muitas tentativas. Aguarde 15 minutos e tente novamente.');
 }catch(e){if(!tx.closed)await tx.rollback();throw e}finally{tx.close()}
}
function redirect(res,where,headers={}){res.writeHead(302,{Location:where,'Cache-Control':'no-store',...headers});res.end()}
const server=http.createServer(async(req,res)=>{try{
 const url=new URL(req.url,'http://localhost'); const path=url.pathname;
 if(!path.startsWith('/api/')){const file=['/style.css','/app.js','/vitrine.css','/vitrine.js'].includes(path)?path.slice(1):'index.html';const data=await readFile(new URL(`./public/${file}`,import.meta.url));res.writeHead(200,{'Content-Type':file.endsWith('.css')?'text/css; charset=utf-8':file.endsWith('.js')?'text/javascript; charset=utf-8':'text/html; charset=utf-8','X-Content-Type-Options':'nosniff'});return res.end(data)}
 if(path==='/api/invite'&&req.method==='GET'){
  const invite=text(url.searchParams.get('token'),100);
  const preview=await get(`SELECT g.name,u.name AS organizer,g.date,g.place,g.budget,g.rules FROM groups g JOIN users u ON u.id=g.owner WHERE g.invite=? AND g.state='open'`,invite);
  if(!preview)fail(404,'Convite inválido, revogado ou encerrado.');
  return send(res,200,{group:preview});
 }
 if(path==='/api/auth/providers'&&req.method==='GET')return send(res,200,
  googleClientId && !available() ? {google:true,googleClientId} : {google:available()});
 if (path==='/api/auth/google/nonce' || path==='/api/auth/google/credential') {
  return await handleGooglePopup(req,res,path);
 }
 const authRoute=path.match(/^\/api\/auth\/(google)\/(start|callback)$/);
 if(authRoute){const [,provider,action]=authRoute;const callback=authOrigin()+'/api/auth/'+provider+'/callback';
  if(action==='start'&&req.method==='GET'){if(process.env.VERCEL){const canonical=new URL(authOrigin());if((req.headers.host||'').toLowerCase()!==canonical.host.toLowerCase())return redirect(res,canonical.origin+url.pathname+url.search)}const config=await providerConfig(provider),state=oidc.randomState(),nonce=oidc.randomNonce(),verifier=oidc.randomPKCECodeVerifier();const invite=text(url.searchParams.get('invite'),100);await run('DELETE FROM oauth_attempts WHERE expires<?',Date.now());await run('INSERT INTO oauth_attempts VALUES(?,?,?,?,?,?)',state,provider,nonce,verifier,invite,Date.now()+600000);const params={redirect_uri:callback,scope:'openid email profile',state,nonce};if(verifier){params.code_challenge=await oidc.calculatePKCECodeChallenge(verifier);params.code_challenge_method='S256'}const authUrl=oidc.buildAuthorizationUrl(config,params);return redirect(res,authUrl.href,{'Set-Cookie':`oauth_state=${state}; HttpOnly; ${process.env.VERCEL?'Secure; ':''}SameSite=Lax; Path=/api/auth/; Max-Age=600`})}
  if(action==='callback'&&req.method==='GET'){const form=url.searchParams;const state=form.get('state')||'';if(!state||cookie(req).oauth_state!==state)fail(400,'Não foi possível validar a solicitação de login.');const attempt=(await query(db,'DELETE FROM oauth_attempts WHERE state=? AND provider=? AND expires>? RETURNING *',state,provider,Date.now())).rows[0];if(!attempt)fail(400,'Esta tentativa de login expirou.');if(form.has('error')){const query=new URLSearchParams({auth_error:'cancelado'});if(attempt.invite)query.set('convite',attempt.invite);return redirect(res,'/?'+query.toString(),{'Set-Cookie':`oauth_state=; HttpOnly; Path=/api/auth/; Max-Age=0${process.env.VERCEL?'; Secure; SameSite=Lax':''}`})}const config=await providerConfig(provider);const responseUrl=new URL(callback);for(const [k,v] of form)responseUrl.searchParams.append(k,v);const result=await oidc.authorizationCodeGrant(config,responseUrl,{expectedState:state,expectedNonce:attempt.nonce,...(attempt.verifier?{pkceCodeVerifier:attempt.verifier}:{})},{redirect_uri:callback});const sessionCookie = await googleSession(result.claims());
   return redirect(res,attempt.invite?'/?convite='+encodeURIComponent(attempt.invite):'/',{
    'Set-Cookie':[sessionCookie,'oauth_state=; HttpOnly; Path=/api/auth/; Max-Age=0; SameSite=Lax'+secureCookie]
   });
  }
  fail(405,'Método não permitido.');
 }
 const b=req.method==='POST'?await body(req):{};
 if(path==='/api/register'&&req.method==='POST'){
  const name=text(b.name,80),email=text(b.email,200).toLowerCase(),password=String(b.password||'');
  if(!name||!/^\S+@\S+\.\S+$/.test(email)||password.length<8||password.length>200)fail(400,'Informe nome, e-mail válido e senha de pelo menos 8 caracteres.');
  const hashed=await passwordHash(password),t=token(),tx=await db.transaction('write');
  try{
   if((await query(tx,'SELECT id FROM users WHERE email=?',email)).rows.length)fail(409,'Este e-mail já está cadastrado.');
   const result=await query(tx,'INSERT INTO users(name,email,password) VALUES(?,?,?)',name,email,hashed);
   await query(tx,'INSERT INTO sessions VALUES(?,?,?)',t,Number(result.lastInsertRowid),Date.now()+30*86400000);
   await tx.commit();return send(res,200,{ok:true},{'Set-Cookie':`session=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${(process.env.SECURE_COOKIE==='1'||process.env.VERCEL)?'; Secure':''}`});
  }catch(e){if(!tx.closed)await tx.rollback();throw e}finally{tx.close()}
 }
 if(path==='/api/login'&&req.method==='POST'){
  const email=text(b.email,200).toLowerCase(),password=String(b.password||'');
  if(!email||password.length>200)fail(401,'E-mail ou senha incorretos.');
  await countLoginAttempt(email);
  const user=await get('SELECT * FROM users WHERE email=?',email);
  // Always derive a key so nonexistent accounts follow the same expensive path.
  const matches=await verify(password,user?.password ?? `${'00'.repeat(16)}:${'00'.repeat(64)}`);
  if(!user||!matches)fail(401,'E-mail ou senha incorretos.');
  await run('DELETE FROM login_attempts WHERE identity=?',loginKey(email));
  const t=token();await run('INSERT INTO sessions VALUES(?,?,?)',t,user.id,Date.now()+30*86400000);
  return send(res,200,{ok:true},{'Set-Cookie':`session=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${(process.env.SECURE_COOKIE==='1'||process.env.VERCEL)?'; Secure':''}`});
 }
 if(path==='/api/me')return send(res,200,{user:(await session(req))||null});
 const user=await session(req);if(!user)fail(401,'Entre na sua conta para continuar.');
 if(path==='/api/logout'&&req.method==='POST'){await run('DELETE FROM sessions WHERE token=?',cookie(req).session||'');return send(res,200,{ok:true},{'Set-Cookie':'session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'})}
 if(path==='/api/groups'&&req.method==='GET')return send(res,200,{groups:await all(`SELECT g.id,g.name,g.date,g.state,(SELECT count(*) FROM members m WHERE m.group_id=g.id) count FROM groups g JOIN members me ON me.group_id=g.id WHERE me.user_id=? ORDER BY g.id DESC`,user.id)});
 if(path==='/api/groups'&&req.method==='POST') {const name=text(b.name,100);if(!name)fail(400,'Escolha um nome para o grupo.');const invite=token();const tx=await db.transaction('write');try{const r=await query(tx,'INSERT INTO groups(name,owner,date,place,budget,rules,invite) VALUES(?,?,?,?,?,?,?)',name,user.id,text(b.date,30),text(b.place,200),text(b.budget,100),text(b.rules,500),invite);await query(tx,'INSERT INTO members(group_id,user_id) VALUES(?,?)',Number(r.lastInsertRowid),user.id);await tx.commit();return send(res,200,{id:Number(r.lastInsertRowid)})}catch(e){await tx.rollback();throw e}finally{tx.close()}}
 if(path==='/api/join'&&req.method==='POST'){const tx=await db.transaction('write');try{const g=(await query(tx,'SELECT id,state FROM groups WHERE invite=?',text(b.invite,100))).rows[0];if(!g)fail(404,'Convite inválido ou revogado.');if(g.state!=='open')fail(400,'Este grupo já foi sorteado.');await query(tx,'INSERT OR IGNORE INTO members(group_id,user_id) VALUES(?,?)',g.id,user.id);await tx.commit();return send(res,200,{id:g.id})}catch(e){await tx.rollback();throw e}finally{tx.close()}}
 const match=path.match(/^\/api\/groups\/(\d+)(?:\/(wishes|draw|reveal|invite|leave|gifts|catalog))?$/);if(match){const id=Number(match[1]), action=match[2],g=await groupFor(id,user.id);if(!g)fail(404,'Grupo não encontrado.');
  if(!action&&req.method==='GET'){
   const members=await all('SELECT u.id,u.name FROM members m JOIN users u ON u.id=m.user_id WHERE m.group_id=? ORDER BY u.name',id);
   const me=await get('SELECT wishes FROM members WHERE group_id=? AND user_id=?',id,user.id);
   if(!me)fail(404,'Grupo não encontrado.');
   return send(res,200,{group:{id:g.id,name:g.name,date:g.date,place:g.place,budget:g.budget,rules:g.rules,state:g.state,owner:g.owner===user.id,invite:g.owner===user.id&&g.state==='open'?g.invite:null},members,wishes:me.wishes,gifts:await giftsFor(db,id,user.id)});
  }
  if(action==='catalog'&&req.method==='GET'){
   const q=(url.searchParams.get('q')||'').trim();
   const store=url.searchParams.get('store');
   if(store&&!catalogStores.includes(store))fail(400,'Escolha uma loja da lista.');
   if(q.length<2||q.length>100)fail(400,'Digite entre 2 e 100 caracteres para buscar.');
   return send(res,200,await getCatalog(q,store));
  }
  if(action==='gifts'&&req.method==='POST')return send(res,200,{gifts:await updateGifts(id,user.id,b)});
  if(action==='leave'&&req.method==='POST'){
   const tx=await db.transaction('write');
   try{
    const fresh=(await query(tx,'SELECT owner,state FROM groups WHERE id=?',id)).rows[0];
    if(fresh.owner===user.id)fail(403,'Quem criou o grupo não pode sair por aqui.');
    if(fresh.state!=='open')fail(409,'O grupo já foi sorteado. Entre em contato com a organização.');
    await query(tx,'DELETE FROM gift_links WHERE group_id=? AND user_id=?',id,user.id);
    await query(tx,'DELETE FROM members WHERE group_id=? AND user_id=?',id,user.id);
    await tx.commit();return send(res,200,{ok:true});
   }catch(e){if(!tx.closed)await tx.rollback();throw e}finally{tx.close()}
  }
  if(action==='wishes'&&req.method==='POST'){await run('UPDATE members SET wishes=? WHERE group_id=? AND user_id=?',text(b.wishes,3000),id,user.id);return send(res,200,{ok:true})}
  if(action==='invite'&&req.method==='POST'){
   if(g.owner!==user.id)fail(403,'Não é possível renovar este convite.');
   const tx=await db.transaction('write');try{
    const fresh=(await query(tx,'SELECT state FROM groups WHERE id=?',id)).rows[0];
    if(fresh.state!=='open')fail(403,'Não é possível renovar este convite.');
    const t=token();await query(tx,'UPDATE groups SET invite=? WHERE id=?',t,id);await tx.commit();return send(res,200,{invite:t});
   }catch(e){if(!tx.closed)await tx.rollback();throw e}finally{tx.close()}
  }
  if(action==='draw'&&req.method==='POST'){if(g.owner!==user.id)fail(403,'Somente quem criou o grupo pode sortear.');const tx=await db.transaction('write');try{const fresh=(await query(tx,'SELECT state FROM groups WHERE id=?',id)).rows[0];if(fresh.state!=='open')fail(409,'Este grupo já foi sorteado.');const ids=(await query(tx,'SELECT user_id FROM members WHERE group_id=? ORDER BY user_id',id)).rows.map(x=>x.user_id);if(ids.length<3)fail(400,'São necessárias pelo menos três pessoas.');let shuffled,attempt=0;do{shuffled=[...ids];for(let i=shuffled.length-1;i>0;i--){const j=randomInt(i+1);[shuffled[i],shuffled[j]]=[shuffled[j],shuffled[i]]}attempt++}while(shuffled.some((x,i)=>x===ids[i])&&attempt<1000);if(shuffled.some((x,i)=>x===ids[i]))fail(503,'Não foi possível concluir o sorteio. Tente novamente.');for(let i=0;i<ids.length;i++)await query(tx,'UPDATE members SET recipient=? WHERE group_id=? AND user_id=?',shuffled[i],id,ids[i]);await query(tx,"UPDATE groups SET state='drawn' WHERE id=?",id);await tx.commit();return send(res,200,{ok:true})}catch(e){await tx.rollback();throw e}finally{tx.close()}}
  if(action==='reveal'&&req.method==='GET'){
   if(g.state!=='drawn')fail(400,'O sorteio ainda não aconteceu.');
   const recipient=await get('SELECT u.id,u.name,m.wishes FROM members mine JOIN users u ON u.id=mine.recipient JOIN members m ON m.group_id=mine.group_id AND m.user_id=u.id WHERE mine.group_id=? AND mine.user_id=?',id,user.id);
   if(!recipient)fail(404,'Resultado não encontrado.');
   return send(res,200,{recipient:{name:recipient.name,wishes:recipient.wishes,gifts:await giftsFor(db,id,recipient.id)}});
  }
 }
 fail(404,'Página não encontrada.');
}catch(e){if(!res.headersSent)send(res,e.status||500,{error:e.status?e.message:'Não foi possível concluir. Tente novamente.'});}});
server.listen(Number(process.env.PORT||3000),()=>console.log(`MEU AMIGO SECRETO em http://localhost:${process.env.PORT||3000}`));
