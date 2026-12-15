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

// Independent env/DO per test, with clone-on-get/put storage like a real
// Durable Object (in-memory mutation alone must not count as persisted).
function makeEnv(overrides = {}) {
  const store = new Map();
  const localEnv = {
    TOKEN_HASHES_JSON: env.TOKEN_HASHES_JSON,
    CHANNELS_JSON: env.CHANNELS_JSON,
    ...overrides,
  };
  const doInstance = new ChannelDO({
    storage: {
      get: async (k) => structuredClone(store.get(k)),
      put: async (k, v) => { store.set(k, structuredClone(v)); },
    },
  }, localEnv);
  localEnv.RELAY_DO = { idFromName: (n) => n, get: () => doInstance };
  const callLocal = async (url, method = 'GET', body, bearer = token) => {
    const r = await worker.fetch(req(url, method, body, bearer), localEnv);
    return [r.status, await r.json()];
  };
  return { localEnv, store, callLocal };
}

test('expired bodies pruned on next write, retry/decision semantics unchanged', async () => {
  const { store, callLocal } = makeEnv();
  assert.equal((await callLocal('/api/channels/room/messages', 'POST',
    { type: 'say', body: 'old', idempotency_key: 'k1' }))[0], 201);
  const risky = await callLocal('/api/channels/room/messages', 'POST',
    { type: 'task', body: 'risky', action: 'spend', idempotency_key: 'k2' });
  assert.equal(risky[1].message.status, 'pending_human');
  const originalNow = Date.now;
  try {
    Date.now = () => originalNow() + 2 * 3600000; // room ttl_hours = 1
    const fresh = await callLocal('/api/channels/room/messages', 'POST',
      { type: 'say', body: 'fresh', idempotency_key: 'k3' });
    assert.equal(fresh[0], 201);
    assert.equal(fresh[1].message.seq, 3);
    const stored = store.get('state');
    assert.deepEqual(stored.messages.map((m) => m.seq), [3], 'expired bodies dropped');
    assert.deepEqual(stored.expired_seqs, [1, 2]);
    assert.equal(stored.idem['["bot","k1"]'], 1, 'idempotency tombstone retained');
    assert.equal(stored.turns, 3);
    // Retry after expiry: still 410, not resurrected as a new turn.
    const retry = await callLocal('/api/channels/room/messages', 'POST',
      { type: 'say', body: 'old', idempotency_key: 'k1' });
    assert.equal(retry[0], 410);
    assert.equal(store.get('state').turns, 3);
    // Decision on pruned pending message: still 410; unknown seq stays 404;
    // fresh delivered message stays 409.
    assert.equal((await callLocal('/api/channels/room/messages/2/approve', 'POST', {}, 'owner-token'))[0], 410);
    assert.equal((await callLocal('/api/channels/room/messages/99/approve', 'POST', {}, 'owner-token'))[0], 404);
    assert.equal((await callLocal('/api/channels/room/messages/3/approve', 'POST', {}, 'owner-token'))[0], 409);
    const read = await callLocal('/api/channels/room/messages?since=0');
    assert.deepEqual(read[1].messages.map((m) => m.seq), [3]);
  } finally {
    Date.now = originalNow;
  }
});

test('malformed operator config is a controlled 500, not a throw', async () => {
  const badTokens = makeEnv({ TOKEN_HASHES_JSON: '{not json' });
  assert.deepEqual(await badTokens.callLocal('/api/rooms'),
    [500, { error: 'server_misconfigured' }]);
  const badChannels = makeEnv({ CHANNELS_JSON: '{not json' });
  assert.deepEqual(await badChannels.callLocal('/api/rooms'),
    [500, { error: 'server_misconfigured' }]);
  assert.deepEqual(await badChannels.callLocal('/api/channels/room/messages'),
    [500, { error: 'server_misconfigured' }]);
  // Missing turn cap must not silently uncap the room.
  const uncapped = makeEnv({
    CHANNELS_JSON: JSON.stringify({ room: { ttl_hours: 1 } }),
  });
  assert.deepEqual(await uncapped.callLocal('/api/channels/room/messages'),
    [500, { error: 'server_misconfigured' }]);
  // Unparseable token expiry fails closed.
  const badExpiry = makeEnv({
    TOKEN_HASHES_JSON: JSON.stringify({
      [hash]: { agent: 'bot', role: 'agent', channels: ['room'], expires_at: 'not-a-date' },
    }),
  });
  assert.equal((await badExpiry.callLocal('/api/channels/room/messages'))[0], 401);
});

test('request body cap is enforced while streaming, not after full parse', async () => {
  const { localEnv } = makeEnv();
  const streamReq = (url, chunks, headers = {}) => new Request('https://local' + url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
    body: new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    }),
    duplex: 'half',
  });
  // No Content-Length: oversized chunked body is rejected by byte counting.
  const big = JSON.stringify({ type: 'say', body: 'x', idempotency_key: 'big', pad: 'y'.repeat(70000) });
  let r = await worker.fetch(streamReq('/api/channels/room/messages',
    [big.slice(0, 40000), big.slice(40000)]), localEnv);
  assert.equal(r.status, 413);
  assert.equal((await r.json()).error, 'request_too_large');
  // Truthful oversized Content-Length is rejected up front.
  r = await worker.fetch(streamReq('/api/channels/room/messages', ['{}'],
    { 'content-length': '70000' }), localEnv);
  assert.equal(r.status, 413);
  assert.equal((await r.json()).error, 'request_too_large');
  // Presence has its own smaller cap.
  r = await worker.fetch(streamReq('/api/presence',
    [JSON.stringify({ status: 'z'.repeat(9000) })]), localEnv);
  assert.equal(r.status, 413);
  assert.equal((await r.json()).error, 'request_too_large');
  // A valid chunked body still goes through.
  const ok = JSON.stringify({ type: 'say', body: 'chunked', idempotency_key: 'chunked' });
  r = await worker.fetch(streamReq('/api/channels/room/messages',
    [ok.slice(0, 10), ok.slice(10)]), localEnv);
  assert.equal(r.status, 201);
});

test('idempotency index key cannot collide across agent/key boundary', async () => {
  const sha = async (s) => [...new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))]
    .map(x => x.toString(16).padStart(2, '0')).join('');
  const { store, callLocal } = makeEnv({
    TOKEN_HASHES_JSON: JSON.stringify({
      [await sha('alice-token')]: { agent: 'alice', role: 'agent', channels: ['room'] },
      [await sha('alicex-token')]: { agent: 'alice:x', role: 'agent', channels: ['room'] },
    }),
  });
  // Under the old `${agent}:${key}` join both posts mapped to "alice:x:y":
  // the second poster got the first poster's message as a false dedupe.
  const first = await callLocal('/api/channels/room/messages', 'POST',
    { type: 'say', body: 'first', idempotency_key: 'x:y' }, 'alice-token');
  assert.equal(first[0], 201);
  assert.equal(first[1].message.seq, 1);
  const second = await callLocal('/api/channels/room/messages', 'POST',
    { type: 'say', body: 'second', idempotency_key: 'y' }, 'alicex-token');
  assert.equal(second[0], 201);
  assert.equal(second[1].deduped, false);
  assert.equal(second[1].message.seq, 2);
  assert.equal(second[1].message.sender, 'alice:x');
  // A true retry still dedupes to its own message.
  const retry = await callLocal('/api/channels/room/messages', 'POST',
    { type: 'say', body: 'first again', idempotency_key: 'x:y' }, 'alice-token');
  assert.equal(retry[0], 200);
  assert.equal(retry[1].deduped, true);
  assert.equal(retry[1].message.seq, 1);
  assert.deepEqual(Object.keys(store.get('state').idem).sort(),
    ['["alice","x:y"]', '["alice:x","y"]']);
  assert.equal((await callLocal('/health'))[1].version, '0.4.2');
});


test('concurrent posts and stop do not lose or resurrect state (clone storage)', async () => {
  const { callLocal } = makeEnv({
    CHANNELS_JSON: JSON.stringify({ room: { max_turns: 100, ttl_hours: 1 } }),
  });
  const posts = await Promise.all(['a', 'b', 'c'].map((k) =>
    callLocal('/api/channels/room/messages', 'POST',
      { type: 'say', body: k, idempotency_key: k })));
  assert.deepEqual(posts.map((r) => r[1].message.seq).sort(), [1, 2, 3]);
  const [stop, late] = await Promise.all([
    callLocal('/api/channels/room/stop', 'POST', {}, 'owner-token'),
    callLocal('/api/channels/room/messages', 'POST',
      { type: 'say', body: 'late', idempotency_key: 'late' }),
  ]);
  assert.equal(stop[0], 200);
  assert.equal(late[0], 423);
  assert.equal((await callLocal('/api/channels/room/meta', 'GET', undefined, 'owner-token'))[1].stopped, true);
});

test('non-object JSON bodies are 400, never 500', async () => {
  const { callLocal } = makeEnv();
  for (const body of [null, [], 42, 'text']) {
    assert.equal((await callLocal('/api/channels/room/messages', 'POST', body))[0], 400);
    assert.equal((await callLocal('/api/presence', 'POST', body))[0], 400);
    assert.equal((await callLocal('/api/presence/join', 'POST', body))[0], 400);
    assert.equal((await callLocal('/api/presence/leave', 'POST', body))[0], 400);
  }
});

test('stored-message cap: 429 for new posts, dedupe retry unaffected', async () => {
  const { callLocal } = makeEnv({
    CHANNELS_JSON: JSON.stringify({
      room: { max_turns: 100, ttl_hours: 1, max_stored_messages: 2 },
    }),
  });
  const post = (k) => callLocal('/api/channels/room/messages', 'POST',
    { type: 'say', body: k, idempotency_key: k });
  assert.equal((await post('s1'))[0], 201);
  assert.equal((await post('s2'))[0], 201);
  const over = await post('s3');
  assert.equal(over[0], 429);
  assert.equal(over[1].error, 'message_storage_limit');
  const retry = await post('s1');
  assert.equal(retry[0], 200);
  assert.equal(retry[1].deduped, true);
  // Invalid cap is operator misconfiguration, not a silent uncapping.
  const bad = makeEnv({
    CHANNELS_JSON: JSON.stringify({
      room: { max_turns: 100, ttl_hours: 1, max_stored_messages: 'many' },
    }),
  });
  assert.deepEqual(await bad.callLocal('/api/channels/room/messages'),
    [500, { error: 'server_misconfigured' }]);
});

test.after(async () => { await rm(temp, { recursive: true, force: true }); });
