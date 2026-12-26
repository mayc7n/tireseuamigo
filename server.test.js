import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClient } from '@libsql/client';

test('rodada preserva unicidade, privacidade e impede sorteio repetido', async () => {
 const dir=mkdtempSync(join(tmpdir(),'amigo-')),port=String(31000+Math.floor(Math.random()*20000));
 const server=spawn(process.execPath,['server.js'],{env:{...process.env,PORT:port,DB_PATH:join(dir,'test.sqlite'),TURSO_DATABASE_URL:'',TURSO_AUTH_TOKEN:'',VERCEL:'',GOOGLE_CLIENT_ID:'',GOOGLE_CLIENT_SECRET:''},stdio:'ignore'});
 const base=`http://127.0.0.1:${port}`;
 async function request(path,data,cookie){const r=await fetch(base+'/api/'+path,{method:data===undefined?'GET':'POST',headers:{...(data===undefined?{}:{'content-type':'application/json'}),...(cookie?{cookie}:{})},body:data===undefined?undefined:JSON.stringify(data)});return {status:r.status,data:await r.json(),cookie:r.headers.get('set-cookie')?.split(';')[0]}}
 try{
  for(let i=0;i<60;i++){try{await fetch(base+'/api/me');break}catch{await new Promise(r=>setTimeout(r,50))}}
  assert.deepEqual((await request('auth/providers')).data,{google:false});
  assert.equal((await request('auth/google/callback?state=falso&code=falso')).status,400);
  // A canceled login must validate its state, preserve the invitation, and be single use.
  const seed=createClient({url:pathToFileURL(join(dir,'test.sqlite')).href});
  await seed.execute({sql:'INSERT INTO oauth_attempts VALUES(?,?,?,?,?,?)',args:['validstate','google','nonce','verifier','invite-token',Date.now()+60000]});
  await seed.execute({sql:'INSERT INTO oauth_attempts VALUES(?,?,?,?,?,?)',args:['racingstate','google','nonce','verifier','',Date.now()+60000]});
  seed.close();
  const canceled=await fetch(base+'/api/auth/google/callback?state=validstate&error=access_denied',{redirect:'manual',headers:{cookie:'oauth_state=validstate'}});
  assert.equal(canceled.status,302);
  const destination=new URL(canceled.headers.get('location'),base);
  assert.equal(destination.pathname,'/');assert.equal(destination.searchParams.get('auth_error'),'cancelado');assert.equal(destination.searchParams.get('convite'),'invite-token');
  const replay=await fetch(base+'/api/auth/google/callback?state=validstate&error=access_denied',{redirect:'manual',headers:{cookie:'oauth_state=validstate'}});assert.equal(replay.status,400);
  const race=await Promise.all(Array.from({length:2},()=>fetch(base+'/api/auth/google/callback?state=racingstate&error=access_denied',{redirect:'manual',headers:{cookie:'oauth_state=racingstate'}})));assert.deepEqual(race.map(x=>x.status).sort(),[302,400]);

  const badBody=await fetch(base+'/api/login',{method:'POST',headers:{'content-type':'application/json'},body:'null'});assert.equal(badBody.status,400);
  const hugeBody=await fetch(base+'/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:'x'.repeat(21000)})});assert.equal(hugeBody.status,413);
  const accounts=[];for(let i=0;i<3;i++)accounts.push((await request('register',{name:`Pessoa ${i}`,email:`p${i}@example.com`,password:'senha123'})).cookie);
  const outsider=(await request('register',{name:'Pessoa externa',email:'externa@example.com',password:'senha123'})).cookie;
  assert.equal((await request('register',{name:'Repetida',email:'p0@example.com',password:'senha123'})).status,409);
  const registrations=await Promise.all([request('register',{name:'Duplicada',email:'igual@example.com',password:'senha123'}),request('register',{name:'Duplicada',email:'igual@example.com',password:'senha123'})]);
  assert.deepEqual(registrations.map(x=>x.status).sort(),[200,409]);
  const wrongPassword=await request('login',{email:'p0@example.com',password:'senha-incorreta'});
  const unknownUser=await request('login',{email:'naoexiste@example.com',password:'senha-incorreta'});
  assert.equal(wrongPassword.status,401);assert.equal(unknownUser.status,401);assert.deepEqual(unknownUser.data,wrongPassword.data);
  assert.equal((await request('login',{email:'p0@example.com',password:'senha123'})).status,200);
  const created=await request('groups',{name:'Encontro',budget:'Até R$ 50',rules:'Sem chocolate'},accounts[0]);assert.equal(created.status,200);const id=created.data.id;
  const before=await request(`groups/${id}`,undefined,accounts[0]);let invite=before.data.group.invite;
  assert.equal((await request(`groups/${id}`,undefined,outsider)).status,404);
  assert.equal((await request(`groups/${id}/reveal`,undefined,outsider)).status,404);
  assert.equal((await request(`groups/${id}/reveal`)).status,401);
  assert.equal((await request(`groups/${id}/draw`,{},accounts[0])).status,400);
  const preview=await request(`invite?token=${invite}`);assert.equal(preview.status,200);
  assert.deepEqual(preview.data.group,{name:'Encontro',organizer:'Pessoa 0',date:'',place:'',budget:'Até R$ 50',rules:'Sem chocolate'});
  assert.equal((await request('invite?token=invalido')).status,404);
  const renewed=await request(`groups/${id}/invite`,{},accounts[0]);assert.equal(renewed.status,200);
  assert.equal((await request(`invite?token=${invite}`)).status,404);invite=renewed.data.invite;
  assert.equal((await request(`groups/${id}/leave`,{},accounts[0])).status,403);
  assert.equal((await request('join',{invite},accounts[1])).status,200);
  assert.equal((await request(`groups/${id}/leave`,{},accounts[1])).status,200);
  assert.equal((await request(`groups/${id}`,undefined,accounts[1])).status,404);
  for(const account of accounts.slice(1))assert.equal((await request('join',{invite},account)).status,200);
  assert.equal((await request(`groups/${id}/draw`,{},accounts[1])).status,403);
  assert.equal((await request(`groups/${id}/invite`,{},accounts[1])).status,403);
  assert.equal((await request(`groups/${id}/wishes`,{wishes:'Quero livros'},accounts[0])).status,200);
  const draws=await Promise.all([request(`groups/${id}/draw`,{},accounts[0]),request(`groups/${id}/draw`,{},accounts[0])]);assert.deepEqual(draws.map(x=>x.status).sort(),[200,409]);
  const results=[];for(const account of accounts){const detail=await request(`groups/${id}`,undefined,account);assert.ok(!JSON.stringify(detail.data).includes('recipient'));results.push((await request(`groups/${id}/reveal`,undefined,account)).data.recipient.name)}
  assert.equal(new Set(results).size,3);results.forEach((name,i)=>assert.notEqual(name,`Pessoa ${i}`));
  assert.equal((await request(`groups/${id}/leave`,{},accounts[1])).status,409);
  assert.equal((await request('join',{invite},accounts[0])).status,400);
  assert.equal((await request(`invite?token=${invite}`)).status,404);
  assert.equal((await request(`groups/${id}/invite`,{},accounts[0])).status,403);
  for(let i=0;i<10;i++)assert.equal((await request('login',{email:'externa@example.com',password:'senha-incorreta'})).status,401);
  assert.equal((await request('login',{email:'externa@example.com',password:'senha123'})).status,429);
  assert.equal((await request('logout',{},outsider)).status,200);
  assert.equal((await request('groups',undefined,outsider)).status,401);
 }finally{if(server.exitCode===null&&server.signalCode===null){const exited=new Promise(r=>server.once('exit',r));server.kill();await exited}rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100})}
});


test('login iniciado em outro domínio é redirecionado para a origem fixa antes de criar estado', async () => {
 const dir=mkdtempSync(join(tmpdir(),'amigo-origin-')),port=String(31000+Math.floor(Math.random()*20000));
 const server=spawn(process.execPath,['server.js'],{env:{...process.env,PORT:port,TURSO_DATABASE_URL:pathToFileURL(join(dir,'test.sqlite')).href,TURSO_AUTH_TOKEN:'',VERCEL:'1',AUTH_ORIGIN:'https://tireseuamigo.vercel.app',GOOGLE_CLIENT_ID:'',GOOGLE_CLIENT_SECRET:''},stdio:'ignore'});
 const base=`http://127.0.0.1:${port}`;
 try{
  for(let i=0;i<60;i++){try{await fetch(base+'/api/me');break}catch{await new Promise(r=>setTimeout(r,50))}}
  const response=await fetch(base+'/api/auth/google/start?invite=teste',{redirect:'manual',headers:{host:'outro.vercel.app'}});
  assert.equal(response.status,302);assert.equal(response.headers.get('location'),'https://tireseuamigo.vercel.app/api/auth/google/start?invite=teste');assert.equal(response.headers.get('set-cookie'),null);
 }finally{if(server.exitCode===null&&server.signalCode===null){const exited=new Promise(r=>server.once('exit',r));server.kill();await exited}rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100})}
});
