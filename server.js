import http from 'node:http';
import { createClient } from '@libsql/client';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';

if (process.env.VERCEL && !process.env.TURSO_DATABASE_URL) throw new Error('Configure TURSO_DATABASE_URL e TURSO_AUTH_TOKEN antes de usar o aplicativo na Vercel.');
const db = createClient({ url: process.env.TURSO_DATABASE_URL || pathToFileURL(resolve(process.env.DB_PATH || 'amigo.sqlite')).href, authToken: process.env.TURSO_AUTH_TOKEN || undefined });
await db.executeMultiple(`PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL, password TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS groups(id INTEGER PRIMARY KEY, name TEXT NOT NULL, owner INTEGER NOT NULL REFERENCES users(id), date TEXT, place TEXT, budget TEXT, rules TEXT, invite TEXT UNIQUE NOT NULL, state TEXT NOT NULL DEFAULT 'open');
CREATE TABLE IF NOT EXISTS members(group_id INTEGER NOT NULL REFERENCES groups(id), user_id INTEGER NOT NULL REFERENCES users(id), wishes TEXT NOT NULL DEFAULT '', recipient INTEGER REFERENCES users(id), PRIMARY KEY(group_id,user_id));`);
const query=(client,sql,...args)=>client.execute({sql,args});
const get=async(q,...p)=>(await query(db,q,...p)).rows[0], all=async(q,...p)=>(await query(db,q,...p)).rows, run=(q,...p)=>query(db,q,...p);
const token=()=>randomBytes(32).toString('hex');
const passwordHash=(password,salt=randomBytes(16).toString('hex'))=>`${salt}:${scryptSync(password,salt,64).toString('hex')}`;
const verify=(password,stored)=>{const [salt,hash]=stored.split(':'); const a=Buffer.from(hash,'hex'), b=scryptSync(password,salt,64); return a.length===b.length && timingSafeEqual(a,b)};
const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};
const text=(v,max=200)=>String(v??'').trim().slice(0,max);
const cookie=(req)=>Object.fromEntries((req.headers.cookie||'').split(';').map(x=>x.trim().split('=')));
const session=(req)=>get('SELECT users.id,users.name,users.email FROM sessions JOIN users ON users.id=sessions.user_id WHERE token=? AND expires>?',cookie(req).session||'',Date.now());
const groupFor=(id,uid)=>get('SELECT groups.* FROM groups JOIN members ON members.group_id=groups.id WHERE groups.id=? AND members.user_id=?',id,uid);
function body(req){return new Promise((resolve,reject)=>{let data='';req.on('data',c=>{data+=c;if(data.length>20000){reject(Object.assign(new Error('Dados muito grandes.'),{status:413}));req.destroy()}});req.on('end',()=>{try{resolve(data?JSON.parse(data):{})}catch{reject(Object.assign(new Error('Dados inválidos.'),{status:400}))}});req.on('error',reject)})}
function send(res,status,data,headers={}){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',...headers});res.end(JSON.stringify(data))}
const server=http.createServer(async(req,res)=>{try{
 const url=new URL(req.url,'http://localhost'); const path=url.pathname;
 if(!path.startsWith('/api/')){const file=path==='/style.css'?'style.css':path==='/app.js'?'app.js':'index.html';const data=await readFile(new URL(`./public/${file}`,import.meta.url));res.writeHead(200,{'Content-Type':file.endsWith('.css')?'text/css; charset=utf-8':file.endsWith('.js')?'text/javascript; charset=utf-8':'text/html; charset=utf-8','X-Content-Type-Options':'nosniff'});return res.end(data)}
 const b=req.method==='POST'?await body(req):{};
 if(path==='/api/register'&&req.method==='POST'){
  const name=text(b.name,80),email=text(b.email,200).toLowerCase(),password=String(b.password||'');
  if(!name||!/^\S+@\S+\.\S+$/.test(email)||password.length<8||password.length>200)fail(400,'Informe nome, e-mail válido e senha de pelo menos 8 caracteres.');
  if(await get('SELECT id FROM users WHERE email=?',email))fail(409,'Este e-mail já está cadastrado.');
  const result=await run('INSERT INTO users(name,email,password) VALUES(?,?,?)',name,email,passwordHash(password));const t=token();await run('INSERT INTO sessions VALUES(?,?,?)',t,Number(result.lastInsertRowid),Date.now()+30*86400000);return send(res,200,{ok:true},{'Set-Cookie':`session=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${(process.env.SECURE_COOKIE==='1'||process.env.VERCEL)?'; Secure':''}`});
 }
 if(path==='/api/login'&&req.method==='POST'){const user=await get('SELECT * FROM users WHERE email=?',text(b.email,200).toLowerCase());if(!user||!verify(String(b.password||''),user.password))fail(401,'E-mail ou senha incorretos.');const t=token();await run('INSERT INTO sessions VALUES(?,?,?)',t,user.id,Date.now()+30*86400000);return send(res,200,{ok:true},{'Set-Cookie':`session=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${(process.env.SECURE_COOKIE==='1'||process.env.VERCEL)?'; Secure':''}`})}
 if(path==='/api/me')return send(res,200,{user:(await session(req))||null});
 const user=await session(req);if(!user)fail(401,'Entre na sua conta para continuar.');
 if(path==='/api/logout'&&req.method==='POST'){await run('DELETE FROM sessions WHERE token=?',cookie(req).session||'');return send(res,200,{ok:true},{'Set-Cookie':'session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'})}
 if(path==='/api/groups'&&req.method==='GET')return send(res,200,{groups:await all(`SELECT g.id,g.name,g.date,g.state,(SELECT count(*) FROM members m WHERE m.group_id=g.id) count FROM groups g JOIN members me ON me.group_id=g.id WHERE me.user_id=? ORDER BY g.id DESC`,user.id)});
 if(path==='/api/groups'&&req.method==='POST') {const name=text(b.name,100);if(!name)fail(400,'Escolha um nome para o grupo.');const invite=token();const tx=await db.transaction('write');try{const r=await query(tx,'INSERT INTO groups(name,owner,date,place,budget,rules,invite) VALUES(?,?,?,?,?,?,?)',name,user.id,text(b.date,30),text(b.place,200),text(b.budget,100),text(b.rules,500),invite);await query(tx,'INSERT INTO members(group_id,user_id) VALUES(?,?)',Number(r.lastInsertRowid),user.id);await tx.commit();return send(res,200,{id:Number(r.lastInsertRowid)})}catch(e){await tx.rollback();throw e}finally{tx.close()}}
 if(path==='/api/join'&&req.method==='POST'){const tx=await db.transaction('write');try{const g=(await query(tx,'SELECT id,state FROM groups WHERE invite=?',text(b.invite,100))).rows[0];if(!g)fail(404,'Convite inválido ou revogado.');if(g.state!=='open')fail(400,'Este grupo já foi sorteado.');await query(tx,'INSERT OR IGNORE INTO members(group_id,user_id) VALUES(?,?)',g.id,user.id);await tx.commit();return send(res,200,{id:g.id})}catch(e){await tx.rollback();throw e}finally{tx.close()}}
 const match=path.match(/^\/api\/groups\/(\d+)(?:\/(wishes|draw|reveal|invite))?$/);if(match){const id=Number(match[1]), action=match[2],g=await groupFor(id,user.id);if(!g)fail(404,'Grupo não encontrado.');
  if(!action&&req.method==='GET'){const members=await all('SELECT u.id,u.name FROM members m JOIN users u ON u.id=m.user_id WHERE m.group_id=? ORDER BY u.name',id);const me=await get('SELECT wishes FROM members WHERE group_id=? AND user_id=?',id,user.id);return send(res,200,{group:{id:g.id,name:g.name,date:g.date,place:g.place,budget:g.budget,rules:g.rules,state:g.state,owner:g.owner===user.id,invite:g.owner===user.id&&g.state==='open'?g.invite:null},members,wishes:me.wishes})}
  if(action==='wishes'&&req.method==='POST'){await run('UPDATE members SET wishes=? WHERE group_id=? AND user_id=?',text(b.wishes,3000),id,user.id);return send(res,200,{ok:true})}
  if(action==='invite'&&req.method==='POST'){if(g.owner!==user.id||g.state!=='open')fail(403,'Não é possível renovar este convite.');const t=token();await run('UPDATE groups SET invite=? WHERE id=?',t,id);return send(res,200,{invite:t})}
  if(action==='draw'&&req.method==='POST'){if(g.owner!==user.id)fail(403,'Somente quem criou o grupo pode sortear.');const tx=await db.transaction('write');try{const fresh=(await query(tx,'SELECT state FROM groups WHERE id=?',id)).rows[0];if(fresh.state!=='open')fail(409,'Este grupo já foi sorteado.');const ids=(await query(tx,'SELECT user_id FROM members WHERE group_id=? ORDER BY user_id',id)).rows.map(x=>x.user_id);if(ids.length<3)fail(400,'São necessárias pelo menos três pessoas.');let shuffled,attempt=0;do{shuffled=[...ids];for(let i=shuffled.length-1;i>0;i--){const j=randomInt(i+1);[shuffled[i],shuffled[j]]=[shuffled[j],shuffled[i]]}attempt++}while(shuffled.some((x,i)=>x===ids[i])&&attempt<1000);if(shuffled.some((x,i)=>x===ids[i]))fail(503,'Não foi possível concluir o sorteio. Tente novamente.');for(let i=0;i<ids.length;i++)await query(tx,'UPDATE members SET recipient=? WHERE group_id=? AND user_id=?',shuffled[i],id,ids[i]);await query(tx,"UPDATE groups SET state='drawn' WHERE id=?",id);await tx.commit();return send(res,200,{ok:true})}catch(e){await tx.rollback();throw e}finally{tx.close()}}
  if(action==='reveal'&&req.method==='GET'){if(g.state!=='drawn')fail(400,'O sorteio ainda não aconteceu.');const recipient=await get('SELECT u.name,m.wishes FROM members mine JOIN users u ON u.id=mine.recipient JOIN members m ON m.group_id=mine.group_id AND m.user_id=u.id WHERE mine.group_id=? AND mine.user_id=?',id,user.id);return send(res,200,{recipient})}
 }
 fail(404,'Página não encontrada.');
}catch(e){if(!res.headersSent)send(res,e.status||500,{error:e.status?e.message:'Não foi possível concluir. Tente novamente.'});}});
server.listen(Number(process.env.PORT||3000),()=>console.log(`MEU AMIGO SECRETO em http://localhost:${process.env.PORT||3000}`));
