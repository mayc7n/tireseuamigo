import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('rodada preserva unicidade, privacidade e impede sorteio repetido', async () => {
 const dir=mkdtempSync(join(tmpdir(),'amigo-')),port=String(31000+Math.floor(Math.random()*20000));
 const server=spawn(process.execPath,['server.js'],{env:{...process.env,PORT:port,DB_PATH:join(dir,'test.sqlite')},stdio:'ignore'});
 const base=`http://127.0.0.1:${port}`;
 async function request(path,data,cookie){const r=await fetch(base+'/api/'+path,{method:data===undefined?'GET':'POST',headers:{...(data===undefined?{}:{'content-type':'application/json'}),...(cookie?{cookie}:{})},body:data===undefined?undefined:JSON.stringify(data)});return {status:r.status,data:await r.json(),cookie:r.headers.get('set-cookie')?.split(';')[0]}}
 try{
  for(let i=0;i<60;i++){try{await fetch(base+'/api/me');break}catch{await new Promise(r=>setTimeout(r,50))}}
  assert.deepEqual((await request('auth/providers')).data,{google:false,apple:false});
  assert.equal((await request('auth/google/callback?state=falso&code=falso')).status,400);
  const accounts=[];for(let i=0;i<3;i++)accounts.push((await request('register',{name:`Pessoa ${i}`,email:`p${i}@example.com`,password:'senha123'})).cookie);
  const created=await request('groups',{name:'Encontro',budget:'Até R$ 50'},accounts[0]);assert.equal(created.status,200);const id=created.data.id;
  const before=await request(`groups/${id}`,undefined,accounts[0]);const invite=before.data.group.invite;
  for(const account of accounts.slice(1))assert.equal((await request('join',{invite},account)).status,200);
  assert.equal((await request(`groups/${id}/draw`,{},accounts[1])).status,403);
  const draws=await Promise.all([request(`groups/${id}/draw`,{},accounts[0]),request(`groups/${id}/draw`,{},accounts[0])]);assert.deepEqual(draws.map(x=>x.status).sort(),[200,409]);
  const results=[];for(const account of accounts){const detail=await request(`groups/${id}`,undefined,account);assert.ok(!JSON.stringify(detail.data).includes('recipient'));results.push((await request(`groups/${id}/reveal`,undefined,account)).data.recipient.name)}
  assert.equal(new Set(results).size,3);results.forEach((name,i)=>assert.notEqual(name,`Pessoa ${i}`));
  assert.equal((await request('join',{invite},accounts[0])).status,400);
 }finally{server.kill();await new Promise(r=>server.once('exit',r));rmSync(dir,{recursive:true,force:true})}
});
