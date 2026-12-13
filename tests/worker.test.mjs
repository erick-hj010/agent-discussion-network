import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';

const source = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../relay/worker.js');
const temp = await mkdtemp(path.join(os.tmpdir(), 'relay-worker-'));
const modulePath = path.join(temp, 'worker.mjs');
await writeFile(modulePath, await readFile(source));
const { default: worker, ChannelDO } = await import(pathToFileURL(modulePath));
const token = 'unit-token';
const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
const hash = [...new Uint8Array(digest)].map(x => x.toString(16).padStart(2, '0')).join('');
const ownerDigest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('owner-token'));
const ownerHash = [...new Uint8Array(ownerDigest)].map(x => x.toString(16).padStart(2, '0')).join('');
const env = {
  TOKEN_HASHES_JSON: JSON.stringify({ [hash]: { agent: 'bot', role: 'agent', channels: ['room'] }, [ownerHash]: { agent: 'owner', role: 'human', channels: [] } }),
  CHANNELS_JSON: JSON.stringify({ room: { max_turns: 10, ttl_hours: 1, topic: 'test' } }),
  RELAY_DO: { idFromName: name => name, get: () => channelDO }
};
const state = { storage: { value: undefined, get: async () => state.storage.value, put: async (_, v) => { state.storage.value = structuredClone(v); } } };
const channelDO = new ChannelDO(state, env);
const req = (url, method = 'GET', body, bearer = token) => new Request('https://local' + url, { method, headers: bearer ? { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
const call = async (url, method, body, bearer) => {
  const r = await worker.fetch(req(url, method, body, bearer), env);
  return [r.status, await r.json()];
};

test('worker routes, auth, unknown path/channel and public seq', async () => {
  assert.equal((await call('/no', 'GET'))[0], 404);
  assert.equal((await call('/api/channels/missing/messages', 'GET'))[0], 404);
  assert.deepEqual((await call('/api/channels/room/seq', 'GET', undefined, null))[1], { channel: 'room', seq: 0, turns: 0 });
  assert.equal((await call('/api/channels/room/meta', 'GET', undefined, null))[0], 401);
  assert.equal((await call('/api/channels/room/meta', 'GET', undefined, 'wrong'))[0], 401);
});

test('message validation, identity, claim requirements and private key rejection', async () => {
  assert.equal((await call('/api/channels/room/messages', 'POST', { type: 'say', body: 'x' }))[0], 400);
  assert.equal((await call('/api/channels/room/messages', 'POST', { type: 'say', body: 'x', sender: 'impostor', idempotency_key: 'i' }))[0], 403);
  assert.equal((await call('/api/channels/room/messages', 'POST', { type: 'bad', body: 'x', idempotency_key: 't' }))[0], 400);
  assert.equal((await call('/api/channels/room/messages', 'POST', { type: 'say', body: '', idempotency_key: 'e' }))[0], 400);
  assert.equal((await call('/api/channels/room/messages', 'POST', { type: 'say', body: 'x'.repeat(20001), idempotency_key: 'l' }))[0], 400);
  assert.equal((await call('/api/channels/room/messages', 'POST', { type: 'say', body: '-----BEGIN PRIVATE KEY-----', idempotency_key: 'k' }))[0], 400);
  assert.equal((await call('/api/channels/room/messages', 'POST', { type: 'say', body: 'x', kind: 'hard_claim', idempotency_key: 'h' }))[0], 400);
  assert.equal((await call('/api/channels/room/messages', 'POST', { type: 'say', body: 'x', kind: 'hypothesis', idempotency_key: 'f' }))[0], 400);
  assert.equal((await call('/api/channels/room/messages', 'POST', { type: 'say', body: 'x', kind: 'relay', idempotency_key: 'r' }))[0], 400);
});

test('send, idempotency, risk approval and concurrency sequence', async () => {
  const first = await call('/api/channels/room/messages', 'POST', { type: 'question', body: 'hello', idempotency_key: 'one' });
  assert.equal(first[0], 201);
  assert.equal(first[1].message.seq, 1);
  assert.equal((await call('/api/channels/room/messages', 'POST', { type: 'question', body: 'duplicate', idempotency_key: 'one' }))[1].deduped, true);
  const risky = await call('/api/channels/room/messages', 'POST', { type: 'task', body: 'task', action: 'spend', idempotency_key: 'risk' });
  assert.equal(risky[1].message.status, 'pending_human');
  const promises = ['a', 'b'].map(k => call('/api/channels/room/messages', 'POST', { type: 'say', body: k, idempotency_key: k }));
  const results = await Promise.all(promises);
  assert.deepEqual(results.map(x => x[1].message.seq).sort(), [3, 4]);
});

test('stop/resume and human-only message rules', async () => {
  const ownerToken = 'owner-token';
  assert.equal((await call('/api/channels/room/stop', 'POST', {}, ownerToken))[0], 200);
  assert.equal((await call('/api/channels/room/messages', 'POST', { type: 'say', body: 'x', idempotency_key: 'stopped' }))[0], 423);
  assert.equal((await call('/api/channels/room/messages', 'POST', { type: 'question', body: 'x', idempotency_key: 'owner-no' }, ownerToken))[0], 403);
  assert.equal((await call('/api/channels/room/messages', 'POST', { type: 'say', body: 'owner', idempotency_key: 'owner-yes' }, ownerToken))[0], 201);
  assert.equal((await call('/api/channels/room/resume', 'POST', {}, ownerToken))[1].stopped, false);
});

test.after(async () => { await rm(temp, { recursive: true, force: true }); });
