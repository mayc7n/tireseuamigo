import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

test('login Google sem credenciais e retornos forjados não criam sessão', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'amigo-oauth-'));
  const database = join(directory, 'test.sqlite');
  const seed = new DatabaseSync(database);
  seed.exec('CREATE TABLE oauth_attempts(state TEXT PRIMARY KEY, provider TEXT NOT NULL, nonce TEXT NOT NULL, verifier TEXT, invite TEXT, expires INTEGER NOT NULL)');
  seed.prepare('INSERT INTO oauth_attempts VALUES(?,?,?,?,?,?)').run('expirado', 'google', 'nonce', 'verifier', 'convite', Date.now()-1000);
  seed.close();
  const port = String(31000 + Math.floor(Math.random() * 20000));
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, PORT: port, DB_PATH: database, TURSO_DATABASE_URL: '', TURSO_AUTH_TOKEN: '', VERCEL: '', GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' },
    stdio: 'ignore'
  });
  async function request(path, { method = 'GET', cookie, body } = {}) {
    const response = await fetch(base + '/api/' + path, {
      method, redirect: 'manual',
      headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    return { response, json: await response.json() };
  }
  try {
    let ready = false;
    for (let i = 0; i < 80; i++) {
      try { await fetch(base + '/api/me'); ready = true; break; }
      catch { await new Promise(resolve => setTimeout(resolve, 50)); }
    }
    assert.ok(ready, 'servidor de teste deve iniciar');
    const provider = await request('auth/providers');
    assert.equal(provider.json.google, false);
    const start = await request('auth/google/start?invite=convite-falso');
    assert.equal(start.response.status, 503);
    assert.equal(start.response.headers.get('set-cookie'), null);
    assert.equal(start.response.headers.get('location'), null);

    const absentCookie = await request('auth/google/callback?state=forjado&code=falso');
    assert.equal(absentCookie.response.status, 400);
    assert.equal(absentCookie.response.headers.get('set-cookie'), null);
    const mismatchedCookie = await request('auth/google/callback?state=forjado&code=falso', { cookie: 'oauth_state=outro' });
    assert.equal(mismatchedCookie.response.status, 400);
    const unknownState = await request('auth/google/callback?state=forjado&code=falso', { cookie: 'oauth_state=forjado' });
    assert.equal(unknownState.response.status, 400);
    const expired = await request('auth/google/callback?state=expirado&code=falso', { cookie: 'oauth_state=expirado' });
    assert.equal(expired.response.status, 400);
    assert.equal(expired.response.headers.get('set-cookie'), null);
    assert.equal((await request('me')).json.user, null);
    assert.equal((await request('groups')).response.status, 401);
    assert.equal((await request('join', { method: 'POST', body: { invite: 'convite-falso' } })).response.status, 401);
  } finally {
    server.kill();
    if (server.exitCode === null && server.signalCode === null) await new Promise(resolve => server.once('exit', resolve));
    rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});

