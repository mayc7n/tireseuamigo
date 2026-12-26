import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('presentes privados de três participantes e revelação individual', async t => {
 const dir = mkdtempSync(join(tmpdir(), 'amigo-gifts-'));
 const port = String(52000 + Math.floor(Math.random()*10000));
 const server = spawn(process.execPath, ['server.js'], {
  env: {...process.env, PORT:port, DB_PATH:join(dir,'test.sqlite'), TURSO_DATABASE_URL:'',
   TURSO_AUTH_TOKEN:'', VERCEL:'', GOOGLE_CLIENT_ID:'', GOOGLE_CLIENT_SECRET:'',
   MELI_ACCESS_TOKEN:'', SHOPEE_APP_ID:'', SHOPEE_APP_SECRET:''},
  stdio:['ignore','pipe','inherit']
 });
 const exited = once(server, 'exit');
 t.after(async () => {
  if (server.exitCode === null && server.signalCode === null) server.kill();
  await exited;
  rmSync(dir,{recursive:true,force:true,maxRetries:6});
 });
 await Promise.race([once(server.stdout,'data'),exited.then(() => assert.fail('Servidor encerrado ao iniciar'))]);

 async function api(person, path, data, status=200) {
  const headers = {'content-type':'application/json'};
  if (person.cookie) headers.cookie = person.cookie;
  const response = await fetch('http://127.0.0.1:'+port+'/api/'+path, {
   method:data === undefined ? 'GET':'POST', headers, body:JSON.stringify(data)
  });
  const result = await response.json();
  assert.equal(response.status,status,path+' '+JSON.stringify(result));
  if (path === 'register') person.cookie = response.headers.get('set-cookie').split(';')[0];
  return result;
 }
 const people = [
  {name:'Ana',title:'Relógio',url:'https://www.amazon.com.br/dp/B0C0000001',store:'Amazon'},
  {name:'Bia',title:'Caneca',url:'https://produto.mercadolivre.com.br/MLB-123456789',store:'Mercado Livre'},
  {name:'Caio',title:'Caderno',url:'https://shopee.com.br/caderno-i.123.456',store:'Shopee'}
 ];
 for (const person of people) {
  await api(person,'register',{name:person.name,email:person.name+'@example.com',password:'senha123'});
 }
 const [owner,guest] = people;
 const outsider = {};
 await api(outsider,'register',{name:'Dora',email:'dora@example.com',password:'senha123'});
 const group = 'groups/'+(await api(owner,'groups',{name:'Família'})).id;
 const gifts = group+'/gifts';
 const {invite} = (await api(owner,group)).group;
 await api(guest,group,undefined,404);
 await api(guest,gifts,{url:guest.url},404);
 for (const person of people.slice(1)) await api(person,'join',{invite});
 const search = group+'/catalog?q=livro&store=Amazon';
 assert.deepEqual(await api(owner,search),{items:[],available:false,unavailable:false});
 await api(outsider,search,undefined,404);
 await api(outsider,group+'/reveal',undefined,404);
 await api(owner,group+'/catalog?q=livro&store=invalida',undefined,400);
 for (const url of ['javascript:alert(1)','https://amazon.com.br.example.org/dp/123',
   'http://amazon.com.br/dp/123','https://usuario@amazon.com.br/dp/123']) {
  await api(owner,gifts,{url},400);
 }
 const temporary = await api(owner,gifts,{url:'https://shop.tiktok.com/view/product/123'});
 assert.equal(temporary.gifts[0].store,'TikTok Shop');
 assert.deepEqual((await api(owner,gifts,{remove:temporary.gifts[0].id})).gifts,[]);
 for (const person of people) {
  const {url,title,store} = person;
  const result = await api(person,gifts,{url,title});
  const id = result.gifts[0].id;
  person.gift = {id,url,title,store};
  assert.deepEqual(result.gifts,[person.gift]);
  await api(person,gifts,{url:url+'#detalhes'},409);
  await api(person,group+'/reveal',undefined,400);
 }
 await api(owner,gifts,{remove:guest.gift.id},404);
 const otherGroup = 'groups/'+(await api(owner,'groups',{name:'Outro grupo'})).id;
 const otherInvite = (await api(owner,otherGroup)).group.invite;
 await api(guest,'join',{invite:otherInvite});
 assert.deepEqual((await api(guest,otherGroup)).gifts,[]);
 await api(guest,otherGroup+'/gifts',{url:guest.url,title:'Outro presente'});
 await api(guest,otherGroup+'/leave',{});
 await api(guest,'join',{invite:otherInvite});
 assert.deepEqual((await api(guest,otherGroup)).gifts,[]);
 function checkPrivacy(response,allowed) {
  for (const other of people.filter(p=>p!==allowed)) {
   assert.ok(!JSON.stringify(response).includes(other.url));
   assert.ok(!JSON.stringify(response).includes(other.title));
  }
 }
 for (const person of people) {
  const view = await api(person,group);
  assert.deepEqual(view.gifts,[person.gift]);
  checkPrivacy(view,person);
 }
 await api(owner,group+'/draw',{});
 const recipients = new Set();
 for (const person of people) {
  checkPrivacy(await api(person,group),person);
  const result = await api(person,group+'/reveal');
  const recipient = people.find(p=>p.name===result.recipient.name);
  assert.ok(recipient && recipient!==person);
  recipients.add(recipient);
  assert.deepEqual(result.recipient.gifts,[recipient.gift]);
  checkPrivacy(result,recipient);
 }
 assert.equal(recipients.size,people.length);
});
