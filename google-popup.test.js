import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';

test('Google com ID público valida o token e recupera a mesma conta sem vincular por e-mail', {timeout:20000}, async t => {
 const dir = mkdtempSync(join(tmpdir(), 'google-popup-'));
 const {privateKey,publicKey}=await generateKeyPair('RS256');
 const keys=[{...await exportJWK(publicKey),kid:'test-key',alg:'RS256'}];
 // Somente o processo de teste recebe a chave pública local no lugar do endpoint do Google.
 const mock=join(dir,'google-keys.mjs');
 writeFileSync(mock,`globalThis.fetch = async url => {
  if (String(url)!=='https://www.googleapis.com/oauth2/v3/certs') throw new Error('URL inesperada');
  return Response.json(${JSON.stringify({keys})});
 };`);
 const port=String(30000+Math.floor(Math.random()*20000));
 const origin='http://127.0.0.1:'+port;
 const clientId='test.apps.googleusercontent.com';
 const server=spawn(process.execPath,['--import',pathToFileURL(mock).href,'server.js'],{
  env:{...process.env,PORT:port,DB_PATH:join(dir,'popup.sqlite'),VERCEL:'',AUTH_ORIGIN:origin,
   TURSO_DATABASE_URL:'',TURSO_AUTH_TOKEN:'',GOOGLE_CLIENT_ID:clientId,GOOGLE_CLIENT_SECRET:''}
 });
 t.after(async()=>{
  if(server.exitCode===null && server.signalCode===null){
   const exit=once(server,'exit');
   server.kill();
   await exit;
  }
  rmSync(dir,{recursive:true,force:true,maxRetries:6,retryDelay:100});
 });
 await Promise.race([once(server.stdout,'data'),once(server,'exit').then(()=>{throw Error('Servidor não iniciou')})]);
 async function request(path,data,cookie='',source=origin){
  const res=await fetch(origin+'/api/'+path,{
   method:data?'POST':'GET',headers:{cookie,origin:source,'content-type':'application/json'},
   body:data?JSON.stringify(data):undefined
  });
  return {status:res.status,cookie:res.headers.get('set-cookie')?.split(';')[0],data:await res.json()};
 }
 const sign=(nonce,audience=clientId)=>new SignJWT({name:'Ana do Google',nonce,email:'ana@example.test'})
  .setProtectedHeader({alg:'RS256',kid:'test-key'}).setIssuedAt().setIssuer('https://accounts.google.com')
  .setAudience(audience).setSubject('google-user-1').setExpirationTime('5m').sign(privateKey);
 const login='auth/google/credential';
 const start='auth/google/nonce';
 assert.deepEqual((await request('auth/providers')).data,{google:true,googleClientId:clientId});
 const local=await request('register',{name:'Ana local',email:'ana@example.test',password:'teste-local'});
 const localId=(await request('me',undefined,local.cookie)).data.user.id;
 const first=await request(start,{});
 const nonce=first.data.nonce;
 const valid={credential:await sign(nonce)};
 assert.equal((await request(login,valid)).status,401);
 assert.equal((await request(login,valid,first.cookie,'https://other.example')).status,403);
 assert.equal((await request(login,{credential:await sign(nonce,'other')},first.cookie)).status,401);
 assert.equal((await request(login,{credential:await sign('other')},first.cookie)).status,401);
 const session=await request(login,valid,first.cookie);
 assert.equal(session.status,200);
 const user=(await request('me',undefined,session.cookie)).data.user;
 assert.equal(user.name,'Ana do Google');
 assert.notEqual(user.id,localId);
 assert.equal((await request(login,valid,first.cookie)).status,401);
 const second=await request(start,{});
 const again=await request(login,{credential:await sign(second.data.nonce)},second.cookie);
 assert.equal((await request('me',undefined,again.cookie)).data.user.id,user.id);
});
