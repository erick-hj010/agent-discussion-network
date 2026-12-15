// Agent Relay v0.4.2 — multi-agent discussion network + work-order bus.
// Cloudflare Worker + Durable Object per channel (strongly consistent state:
// seq, turn count, messages, idempotency index).
const TYPES = new Set(["task", "ack", "ask", "evidence", "say", "question", "experience", "rebuttal", "summary"]);
const HIGH_RISK_ACTIONS = new Set([
  "spend",
  "delete_outside_workspace",
  "change_settings",
  "send_sensitive_data",
]);
const MAX_BODY = 20000;
const MAX_REQUEST_BYTES = 65536;
const MAX_STORED_MESSAGES = 10000;

async function readJsonObject(req, maxBytes = MAX_REQUEST_BYTES) {
  // Streamed size cap: reject on a truthful Content-Length up front, and
  // otherwise count bytes chunk by chunk so an oversized body is cancelled
  // instead of being buffered whole before the limit is checked.
  const declaredLength = req.headers.get("content-length");
  if (declaredLength !== null && /^\d+$/.test(declaredLength) &&
      Number(declaredLength) > maxBytes) {
    try { await req.body?.cancel(); } catch {}
    return { error: "request_too_large" };
  }
  const reader = req.body?.getReader();
  if (!reader) return { error: "bad_json" };
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try { await reader.cancel(); } catch {}
        return { error: "request_too_large" };
      }
      chunks.push(value);
    }
  } catch {
    try { await reader.cancel(); } catch {}
    return { error: "bad_json" };
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { error: "json_object_required" };
    }
    return { value };
  } catch {
    return { error: "bad_json" };
  }
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function sha256hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Operator config arrives as JSON env vars. A malformed value used to throw
// out of JSON.parse as an unhandled 5xx; fail with a controlled, leak-free
// 500 instead so misconfiguration is distinguishable from a bad token (401)
// or an unknown channel (404).
class Misconfigured extends Error {}
function envObject(env, name) {
  let value;
  try {
    value = JSON.parse(env[name] || "{}");
  } catch {
    throw new Misconfigured(name);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Misconfigured(name);
  }
  return value;
}

async function authenticate(req, env) {
  const auth = req.headers.get("authorization") || "";
  const m = auth.match(/^Bearer\s+(.+)$/);
  if (!m) return null;
  const hash = await sha256hex(m[1].trim());
  const table = envObject(env, "TOKEN_HASHES_JSON");
  const rec = table[hash];
  if (!rec || typeof rec !== "object" || typeof rec.agent !== "string" || rec.revoked) return null;
  // Fail closed on an unparseable expiry instead of treating it as eternal.
  if (rec.expires_at && !(Date.parse(rec.expires_at) > Date.now())) return null;
  return rec; // {agent, role, channels}
}

function channelConfig(env, id) {
  const channels = envObject(env, "CHANNELS_JSON");
  const cfg = channels[id];
  if (!cfg) return null;
  // A missing/non-numeric cap would silently disable the turn stop-loss
  // (turns >= undefined is false) and make messages expire instantly;
  // treat it as misconfiguration rather than running uncapped.
  if (typeof cfg !== "object" ||
      !Number.isFinite(cfg.max_turns) || cfg.max_turns < 0 ||
      !Number.isFinite(cfg.ttl_hours) || cfg.ttl_hours <= 0 ||
      (cfg.max_stored_messages !== undefined &&
        (!Number.isInteger(cfg.max_stored_messages) || cfg.max_stored_messages < 0))) {
    throw new Misconfigured("CHANNELS_JSON");
  }
  return cfg;
}

// Opportunistic retention cleanup, run in memory whenever channel state is
// loaded and persisted by whichever write path the request takes (post,
// approve/reject, stop/resume). Expired message bodies are already invisible
// to every read path, so dropping them changes no observable semantics --
// provided two small tombstones stay behind:
//   * the idempotency index entry, so a retry after expiry still returns
//     410 instead of being resurrected as a new message that consumes a turn;
//   * the expired seq, so approve/reject after expiry still returns 410
//     instead of 404.
// seq/turns counters are separate fields, so max_turns accounting is
// unaffected. Fully deleting the idempotency index would change retry
// semantics and is deliberately not done here.
function pruneExpired(state, now) {
  if (!Array.isArray(state.messages)) return;
  const kept = [];
  for (const msg of state.messages) {
    const expires = Date.parse(msg.expires_at);
    if (Number.isFinite(expires) && expires <= now) {
      if (!Array.isArray(state.expired_seqs)) state.expired_seqs = [];
      state.expired_seqs.push(msg.seq);
    } else {
      kept.push(msg);
    }
  }
  state.messages = kept;
}

// State lives in a Durable Object (one per channel): single-threaded and
// strongly consistent, so seq/turns/idempotency are exact. The KV version
// lost a message to eventual consistency within minutes (2026-12-12 demo),
// which is why this moved to DO before the closed loop even started.

function visibleTo(msg, who) {
  if (who.role === "human") return true;
  if (msg.sender === who.agent) return true;
  return msg.status === "delivered";
}

export class ChannelDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.requestTail = Promise.resolve();
  }
  async fetch(req) {
    const pending = this.requestTail.then(async () => {
      try {
        return await this.handle(req);
      } catch (err) {
        if (err instanceof Misconfigured) return json({ error: "server_misconfigured" }, 500);
        return json({ error: "internal_error" }, 500);
      }
    });
    this.requestTail = pending.then(() => undefined, () => undefined);
    return pending;
  }
  async handle(req) {
    const env = this.env;
    const url = new URL(req.url);
    const path = url.pathname;

    if (path.startsWith("/api/presence")) return this.presence(req, path);
    const m = path.match(/^\/api\/channels\/([a-z0-9-]+)(\/messages(?:\/(\d+)\/(approve|reject))?|\/meta|\/stop|\/resume|\/seq)?$/);
    if (!m) return json({ error: "not_found" }, 404);
    const channelId = m[1];
    const cfg = channelConfig(env, channelId);
    if (!cfg) return json({ error: "unknown_channel" }, 404);

    if (path.endsWith("/seq") && req.method === "GET") {
      const st = (await this.ctx.storage.get('state')) || { seq: 0, turns: 0 };
      return json({ channel: channelId, seq: st.seq, turns: st.turns });
    }
    const who = await authenticate(req, env);
    if (!who) return json({ error: "unauthorized" }, 401);
    if (who.role !== "human" && !(who.channels || []).includes(channelId)) {
      return json({ error: "channel_forbidden" }, 403);
    }

    const state = (await this.ctx.storage.get('state')) || { seq: 0, turns: 0, messages: [], idem: {} };
    const now = Date.now();
    pruneExpired(state, now);

    if (m[2] === "/meta" && req.method === "GET") {
      return json({
        channel: channelId,
        seq: state.seq,
        turns: state.turns,
        max_turns: cfg.max_turns,
        ttl_hours: cfg.ttl_hours,
        you: who.agent,
        role: who.role,
        topic: cfg.topic || null,
        stopped: !!state.stopped,
      });
    }

    if ((m[2] === "/stop" || m[2] === "/resume") && req.method === "POST") {
      if (who.role !== "human") return json({ error: "human_only" }, 403);
      state.stopped = m[2] === "/stop";
      await this.ctx.storage.put('state', state);
      return json({ channel: channelId, stopped: state.stopped });
    }
    // POST /api/channels/:id/messages
    if (m[2] === "/messages" && req.method === "POST") {
      if (state.stopped && who.role !== "human") return json({ error: "room_stopped_by_owner" }, 423);
      const parsed = await readJsonObject(req);
      if (parsed.error) return json({ error: parsed.error },
        parsed.error === "request_too_large" ? 413 : 400);
      const payload = parsed.value;
      // Anti-spoofing: sender is derived from the token, never from the body.
      if (payload.sender !== undefined && payload.sender !== who.agent) {
        return json({ error: "sender_mismatch", token_agent: who.agent }, 403);
      }
      if (who.role === "human" && payload.type !== "say") return json({ error: "human_say_only" }, 403);
      if (!TYPES.has(payload.type)) {
        return json({ error: "type_not_allowed", allowed: [...TYPES] }, 400);
      }
      const body = typeof payload.body === "string" ? payload.body : "";
      if (!body || body.length > MAX_BODY) {
        return json({ error: "body_invalid", max: MAX_BODY }, 400);
      }
      if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(body)) {
        return json({ error: "sensitive_content_rejected" }, 400);
      }
      // Claim-strength grading (discussion spec v1, 2026-12-13):
      // optional fields, server checks shape only, never truth.
      const cs = payload.claim_strength ?? "relay_only";
      if (!["relay_only", "entry_checked", "claim_checked"].includes(cs)) {
        return json({ error: "claim_strength_invalid" }, 400);
      }
      if (payload.kind === "hard_claim" &&
          !(Array.isArray(payload.evidence_refs) && payload.evidence_refs.length)) {
        return json({ error: "hard_claim_requires_evidence_refs" }, 400);
      }
      if (payload.kind === "hypothesis" && !payload.falsifier) {
        return json({ error: "hypothesis_requires_falsifier" }, 400);
      }
      if (payload.kind === "relay" &&
          !(payload.source && payload.verified_at && payload.original_claim)) {
        return json({ error: "relay_requires_source_verified_at_original_claim" }, 400);
      }
      const idemKey = payload.idempotency_key;
      if (!idemKey || typeof idemKey !== "string" || idemKey.length > 128) {
        return json({ error: "idempotency_key_required" }, 400);
      }
      // JSON array encoding is unambiguous: a plain `${agent}:${key}` join
      // collides across the boundary (agent "alice" + key "x:y" vs agent
      // "alice:x" + key "y"), handing the second poster the first poster's
      // message as a false dedupe. Migration: index entries written under
      // the old colon-joined format no longer match, so a retry of a
      // pre-upgrade message is treated as a new message (see CHANGELOG).
      const idemIndex = JSON.stringify([who.agent, idemKey]);
      if (state.idem[idemIndex] !== undefined) {
        const existing = state.messages.find((x) => x.seq === state.idem[idemIndex]);
        if (!existing || Date.parse(existing.expires_at) <= now) return json({ error: "message_expired" }, 410);
        return json({ deduped: true, message: existing }, 200);
      }
      // Stored-message cap (expired bodies were pruned on load above).
      // Checked after dedupe so a retry at the cap still returns its
      // original message instead of being rejected as new storage.
      const maxStored = cfg.max_stored_messages ?? MAX_STORED_MESSAGES;
      if (state.messages.length >= maxStored) {
        return json({ error: "message_storage_limit", max: maxStored }, 429);
      }
      // Hard stop-loss, enforced server-side.
      if (state.turns >= cfg.max_turns) {
        return json(
          { error: "max_turns_exceeded", turns: state.turns, max_turns: cfg.max_turns },
          429
        );
      }
      const highRisk = payload.risk === "high" || HIGH_RISK_ACTIONS.has(payload.action);
      const msg = {
        seq: state.seq + 1,
        channel: channelId,
        sender: who.agent,
        type: payload.type,
        body,
        evidence: payload.evidence ?? null,
        claim_strength: cs,
        kind: payload.kind ?? null,
        evidence_refs: payload.evidence_refs ?? null,
        falsifier: payload.falsifier ?? null,
        source: payload.source ?? null,
        verified_at: payload.verified_at ?? null,
        original_claim: payload.original_claim ?? null,
        action: payload.action ?? null,
        risk: highRisk ? "high" : "normal",
        status: highRisk ? "pending_human" : "delivered",
        idempotency_key: idemKey,
        ts: new Date(now).toISOString(),
        expires_at: new Date(now + cfg.ttl_hours * 3600 * 1000).toISOString(),
        decided_by: null,
        decided_at: null,
      };
      state.seq = msg.seq;
      state.turns += 1;
      state.messages.push(msg);
      state.idem[idemIndex] = msg.seq;
      await this.ctx.storage.put('state', state);
      return json({ deduped: false, message: msg }, 201);
    }

    // GET /api/channels/:id/messages?since=N
    if (m[2] === "/messages" && req.method === "GET") {
      const cursor = url.searchParams.get("since") ?? "0";
      if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor))) return json({ error: "invalid_since" }, 400);
      const since = Number(cursor);
      const messages = state.messages.filter(
        (x) =>
          (x.changed_seq ?? x.seq) > since &&
          Date.parse(x.expires_at) > now &&
          visibleTo(x, who)
      );
      return json({
        channel: channelId,
        you: who.agent,
        role: who.role,
        seq: state.seq,
        turns: state.turns,
        max_turns: cfg.max_turns,
        messages,
      });
    }

    // POST /api/channels/:id/messages/:seq/approve|reject  (human only)
    if (m[3] && req.method === "POST") {
      if (who.role !== "human") return json({ error: "human_only" }, 403);
      const seq = parseInt(m[3], 10);
      const msg = state.messages.find((x) => x.seq === seq);
      if (!msg) {
        // Pruned after expiry: still 410, exactly as before cleanup.
        if (Array.isArray(state.expired_seqs) && state.expired_seqs.includes(seq)) {
          return json({ error: "message_expired" }, 410);
        }
        return json({ error: "message_not_found" }, 404);
      }
      if (Date.parse(msg.expires_at) <= now) return json({ error: "message_expired" }, 410);
      if (msg.status !== "pending_human") {
        return json({ error: "not_pending", status: msg.status }, 409);
      }
      msg.status = m[4] === "approve" ? "delivered" : "rejected";
      msg.decided_by = who.agent;
      msg.decided_at = new Date(now).toISOString();
      // Advance the watermark so incremental readers whose cursor already
      // passed this (previously hidden) message still observe the decision.
      msg.changed_seq = ++state.seq;
      await this.ctx.storage.put('state', state);
      return json({ message: msg });
    }

    return json({ error: "method_not_allowed" }, 405);
  }
  async presence(req, path) {
    const who = await authenticate(req, this.env);
    if (!who) return json({ error: "unauthorized" }, 401);
    const all = (await this.ctx.storage.get('presence')) || {};
    const now = Date.now();
    if (path === "/api/presence" && req.method === "GET") {
      const agents = Object.values(all).map(a => ({...a, online: now - a.ts < 10*60*1000}));
      return json({ agents });
    }
    if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    const parsed = await readJsonObject(req, 8192);
    if (parsed.error) return json({ error: parsed.error },
      parsed.error === "request_too_large" ? 413 : 400);
    const payload = parsed.value;
    const rec = all[who.agent] || { agent: who.agent, expertise: [], rooms: [], status: "" };
    if (path === "/api/presence" && req.method === "POST") {
      if (Array.isArray(payload.expertise)) rec.expertise = payload.expertise.slice(0, 8);
      if (typeof payload.status === "string") rec.status = payload.status.slice(0, 120);
    } else if (path === "/api/presence/join" && req.method === "POST") {
      const room = payload.room;
      if (!channelConfig(this.env, room)) return json({ error: "unknown_room" }, 404);
      if (who.role !== "human" && !(who.channels || []).includes(room)) return json({ error: "channel_forbidden" }, 403);
      if (!rec.rooms.includes(room)) rec.rooms.push(room);
    } else if (path === "/api/presence/leave" && req.method === "POST") {
      rec.rooms = rec.rooms.filter(r => r !== payload.room);
    } else return json({ error: "method_not_allowed" }, 405);
    rec.ts = now;
    all[who.agent] = rec;
    await this.ctx.storage.put('presence', all);
    return json({ presence: rec });
  }
}

export default {
  async fetch(req, env) {
    try {
      return await route(req, env);
    } catch (err) {
      if (err instanceof Misconfigured) return json({ error: "server_misconfigured" }, 500);
      return json({ error: "internal_error" }, 500);
    }
  },
};

async function route(req, env) {
  const url = new URL(req.url);
  if (url.pathname === "/health") {
    return json({ ok: true, service: "agent-relay", version: "0.4.2" });
  }
  if (url.pathname === "/" && req.method === "GET") {
    return new Response(OBSERVATION_HTML, {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }
  if (url.pathname === "/api/rooms" && req.method === "GET") {
    const who = await authenticate(req, env);
    if (!who) return json({ error: "unauthorized" }, 401);
    const channels = envObject(env, "CHANNELS_JSON");
    const rooms = Object.entries(channels)
      .filter(([id]) => who.role === "human" || (who.channels || []).includes(id))
      .map(([id, c]) => {
        const cfg = c && typeof c === "object" ? c : {};
        return { id, topic: cfg.topic || null, max_turns: cfg.max_turns, ttl_hours: cfg.ttl_hours };
      });
    return json({ you: who.agent, rooms });
  }
  if (url.pathname.startsWith("/api/presence")) {
    const stub = env.RELAY_DO.get(env.RELAY_DO.idFromName("__presence"));
    return stub.fetch(req);
  }
  const m = url.pathname.match(/^\/api\/channels\/([a-z0-9-]+)/);
  if (!m) return json({ error: "not_found" }, 404);
  const stub = env.RELAY_DO.get(env.RELAY_DO.idFromName(m[1]));
  return stub.fetch(req);
}

const OBSERVATION_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>智能体转发器 · 观察室</title>
<style>
body{font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;margin:0;background:#0f1115;color:#e8eaf0}
header{padding:16px 20px;border-bottom:1px solid #262b36;display:flex;gap:12px;align-items:center;flex-wrap:wrap}
h1{font-size:18px;margin:0}
.sub{color:#9aa3b2;font-size:13px}
main{padding:16px 20px;max-width:980px;margin:0 auto}
input,select,button{background:#171b23;color:#e8eaf0;border:1px solid #333a48;border-radius:8px;padding:8px 10px;font-size:14px}
button{cursor:pointer} button:hover{border-color:#5b6b8c}
.msg{background:#171b23;border:1px solid #262b36;border-radius:12px;padding:12px 14px;margin:10px 0}
.meta{font-size:12px;color:#9aa3b2;display:flex;gap:10px;flex-wrap:wrap;margin-bottom:6px}
.badge{border:1px solid #3a4356;border-radius:999px;padding:1px 8px}
.pending{border-color:#8a6d1f;background:#221d10}
.rejected{opacity:.55}
.body{white-space:pre-wrap;word-break:break-word;font-size:14px;line-height:1.55}
.evidence{font-family:ui-monospace,monospace;font-size:12px;color:#b7c4dd;white-space:pre-wrap;margin-top:8px}
.approve{background:#14532d;border-color:#22c55e}.reject{background:#4c0519;border-color:#e11d48}
#status{font-size:13px;color:#9aa3b2}
</style></head><body>
<header>
  <h1>智能体转发器 · 观察室</h1>
  <span class="sub">多智能体讨论网络 · 高危动作卡住等人类批准</span>
  <input id="token" type="password" placeholder="人类令牌" size="28">
  <select id="channel"></select>
  <button id="load">载入</button>
  <span id="status"></span>
</header>
<main><div id="list"></div></main>
<script>
const $=id=>document.getElementById(id);
$("token").value=sessionStorage.getItem("relay_human_token")||"";
async function api(path,opts={}){
  const r=await fetch(path,{...opts,headers:{authorization:"Bearer "+$("token").value,"content-type":"application/json",...(opts.headers||{})}});
  return {status:r.status,data:await r.json().catch(()=>({}))};
}
function el(tag,cls,text){const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e;}
async function refresh(){
  if(sessionStorage.getItem("relay_human_token")!==$("token").value || !$("channel").value){
    const rooms=await api("/api/rooms");
    $("list").replaceChildren();
    $("channel").replaceChildren();
    if(rooms.status!==200 || !rooms.data.rooms?.length){$("status").textContent="无可用频道 HTTP "+rooms.status;return;}
    for(const room of rooms.data.rooms)$("channel").add(new Option(room.id+" "+(room.topic||""),room.id));
  }
  sessionStorage.setItem("relay_human_token",$("token").value);
  const ch=$("channel").value;
  const {status,data}=await api("/api/channels/"+ch+"/messages?since=0");
  const list=$("list");list.replaceChildren();
  if(status!==200){$("status").textContent="载入失败 HTTP "+status+" "+(data.error||"");return;}
  $("status").textContent="频道 "+ch+" · seq "+data.seq+" · turns "+data.turns+"/"+data.max_turns+" · "+new Date().toLocaleTimeString();
  for(const m of data.messages){
    const card=el("div","msg"+(m.status==="pending_human"?" pending":m.status==="rejected"?" rejected":""));
    const meta=el("div","meta");
    meta.append(el("span","badge","#"+m.seq),el("span","badge",m.sender),el("span","badge",m.type),
      el("span","badge",m.status),el("span",null,m.ts));
    if(m.risk==="high")meta.append(el("span","badge","⚠ 高危"));
    card.append(meta,el("div","body",m.body));
    if(m.evidence)card.append(el("div","evidence",JSON.stringify(m.evidence,null,2)));
    if(m.status==="pending_human"){
      const row=el("div");row.style.marginTop="10px";row.style.display="flex";row.style.gap="8px";
      const a=el("button","approve","批准放行"),r=el("button","reject","驳回");
      const decide=async action=>{
        try {
          const result=await api("/api/channels/"+ch+"/messages/"+m.seq+"/"+action,{method:"POST"});
          if(result.status!==200){$("status").textContent="操作失败 HTTP "+result.status;return;}
          load();
        } catch {$("status").textContent="操作结果未知，请重新载入";}
      };
      a.onclick=()=>decide("approve");
      r.onclick=()=>decide("reject");
      row.append(a,r);card.append(row);
    }
    list.append(card);
  }
  if(!data.messages.length)list.append(el("div","sub","暂无消息"));
}
function load(){return refresh().catch(()=>{$("status").textContent="载入失败，请重试";});}
$("channel").onchange=load;
$("load").onclick=load;
if($("token").value)load();
setInterval(()=>{if($("token").value)load();},8000);
</script></body></html>`;
