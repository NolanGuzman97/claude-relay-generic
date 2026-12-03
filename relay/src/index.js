// Claude relay: a tiny task queue between a remote client (phone assistant, script, etc.) and Claude Code on your computer.
//
// Client side (Authorization: Bearer RELAY_TOKEN)
//   GET  /health            -> is the listener online?
//   POST /tasks             -> queue a task {text, agent?, follow_up_of?}
//   GET  /tasks/:id         -> status + result of one task
//   GET  /tasks             -> 20 most recent tasks
//
// Listener side (Authorization: Bearer LISTENER_TOKEN)
//   POST /listener/claim             -> next queued task (or 204), marks it running
//   POST /listener/tasks/:id/result  -> {status, result, session_id}
//   POST /listener/notify            -> {subject, body}: emails you (fixed address, max 60/day; optional)
//   POST /listener/hello             -> listener (re)started: unfinished "running" tasks go back to the queue
//   POST /listener/progress          -> {run_id, kind, agent, label, state, steps:[{ts,text}]}: live status
//   POST /listener/approvals         -> {tool, summary, source}: records a request (emails you if configured), returns a 6-character code
//   GET  /listener/approvals/:code   -> {status: pending|approved|denied|expired}
//
// Approvals (Authorization: Bearer RELAY_TOKEN)
//   GET  /approvals                  -> pending approval requests
//   POST /approvals/:code            -> {decision: approve|deny, note?}
//
// Status page (protected by Cloudflare Access, not by a token)
//   GET  /status                     -> phone-friendly page: what each agent is doing right now
//   GET  /status/data                -> the same data as JSON
//
// One Durable Object holds the queue in SQLite, so reads and writes are consistent.

import { DurableObject } from "cloudflare:workers";
import { EmailMessage } from "cloudflare:email";

const MAX_TEXT = 20_000;        // chars per request from the client
const MAX_RESULT = 100_000;     // chars per result from the listener
const MAX_QUEUED = 50;          // refuse new work beyond this backlog
const ONLINE_WINDOW_MS = 120_000; // listener counts as online if seen in the last 2 min
const STALE_RUNNING_MS = 2 * 60 * 60 * 1000; // a "running" task with no result after 2 h goes back to the queue
const AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/" && request.method === "GET") {
      return json({ name: "claude-relay", docs: "See README.md; all routes need a bearer token." });
    }

    if (url.pathname === "/status" || url.pathname === "/status/data") {
      const who = await verifyAccess(request, env);
      if (!who.ok) return new Response(who.message, { status: who.status, headers: { "content-type": "text/plain; charset=utf-8" } });
      if (url.pathname === "/status") return new Response(STATUS_PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'" } });
      const stub = env.QUEUE.get(env.QUEUE.idFromName("main"));
      return stub.handle("GET", "/internal/status", null);
    }
    if (url.pathname.startsWith("/internal/")) return json({ error: "not found" }, 404);

    const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const isListenerRoute = url.pathname.startsWith("/listener/");
    const expected = isListenerRoute ? env.LISTENER_TOKEN : env.RELAY_TOKEN;
    if (!expected || !(await safeEqual(token, expected))) {
      return json({ error: "unauthorized" }, 401);
    }

    const stub = env.QUEUE.get(env.QUEUE.idFromName("main"));
    return stub.handle(request.method, url.pathname, request.method === "POST" ? await readJson(request) : null);
  },
};

export class TaskQueue extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL,
        status TEXT NOT NULL,            -- queued | running | done | failed | needs_approval
        text TEXT NOT NULL,
        agent TEXT,
        follow_up_of TEXT,
        session_id TEXT,
        result TEXT
      );
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        created INTEGER NOT NULL,
        expires INTEGER NOT NULL,
        status TEXT NOT NULL,            -- pending | approved | denied | expired
        source TEXT,
        tool TEXT NOT NULL,
        summary TEXT NOT NULL,
        note TEXT
      );
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,              -- task (from the client) | routine (your own scheduled jobs)
        agent TEXT,
        label TEXT,
        state TEXT NOT NULL,             -- running | waiting | done | failed | needs_approval
        started INTEGER NOT NULL,
        updated INTEGER NOT NULL,        -- last step
        alive INTEGER NOT NULL,          -- last message from the listener about this run
        last_step TEXT
      );
      CREATE TABLE IF NOT EXISTS steps (run_id TEXT NOT NULL, ts INTEGER NOT NULL, text TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS steps_run ON steps (run_id, ts);
    `);
  }

  async handle(method, path, body) {
    if (body === undefined) return json({ error: "body must be JSON" }, 400);
    const now = Date.now();

    // ----- Client side -----
    if (method === "GET" && path === "/health") {
      const seen = Number(this.getMeta("listener_last_seen") || 0);
      const queued = this.one("SELECT COUNT(*) AS n FROM tasks WHERE status = 'queued'").n;
      return json({
        listener_online: now - seen < ONLINE_WINDOW_MS,
        listener_last_seen: seen ? new Date(seen).toISOString() : null,
        queued,
      });
    }

    if (method === "POST" && path === "/tasks") {
      const text = typeof body?.text === "string" ? body.text.trim() : "";
      if (!text) return json({ error: "text is required" }, 400);
      if (text.length > MAX_TEXT) return json({ error: `text is longer than ${MAX_TEXT} characters` }, 413);
      const agent = body.agent && body.agent !== "auto" ? String(body.agent) : null;
      if (agent && !AGENT_NAME.test(agent)) return json({ error: "agent must be a lowercase agent name" }, 400);
      let followUp = body.follow_up_of ? String(body.follow_up_of) : null;
      if (followUp && !this.one("SELECT id FROM tasks WHERE id = ?", followUp)) {
        return json({ error: "follow_up_of names an unknown task" }, 400);
      }
      const backlog = this.one("SELECT COUNT(*) AS n FROM tasks WHERE status = 'queued'").n;
      if (backlog >= MAX_QUEUED) return json({ error: "queue is full; try again later" }, 429);

      const id = "t_" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
      this.sql.exec(
        "INSERT INTO tasks (id, created, updated, status, text, agent, follow_up_of) VALUES (?, ?, ?, 'queued', ?, ?, ?)",
        id, now, now, text, agent, followUp,
      );
      const seen = Number(this.getMeta("listener_last_seen") || 0);
      return json({
        id,
        status: "queued",
        listener_online: now - seen < ONLINE_WINDOW_MS,
        note: now - seen < ONLINE_WINDOW_MS
          ? "Claude will pick this up within seconds."
          : "The listener is offline or asleep; this runs as soon as it is back.",
      }, 201);
    }

    if (method === "GET" && path === "/tasks") {
      const rows = this.all(
        "SELECT id, created, updated, status, agent, substr(text, 1, 200) AS text FROM tasks ORDER BY created DESC LIMIT 20",
      );
      return json({ tasks: rows.map(publicTask) });
    }

    let m = path.match(/^\/tasks\/(t_[a-f0-9]{12})$/);
    if (method === "GET" && m) {
      const row = this.one("SELECT * FROM tasks WHERE id = ?", m[1]);
      if (!row) return json({ error: "not found" }, 404);
      const run = this.one("SELECT * FROM runs WHERE id = ?", row.id);
      const out = publicTask(row);
      if (run) {
        out.progress = {
          state: run.state,
          last_activity: new Date(run.updated).toISOString(),
          recent_steps: this.all("SELECT ts, text FROM steps WHERE run_id = ? ORDER BY ts DESC LIMIT 8", row.id)
            .reverse().map((x) => `${new Date(x.ts).toISOString().slice(11, 16)} UTC ${x.text}`),
        };
      }
      return json(out);
    }

    // ----- Listener side -----
    if (method === "POST" && path === "/listener/claim") {
      this.setMeta("listener_last_seen", String(now));
      // Requeue tasks whose listener vanished mid-run (e.g. the computer rebooted).
      this.sql.exec("UPDATE tasks SET status = 'queued', updated = ? WHERE status = 'running' AND updated < ?", now, now - STALE_RUNNING_MS);
      const row = this.one("SELECT * FROM tasks WHERE status = 'queued' ORDER BY created ASC LIMIT 1");
      if (!row) return new Response(null, { status: 204 });
      this.sql.exec("UPDATE tasks SET status = 'running', updated = ? WHERE id = ?", now, row.id);
      const parent = row.follow_up_of ? this.one("SELECT session_id FROM tasks WHERE id = ?", row.follow_up_of) : null;
      return json({
        id: row.id,
        text: row.text,
        agent: row.agent,
        resume_session_id: parent?.session_id || null,
      });
    }

    m = path.match(/^\/listener\/tasks\/(t_[a-f0-9]{12})\/result$/);
    if (method === "POST" && m) {
      this.setMeta("listener_last_seen", String(now));
      const status = ["done", "failed", "needs_approval"].includes(body?.status) ? body.status : null;
      if (!status) return json({ error: "status must be done, failed or needs_approval" }, 400);
      const result = String(body.result ?? "").slice(0, MAX_RESULT);
      const sessionId = body.session_id ? String(body.session_id).slice(0, 200) : null;
      const changed = this.sql.exec(
        "UPDATE tasks SET status = ?, result = ?, session_id = ?, updated = ? WHERE id = ? AND status = 'running'",
        status, result, sessionId, now, m[1],
      ).rowsWritten;
      if (!changed) return json({ error: "no running task with that id" }, 409);
      return json({ ok: true });
    }

    if (method === "POST" && path === "/listener/hello") {
      this.setMeta("listener_last_seen", String(now));
      const requeued = this.sql.exec("UPDATE tasks SET status = 'queued', updated = ? WHERE status = 'running'", now).rowsWritten;
      this.sql.exec("UPDATE runs SET state = 'failed', last_step = 'Stopped: the listener restarted (task re-queued)' WHERE kind = 'task' AND state IN ('running','waiting')");
      return json({ ok: true, requeued });
    }

    if (method === "POST" && path === "/listener/progress") {
      this.setMeta("listener_last_seen", String(now));
      const id = String(body?.run_id ?? "");
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) return json({ error: "run_id is required" }, 400);
      const state = ["running", "waiting", "done", "failed", "needs_approval"].includes(body?.state) ? body.state : null; // null: heartbeat, keep state
      const kind = body?.kind === "routine" ? "routine" : "task";
      const steps = (Array.isArray(body?.steps) ? body.steps : []).slice(-300)
        .map((x) => ({ ts: Math.min(Number(x?.ts) || now, now), text: String(x?.text ?? "").slice(0, 300) }))
        .filter((x) => x.text);
      const last = steps.length ? steps[steps.length - 1] : null;
      this.sql.exec(
        `INSERT INTO runs (id, kind, agent, label, state, started, updated, alive, last_step) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET state = COALESCE(?, runs.state), alive = excluded.alive,
           updated = CASE WHEN ? THEN excluded.updated ELSE runs.updated END,
           last_step = COALESCE(?, runs.last_step),
           agent = COALESCE(NULLIF(excluded.agent, ''), runs.agent), label = COALESCE(NULLIF(excluded.label, ''), runs.label)`,
        id, kind, String(body?.agent ?? "").slice(0, 64), String(body?.label ?? "").slice(0, 200), state || "running",
        steps.length ? steps[0].ts : now, last ? last.ts : now, now, last ? last.text : null, state, last ? 1 : 0, last ? last.text : null,
      );
      for (const x of steps) this.sql.exec("INSERT INTO steps (run_id, ts, text) VALUES (?, ?, ?)", id, x.ts, x.text);
      // Keep it small: 300 steps per run, 7 days of history.
      this.sql.exec("DELETE FROM steps WHERE run_id = ? AND rowid NOT IN (SELECT rowid FROM steps WHERE run_id = ? ORDER BY ts DESC LIMIT 300)", id, id);
      if (Math.random() < 0.05) {
        const cutoff = now - 7 * 86_400_000;
        this.sql.exec("DELETE FROM steps WHERE run_id IN (SELECT id FROM runs WHERE updated < ?)", cutoff);
        this.sql.exec("DELETE FROM runs WHERE updated < ?", cutoff);
      }
      return json({ ok: true });
    }

    if (method === "GET" && path === "/internal/status") {
      const seen = Number(this.getMeta("listener_last_seen") || 0);
      this.sql.exec("UPDATE approvals SET status = 'expired' WHERE status = 'pending' AND expires <= ?", now);
      const runs = this.all("SELECT * FROM runs ORDER BY CASE WHEN state IN ('running','waiting') THEN 0 ELSE 1 END, updated DESC LIMIT 25");
      return json({
        now: new Date(now).toISOString(),
        listener_online: now - seen < ONLINE_WINDOW_MS,
        listener_last_seen: seen ? new Date(seen).toISOString() : null,
        queued: this.all("SELECT id, created, agent, substr(text, 1, 140) AS text FROM tasks WHERE status = 'queued' ORDER BY created")
          .map((t) => ({ id: t.id, agent: t.agent || "auto", text: t.text, created: new Date(t.created).toISOString() })),
        approvals: this.all("SELECT id, tool, source, created, expires FROM approvals WHERE status = 'pending' ORDER BY created")
          .map((a) => ({ id: a.id, tool: a.tool, source: a.source, created: new Date(a.created).toISOString(), expires: new Date(a.expires).toISOString() })),
        runs: runs.map((r) => ({
          id: r.id, kind: r.kind, agent: r.agent, label: r.label, state: r.state,
          started: new Date(r.started).toISOString(), last_activity: new Date(r.updated).toISOString(),
          last_heard: new Date(r.alive).toISOString(), last_step: r.last_step,
          steps: this.all("SELECT ts, text FROM steps WHERE run_id = ? ORDER BY ts DESC LIMIT 40", r.id).reverse()
            .map((x) => ({ ts: new Date(x.ts).toISOString(), text: x.text })),
        })),
      });
    }

    if (method === "POST" && path === "/listener/notify") {
      const subject = String(body?.subject ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 200);
      if (!subject) return json({ error: "subject is required" }, 400);
      const r = await this.sendMail(subject, String(body?.body ?? "").slice(0, 100_000), now);
      return json(r.body, r.status);
    }

    // ----- Remote approvals (listener asks, the client decides) -----
    if (method === "POST" && path === "/listener/approvals") {
      this.setMeta("listener_last_seen", String(now));
      const tool = String(body?.tool ?? "").slice(0, 200);
      const summary = String(body?.summary ?? "").slice(0, 4000);
      const source = String(body?.source ?? "").slice(0, 200);
      const waitMin = Math.min(Math.max(Number(body?.wait_minutes) || 20, 1), 120);
      if (!tool) return json({ error: "tool is required" }, 400);
      const pending = this.one("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending' AND expires > ?", now).n;
      if (pending >= 20) return json({ error: "too many pending approvals" }, 429);
      let id;
      do { id = code(); } while (this.one("SELECT id FROM approvals WHERE id = ?", id));
      this.sql.exec("INSERT INTO approvals (id, created, expires, status, source, tool, summary) VALUES (?, ?, ?, 'pending', ?, ?, ?)",
        id, now, now + waitMin * 60_000, source, tool, summary);
      const mail = await this.sendMail(
        `Approval needed ${id}: ${tool}`.slice(0, 200),
        [`Claude Code on your computer is waiting for your OK.`, ``, `Approval code: ${id}`, `From: ${source || "Claude Code"}`, `Action: ${tool}`, ``, summary, ``,
         `Approve or deny with POST /approvals/${id}. If nobody answers within ${waitMin} minutes, it is denied automatically.`].join("\n"),
        now);
      return json({ id, expires: new Date(now + waitMin * 60_000).toISOString(), emailed: mail.status === 200 }, 201);
    }

    m = path.match(/^\/listener\/approvals\/([A-Z0-9]{6})$/);
    if (method === "GET" && m) {
      const a = this.expire(this.one("SELECT * FROM approvals WHERE id = ?", m[1]), now);
      if (!a) return json({ error: "not found" }, 404);
      return json({ id: a.id, status: a.status, note: a.note || null });
    }

    if (method === "GET" && path === "/approvals") {
      this.sql.exec("UPDATE approvals SET status = 'expired' WHERE status = 'pending' AND expires <= ?", now);
      const rows = this.all("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created ASC");
      return json({ pending: rows.map((a) => ({ id: a.id, tool: a.tool, source: a.source, summary: a.summary,
        created: new Date(a.created).toISOString(), expires: new Date(a.expires).toISOString() })) });
    }

    m = path.match(/^\/approvals\/([A-Za-z0-9]{6})$/);
    if (method === "POST" && m) {
      const id = m[1].toUpperCase();
      const decision = body?.decision === "approve" ? "approved" : body?.decision === "deny" ? "denied" : null;
      if (!decision) return json({ error: "decision must be approve or deny" }, 400);
      const a = this.expire(this.one("SELECT * FROM approvals WHERE id = ?", id), now);
      if (!a) return json({ error: "no approval with that code" }, 404);
      if (a.status !== "pending") return json({ error: `already ${a.status}` }, 409);
      this.sql.exec("UPDATE approvals SET status = ?, note = ? WHERE id = ? AND status = 'pending'",
        decision, String(body?.note ?? "").slice(0, 500) || null, id);
      return json({ ok: true, id, status: decision });
    }

    return json({ error: "not found" }, 404);
  }

  one(query, ...args) {
    return this.sql.exec(query, ...args).toArray()[0] || null;
  }
  all(query, ...args) {
    return this.sql.exec(query, ...args).toArray();
  }
  expire(a, now) {
    if (a && a.status === "pending" && a.expires <= now) {
      this.sql.exec("UPDATE approvals SET status = 'expired' WHERE id = ?", a.id);
      a.status = "expired";
    }
    return a;
  }
  async sendMail(subject, text, now) {
    if (!this.env.EMAIL || !this.env.EMAIL_FROM || !this.env.EMAIL_TO) return { status: 503, body: { error: "email is not configured on the relay" } };
    const day = new Date(now).toISOString().slice(0, 10);
    const count = this.getMeta("notify_day") === day ? Number(this.getMeta("notify_count") || 0) : 0;
    if (count >= 60) return { status: 429, body: { error: "daily email limit reached" } };
    const raw = [
      `From: Claude Relay <${this.env.EMAIL_FROM}>`,
      `To: ${this.env.EMAIL_TO}`,
      `Subject: ${subject.replace(/[\r\n]+/g, " ")}`,
      `Date: ${new Date(now).toUTCString()}`,
      `Message-ID: <${crypto.randomUUID()}@${this.env.EMAIL_FROM.split("@")[1]}>`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: 8bit",
      "",
      text.replace(/\r?\n/g, "\r\n"),
    ].join("\r\n");
    try {
      await this.env.EMAIL.send(new EmailMessage(this.env.EMAIL_FROM, this.env.EMAIL_TO, raw));
    } catch (e) {
      return { status: 502, body: { error: "Cloudflare refused to send the email", detail: String((e && e.message) || e) } };
    }
    this.setMeta("notify_day", day);
    this.setMeta("notify_count", String(count + 1));
    return { status: 200, body: { ok: true, sent_today: count + 1 } };
  }
  getMeta(k) {
    return this.one("SELECT v FROM meta WHERE k = ?", k)?.v ?? null;
  }
  setMeta(k, v) {
    this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
  }
}

function code() {
  const a = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const b = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(b, (x) => a[x % a.length]).join("");
}

function publicTask(row) {
  return {
    id: row.id,
    status: row.status,
    agent: row.agent || "auto",
    created: new Date(row.created).toISOString(),
    updated: new Date(row.updated).toISOString(),
    request: row.text,
    ...(row.result !== undefined ? { result: row.result } : {}),
    ...(row.follow_up_of ? { follow_up_of: row.follow_up_of } : {}),
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function readJson(request) {
  const raw = await request.text();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

// ---------------------------------------------------------------------------
// Status page access: Cloudflare Access sits in front of /status and signs every request it lets through.
// We check that signature ourselves, so the page stays locked even if the Access app is removed or misconfigured.

let accessCerts = { at: 0, keys: [] };

async function verifyAccess(request, env) {
  let team = String(env.ACCESS_TEAM_DOMAIN || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (team && !team.includes(".")) team += ".cloudflareaccess.com"; // "yourteam" -> "yourteam.cloudflareaccess.com"
  const aud = String(env.ACCESS_AUD || "").trim();
  if (!team || !aud) {
    return { ok: false, status: 503, message: "The status page isn't switched on yet. Finish the Cloudflare Access step in the setup checklist." };
  }
  const no = (why) => ({ ok: false, status: 403, message: `Sign in through Cloudflare Access to see this page.\n\nWhy it was refused: ${why}` });
  const jwt = request.headers.get("cf-access-jwt-assertion") || "";
  const parts = jwt.split(".");
  if (parts.length !== 3) return no("no Cloudflare Access sign-in came with the request. Check the Access app covers your relay hostname with path \"status\".");
  let header, payload;
  try {
    header = JSON.parse(b64urlText(parts[0]));
    payload = JSON.parse(b64urlText(parts[1]));
  } catch {
    return no("the sign-in token couldn't be read.");
  }
  if (header.alg !== "RS256") return no("unexpected token type.");
  let jwk = await accessKey(team, header.kid, false);
  if (!jwk) jwk = await accessKey(team, header.kid, true); // keys rotate: refetch once
  if (!jwk) return no(`couldn't get the signing keys from ${team}. Check the team domain in Zero Trust > Settings (the token says it came from ${String(payload.iss || "?").replace(/^https:\/\//, "")}).`);
  try {
    const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const good = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlBytes(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
    if (!good) return no("the sign-in signature didn't check out.");
  } catch {
    return no("the sign-in signature couldn't be checked.");
  }
  const nowSec = Date.now() / 1000;
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (payload.iss !== `https://${team}`) return no(`team domain mismatch: the sign-in came from ${String(payload.iss).replace(/^https:\/\//, "")} but the relay was set up with ${team}.`);
  if (!auds.includes(aud)) return no(`Audience (AUD) tag mismatch: the relay has one starting ${aud.slice(0, 8)}…, this app's starts ${String(auds[0] || "?").slice(0, 8)}…. Re-copy it from the Access app's overview.`);
  if (!(payload.exp > nowSec) || (payload.nbf && payload.nbf > nowSec + 60)) return no("the sign-in has expired. Reload to sign in again.");
  const allowed = String(env.ACCESS_EMAIL || "").trim().toLowerCase();
  if (allowed && String(payload.email || "").toLowerCase() !== allowed) return no(`you signed in as ${payload.email || "an unknown email"}, but the relay only allows ${allowed}.`);
  return { ok: true, email: payload.email || "" };
}

async function accessKey(team, kid, refresh) {
  if (refresh || Date.now() - accessCerts.at > 3_600_000 || !accessCerts.keys.length) {
    try {
      const r = await fetch(`https://${team}/cdn-cgi/access/certs`, { cf: { cacheTtl: 300 } });
      if (r.ok) accessCerts = { at: Date.now(), keys: (await r.json()).keys || [] };
    } catch { /* keep the old keys */ }
  }
  return accessCerts.keys.find((k) => k.kid === kid) || null;
}

function b64urlBytes(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
function b64urlText(s) {
  return new TextDecoder().decode(b64urlBytes(s));
}

// ---------------------------------------------------------------------------
// The status page. All data is put on the page with textContent, never as HTML.

const STATUS_PAGE = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex"><title>Claude Relay · status</title>
<style>
:root{--bg:#f6f5f2;--card:#fff;--ink:#1f1e1c;--mute:#6f6b63;--line:#e6e2da;--ok:#2f7d4f;--warn:#b26a00;--bad:#b3261e;--acc:#3b5bdb;--chip:#efece6}
@media (prefers-color-scheme:dark){:root{--bg:#161514;--card:#201f1d;--ink:#eeeae3;--mute:#a19c93;--line:#34322e;--ok:#5cc38a;--warn:#f0a43a;--bad:#ff7b72;--acc:#8ea6ff;--chip:#2b2a27}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;padding:16px 14px calc(24px + env(safe-area-inset-bottom))}
main{max-width:720px;margin:0 auto}
header{display:flex;align-items:center;gap:10px;margin-bottom:14px}
h1{font-size:19px;margin:0;flex:1}
.dot{width:10px;height:10px;border-radius:50%;background:var(--mute);display:inline-block}
.dot.on{background:var(--ok)}.dot.off{background:var(--bad)}
.sub{color:var(--mute);font-size:13px}
h2{font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:var(--mute);margin:22px 0 8px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin-bottom:10px}
.row{display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}
.chip{background:var(--chip);border-radius:999px;padding:1px 9px;font-size:12px;font-weight:600}
.label{font-weight:600;flex:1;min-width:60%}
.state{font-size:12px;font-weight:700}
.s-running{color:var(--acc)}.s-waiting{color:var(--warn)}.s-done{color:var(--ok)}.s-failed{color:var(--bad)}.s-needs_approval{color:var(--warn)}
.meta{color:var(--mute);font-size:13px;margin-top:4px}
.alert{font-size:13px;font-weight:600;margin-top:6px}.alert.warn{color:var(--warn)}.alert.bad{color:var(--bad)}
ol{list-style:none;margin:10px 0 0;padding:0;border-top:1px solid var(--line)}
li{display:flex;gap:10px;padding:6px 0;border-bottom:1px solid var(--line);font-size:14px}
li time{color:var(--mute);font-variant-numeric:tabular-nums;flex:none;width:64px;white-space:nowrap}
li:last-child{border-bottom:0}
button{font:inherit;font-size:13px;color:var(--acc);background:none;border:0;padding:6px 0 0;cursor:pointer}
.code{font-family:ui-monospace,Menlo,monospace;font-weight:700;letter-spacing:.06em}
.empty{color:var(--mute);font-size:14px;padding:2px 2px 6px}
details summary{cursor:pointer;list-style:none}details summary::-webkit-details-marker{display:none}
</style></head><body><main>
<header><span id="dot" class="dot"></span><h1>Claude Relay</h1><span id="updated" class="sub">loading…</span></header>
<div id="listener" class="sub"></div>
<section id="approvals-wrap" hidden><h2>Waiting on you</h2><div id="approvals"></div></section>
<h2>Running now</h2><div id="running"></div>
<section id="queued-wrap" hidden><h2>In line</h2><div id="queued"></div></section>
<h2>Recent</h2><div id="recent"></div>
</main>
<script>
var open = {};
function el(tag, cls, text){var e=document.createElement(tag);if(cls)e.className=cls;if(text!=null)e.textContent=text;return e;}
function ago(iso){var s=Math.max(0,Math.round((Date.now()-Date.parse(iso))/1000));if(s<60)return s+"s ago";var m=Math.round(s/60);if(m<60)return m+" min ago";var h=Math.floor(m/60);if(h<24)return h+" h "+(m%60)+" min ago";return Math.floor(h/24)+" d ago";}
function inn(iso){var m=Math.max(0,Math.round((Date.parse(iso)-Date.now())/60000));return m<1?"in under a minute":"in "+m+" min";}
function mins(iso){return (Date.now()-Date.parse(iso))/60000;}
function hhmm(iso){return new Date(iso).toLocaleTimeString([], {hour:"numeric",minute:"2-digit"});}
var STATE={running:"Working",waiting:"Waiting on you",done:"Done",failed:"Failed",needs_approval:"Done, some steps not approved"};
function runCard(r, live){
  var c=el("div","card");
  var top=el("div","row");
  top.appendChild(el("span","chip",r.kind==="routine"?"routine":(r.agent||"agent")));
  if(r.kind==="routine"&&r.agent)top.appendChild(el("span","chip",r.agent));
  top.appendChild(el("span","state s-"+r.state,STATE[r.state]||r.state));
  c.appendChild(top);
  c.appendChild(el("div","label",r.label||r.id));
  c.appendChild(el("div","meta","Started "+ago(r.started)+" · last step "+ago(r.last_activity)));
  if(live){
    if(mins(r.last_heard)>3){c.appendChild(el("div","alert bad","Lost contact with the listener "+ago(r.last_heard)+". It may have crashed, restarted or gone to sleep."));}
    else if(r.state==="running"&&mins(r.last_activity)>15){c.appendChild(el("div","alert bad","No new step for "+Math.round(mins(r.last_activity))+" min. It may be stuck (or busy on one long step)."));}
    else if(r.state==="running"&&mins(r.last_activity)>5){c.appendChild(el("div","alert warn","Quiet for "+Math.round(mins(r.last_activity))+" min, still running."));}
  }
  var steps=r.steps||[];var showAll=!!open[r.id];
  var list=el("ol");var start=showAll?0:Math.max(0,steps.length-(live?8:4));
  for(var i=steps.length-1;i>=start;i--){var li=el("li");li.appendChild(el("time",null,hhmm(steps[i].ts)));li.appendChild(el("span",null,steps[i].text));list.appendChild(li);}
  if(steps.length)c.appendChild(list);
  if(steps.length>(live?8:4)){var b=el("button",null,showAll?"Show fewer steps":"Show all "+steps.length+" steps");b.onclick=function(){open[r.id]=!showAll;render(last);};c.appendChild(b);}
  return c;
}
var last=null;
function render(d){
  last=d;
  document.getElementById("dot").className="dot "+(d.listener_online?"on":"off");
  document.getElementById("updated").textContent="updated "+new Date(d.now).toLocaleTimeString([], {hour:"numeric",minute:"2-digit",second:"2-digit"});
  document.getElementById("listener").textContent=d.listener_online?"Listener online":"Listener offline (last seen "+(d.listener_last_seen?ago(d.listener_last_seen):"never")+")";
  var ap=document.getElementById("approvals");ap.replaceChildren();
  document.getElementById("approvals-wrap").hidden=!d.approvals.length;
  d.approvals.forEach(function(a){var c=el("div","card");var r=el("div","row");r.appendChild(el("span","code",a.id));r.appendChild(el("span","label",a.tool));c.appendChild(r);
    c.appendChild(el("div","meta",(a.source||"Claude Code")+" · auto-denied "+inn(a.expires)));
    c.appendChild(el("div","meta","Approve or deny through your client using code "+a.id+"."));ap.appendChild(c);});
  var live=d.runs.filter(function(r){return r.state==="running"||r.state==="waiting";});
  var done=d.runs.filter(function(r){return !(r.state==="running"||r.state==="waiting");}).slice(0,12);
  var ru=document.getElementById("running");ru.replaceChildren();
  if(!live.length)ru.appendChild(el("div","empty","Nothing running. The listener is idle."));
  live.forEach(function(r){ru.appendChild(runCard(r,true));});
  var q=document.getElementById("queued");q.replaceChildren();document.getElementById("queued-wrap").hidden=!d.queued.length;
  d.queued.forEach(function(t){var c=el("div","card");var r=el("div","row");r.appendChild(el("span","chip",t.agent));r.appendChild(el("span","label",t.text));c.appendChild(r);c.appendChild(el("div","meta","Sent "+ago(t.created)));q.appendChild(c);});
  var re=document.getElementById("recent");re.replaceChildren();
  if(!done.length)re.appendChild(el("div","empty","No finished runs in the last 7 days."));
  done.forEach(function(r){re.appendChild(runCard(r,false));});
}
var fails=0;
function load(){fetch("/status/data",{cache:"no-store",credentials:"same-origin",redirect:"manual"}).then(function(r){if(!r.ok)throw new Error(r.status);return r.json();}).then(function(d){fails=0;render(d);})
  .catch(function(){fails++;document.getElementById("updated").textContent="can't reach the relay, retrying…";if(fails>=3)location.reload();});} // a reload sends you back through sign-in if it expired
load();setInterval(load,5000);
document.addEventListener("visibilitychange",function(){if(!document.hidden)load();});
</script></body></html>`;
