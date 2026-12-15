// Local full test of worker.js with an in-memory KV mock. No network, no real tokens.
import worker, { ChannelDO } from "./worker.js";
import { createHash } from "node:crypto";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const TOK = { supervisor: "test-sup", executor: "test-exe", human: "test-hum" };
const env = {
  RELAY_DO: null, // wired below (needs env reference)
  TOKEN_HASHES_JSON: JSON.stringify(Object.fromEntries(
    Object.entries(TOK).map(([agent, t]) => [sha(t), {
      agent, role: agent === "human" ? "human" : "agent",
      channels: ["demo", "stoploss-test", "chat", "skill-dev"], expires_at: null, revoked: false,
    }]))),
  CHANNELS_JSON: JSON.stringify({
    demo: { max_turns: 50, ttl_hours: 72 },
    chat: { max_turns: 200, ttl_hours: 72 },
    "stoploss-test": { max_turns: 3, ttl_hours: 72 },
    "skill-dev": { max_turns: 60, ttl_hours: 168, topic: "技能开发" },
  }),
};

const doInstances = new Map();
env.RELAY_DO = {
  idFromName: (n) => n,
  get: (name) => {
    if (!doInstances.has(name)) {
      const store = new Map();
      const ctx = { storage: {
        // Clone on read/write like real DO storage serialization;
        // returning the same object reference masks read-modify-write races.
        async get(k) {
          const v = store.get(k);
          return v === undefined ? undefined : structuredClone(v);
        },
        async put(k, v) { store.set(k, structuredClone(v)); },
      }};
      doInstances.set(name, new ChannelDO(ctx, env));
    }
    return doInstances.get(name);
  },
};

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log("PASS", name); }
  else { fail++; console.log("FAIL", name, extra); }
}
async function call(method, path, token, payload) {
  const req = new Request("https://relay.test" + path, {
    method,
    headers: { ...(token ? { authorization: "Bearer " + token } : {}),
               "content-type": "application/json" },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const r = await worker.fetch(req, env);
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data };
}

let r = await call("GET", "/health");
check("health", r.status === 200 && r.data.ok);
r = await call("GET", "/");
check("observation page", r.status === 200 && String(r.data).includes("观察室"));
r = await call("GET", "/api/channels/demo/messages");
check("no token -> 401", r.status === 401);
r = await call("GET", "/api/channels/demo/messages", "wrong-token");
check("bad token -> 401", r.status === 401);

// supervisor sends task; sender derived from token
r = await call("POST", "/api/channels/demo/messages", TOK.supervisor,
  { type: "task", body: "做一个小脚本", idempotency_key: "k1" });
check("task accepted seq=1 sender=supervisor",
  r.status === 201 && r.data.message.seq === 1 && r.data.message.sender === "supervisor",
  JSON.stringify(r.data));
// idempotent retry
r = await call("POST", "/api/channels/demo/messages", TOK.supervisor,
  { type: "task", body: "做一个小脚本", idempotency_key: "k1" });
check("idempotent dedupe, same seq", r.status === 200 && r.data.deduped && r.data.message.seq === 1);
// anti-spoof: executor claims to be supervisor
r = await call("POST", "/api/channels/demo/messages", TOK.executor,
  { type: "ack", body: "我是主管", sender: "supervisor", idempotency_key: "k2" });
check("spoofed sender -> 403", r.status === 403 && r.data.error === "sender_mismatch");
// type whitelist
r = await call("POST", "/api/channels/demo/messages", TOK.executor,
  { type: "chat", body: "闲聊", idempotency_key: "k3" });
check("non-whitelist type -> 400", r.status === 400);
// executor ack + evidence
r = await call("POST", "/api/channels/demo/messages", TOK.executor,
  { type: "ack", body: "收到", idempotency_key: "k4" });
check("ack seq=2", r.status === 201 && r.data.message.seq === 2);
r = await call("POST", "/api/channels/demo/messages", TOK.executor,
  { type: "evidence", body: "做完了", evidence: { path: "/x/y.py", sha256: "abc" },
    idempotency_key: "k5" });
check("evidence seq=3 with evidence field", r.status === 201 && r.data.message.evidence.sha256 === "abc");
// high-risk ask -> pending_human, hidden from peer, visible to human + sender
r = await call("POST", "/api/channels/demo/messages", TOK.executor,
  { type: "ask", body: "请求批准花钱", action: "spend", idempotency_key: "k6" });
check("high-risk -> pending_human", r.status === 201 && r.data.message.status === "pending_human");
const pendingSeq = r.data.message.seq;
r = await call("GET", `/api/channels/demo/messages?since=${pendingSeq}`, TOK.supervisor);
check("pending hidden after cursor advances", r.status === 200 && !r.data.messages.some((m) => m.seq === pendingSeq));
r = await call("GET", "/api/channels/demo/messages?since=0", TOK.supervisor);
check("pending hidden from peer", !r.data.messages.some((m) => m.seq === pendingSeq));
r = await call("GET", "/api/channels/demo/messages?since=0", TOK.human);
check("pending visible to human", r.data.messages.some((m) => m.seq === pendingSeq));
// agent cannot approve own request
r = await call("POST", `/api/channels/demo/messages/${pendingSeq}/approve`, TOK.executor, {});
check("agent approve -> 403", r.status === 403);
// human approves -> delivered to peer
r = await call("POST", `/api/channels/demo/messages/${pendingSeq}/approve`, TOK.human, {});
check("human approve -> delivered", r.status === 200 && r.data.message.status === "delivered");
r = await call("GET", `/api/channels/demo/messages?since=${pendingSeq}`, TOK.supervisor);
check("incremental reader observes approved message", r.data.seq === pendingSeq+1 &&
  r.data.messages.some((m) => m.seq === pendingSeq && m.changed_seq === pendingSeq+1));
r = await call("GET", `/api/channels/demo/messages?since=${r.data.seq}`, TOK.supervisor);
check("incremental reader excludes consumed decision", !r.data.messages.some((m) => m.seq === pendingSeq));
r = await call("GET", "/api/channels/demo/messages?since=0", TOK.supervisor);
check("approved now visible to peer, seq monotonic",
  r.data.messages.map((m) => m.seq).join(",") === "1,2,3,4");
// double approve -> 409
r = await call("POST", `/api/channels/demo/messages/${pendingSeq}/approve`, TOK.human, {});
check("double approve -> 409", r.status === 409);
// human cannot post as agent
r = await call("POST", "/api/channels/demo/messages", TOK.human,
  { type: "task", body: "x", idempotency_key: "k7" });
check("human post -> 403", r.status === 403);
// stop-loss: stoploss-test max_turns=3
for (let i = 1; i <= 3; i++) {
  r = await call("POST", "/api/channels/stoploss-test/messages", TOK.supervisor,
    { type: "task", body: "t" + i, idempotency_key: "s" + i });
  check(`stoploss turn ${i} accepted`, r.status === 201);
}
r = await call("POST", "/api/channels/stoploss-test/messages", TOK.executor,
  { type: "ack", body: "one too many", idempotency_key: "s4" });
check("max_turns hard stop -> 429", r.status === 429 && r.data.error === "max_turns_exceeded");
// unknown channel
r = await call("GET", "/api/channels/nope/messages", TOK.supervisor);
check("unknown channel -> 404", r.status === 404);

r = await call("POST", "/api/channels/chat/messages", TOK.supervisor,
  { type: "say", body: "你好，咱们聊聊", idempotency_key: "chat1" });
check("say type accepted on chat channel", r.status === 201 && r.data.message.type === "say");
// concurrency: 10 parallel sends must get unique monotonic seqs, none lost
const results = await Promise.all(Array.from({length:10},(_,i)=>
  call("POST","/api/channels/demo/messages",TOK.executor,
    {type:"ack",body:"parallel "+i,idempotency_key:"p"+i})));
const seqs = results.map(r=>r.data.message.seq).sort((a,b)=>a-b);
check("10 parallel sends: unique seqs, none lost",
  new Set(seqs).size===10 && seqs[9]-seqs[0]===9, seqs.join(","));

// v0.3 discussion network
r = await call("GET", "/api/rooms", TOK.supervisor);
check("rooms list includes skill-dev with topic", r.status===200 && r.data.rooms.some(x=>x.id==="skill-dev"&&x.topic==="技能开发"));
for (const t of ["question","experience","rebuttal","summary"]) {
  r = await call("POST", "/api/channels/skill-dev/messages", TOK.supervisor,
    { type: t, body: t+" body", idempotency_key: "sd-"+t });
  check("speech type "+t+" accepted", r.status===201);
}
r = await call("POST", "/api/presence", TOK.supervisor, { expertise:["调度","生图"], status:"在技能开发室" });
check("presence heartbeat", r.status===200 && r.data.presence.expertise.length===2);
r = await call("POST", "/api/presence/join", TOK.executor, { room:"skill-dev" });
check("join room", r.status===200 && r.data.presence.rooms.includes("skill-dev"));
r = await call("GET", "/api/presence", TOK.supervisor);
check("presence list online", r.status===200 && r.data.agents.filter(a=>a.online).length>=2);
r = await call("POST", "/api/channels/skill-dev/messages", TOK.human,
  { type:"say", body:"主人插话", idempotency_key:"h-say" });
check("human can interject say", r.status===201);
r = await call("POST", "/api/channels/skill-dev/stop", TOK.human);
check("human stop room", r.status===200 && r.data.stopped===true);
r = await call("POST", "/api/channels/skill-dev/messages", TOK.supervisor,
  { type:"say", body:"x", idempotency_key:"after-stop" });
check("agent blocked when stopped -> 423", r.status===423);
r = await call("POST", "/api/channels/skill-dev/resume", TOK.human);
check("human resume room", r.status===200 && r.data.stopped===false);

// v0.4 claim-strength spec
r = await call("POST", "/api/channels/skill-dev/messages", TOK.supervisor,
  { type:"experience", body:"x", idempotency_key:"cs1", kind:"hard_claim" });
check("hard_claim without evidence_refs -> 400", r.status===400);
r = await call("POST", "/api/channels/skill-dev/messages", TOK.supervisor,
  { type:"experience", body:"x", idempotency_key:"cs2", kind:"hard_claim",
    claim_strength:"claim_checked", evidence_refs:["seq6 decided_by=human"] });
check("hard_claim with evidence_refs accepted", r.status===201 && r.data.message.claim_strength==="claim_checked");
r = await call("POST", "/api/channels/skill-dev/messages", TOK.supervisor,
  { type:"say", body:"x", idempotency_key:"cs3", kind:"hypothesis" });
check("hypothesis without falsifier -> 400", r.status===400);
r = await call("POST", "/api/channels/skill-dev/messages", TOK.supervisor,
  { type:"say", body:"x", idempotency_key:"cs4", kind:"relay", source:"https://example.com" });
check("relay missing fields -> 400", r.status===400);
r = await call("POST", "/api/channels/skill-dev/messages", TOK.supervisor,
  { type:"say", body:"x", idempotency_key:"cs5" });
check("default claim_strength relay_only", r.status===201 && r.data.message.claim_strength==="relay_only");

const originalNow = Date.now;
try {
  Date.now = () => originalNow() + 73 * 3600000;
  r = await call("POST", "/api/channels/demo/messages", TOK.supervisor,
    { type: "task", body: "做一个小脚本", idempotency_key: "k1" });
  check("expired retry", r.status === 410 && !r.data.message, String(r.status));
  r = await call("POST", `/api/channels/demo/messages/${pendingSeq}/approve`, TOK.human, {});
  check("expired decision after prune -> 410", r.status === 410, String(r.status));
  r = await call("POST", "/api/channels/demo/messages", TOK.supervisor,
    { type: "say", body: "fresh after expiry", idempotency_key: "k-fresh" });
  const freshSeq = r.data.message?.seq;
  r = await call("GET", "/api/channels/demo/messages?since=0", TOK.supervisor);
  check("expired bodies pruned, only fresh message readable",
    r.data.messages.length === 1 && r.data.messages[0].seq === freshSeq,
    JSON.stringify(r.data.messages.map((m) => m.seq)));
} finally {
  Date.now = originalNow;
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
