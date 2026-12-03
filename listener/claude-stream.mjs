#!/usr/bin/env node
// Runs one Claude Code job and reports what it's doing to the relay's status page, step by step.
// Used by the listener (and usable from your own scheduled jobs). Progress reporting never affects the job:
// if the relay can't be reached, the job carries on and the steps are just not shown.
//
// node claude-stream.mjs --run-id ID --kind task|routine --agent NAME --label TEXT --out result.json
//                        [--timeout-min N] -- <claude binary> <claude args...>
//
// Writes Claude Code's final result object (same shape as --output-format json) to --out.

import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { basename } from "node:path";
import { readConfig } from "./config.mjs";

const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
if (sep < 1 || sep === argv.length - 1) {
  console.error("usage: claude-stream.mjs --run-id ID --kind KIND --agent NAME --label TEXT --out FILE [--timeout-min N] -- claude ...");
  process.exit(2);
}
const opt = {};
for (let i = 0; i < sep; i += 2) opt[argv[i].replace(/^--/, "")] = argv[i + 1];
const [claudeBin, ...claudeArgs] = argv.slice(sep + 1);
const RUN_ID = String(opt["run-id"] || `r_${Date.now()}`).replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 80);
const TIMEOUT_MS = (Number(opt["timeout-min"]) || 30) * 60_000;

let cfg = null;
try {
  const c = readConfig();
  if (c.relay_url && c.listener_token) cfg = c;
} catch {
  /* no relay config: run without progress */
}

// ---------- progress reporting ----------
const queue = [];
let state = "running";
let stateSent = false; // state goes out on the first post and the last; heartbeats leave it alone
let lastPost = 0;
let posting = false;

function step(text) {
  queue.push({ ts: Date.now(), text: redact(text).slice(0, 300) });
  if (queue.length > 300) queue.splice(0, queue.length - 300);
}

async function flush(force = false) {
  if (!cfg || posting) return;
  if (!force && !queue.length && Date.now() - lastPost < 60_000) return; // heartbeat once a minute
  posting = true;
  const steps = queue.splice(0, queue.length);
  try {
    const res = await fetch(cfg.relay_url.replace(/\/$/, "") + "/listener/progress", {
      method: "POST",
      headers: { authorization: `Bearer ${cfg.listener_token}`, "content-type": "application/json" },
      body: JSON.stringify({ run_id: RUN_ID, kind: opt.kind || "task", agent: opt.agent || "", label: opt.label || "",
        ...(stateSent ? {} : { state }), steps }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok && res.status >= 500) queue.unshift(...steps); // try again next time
    else stateSent = true;
    lastPost = Date.now();
  } catch {
    queue.unshift(...steps);
  } finally {
    posting = false;
  }
}
const ticker = setInterval(() => flush(), 3_000);

// ---------- run Claude Code ----------
const args = [...claudeArgs.filter((a, i, all) => !(a === "--output-format" || all[i - 1] === "--output-format")),
  "--output-format", "stream-json", "--verbose"];
step(`Started${opt.agent ? ` with ${opt.agent}` : ""}`);
await flush(true);

const child = spawn(claudeBin, args, {
  env: { ...process.env, CLAUDE_RUN_ID: RUN_ID },
  stdio: ["ignore", "pipe", "pipe"],
});
let stderr = "";
let buf = "";
let final = null;
const helpers = new Map(); // tool_use id of an Agent call -> helper name

child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-20_000); });
child.stdout.on("data", (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) handle(line);
  }
});

function handle(line) {
  let ev;
  try { ev = JSON.parse(line); } catch { return; }
  if (ev.type === "result") { final = ev; return; }
  if (ev.type !== "assistant" || !ev.message || !Array.isArray(ev.message.content)) return;
  const who = ev.parent_tool_use_id ? helpers.get(ev.parent_tool_use_id) : null;
  const prefix = who ? `[${who}] ` : "";
  for (const block of ev.message.content) {
    if (block.type === "tool_use") {
      if ((block.name === "Agent" || block.name === "Task") && block.input?.subagent_type) helpers.set(block.id, block.input.subagent_type);
      step(prefix + describe(block.name, block.input || {}));
    } else if (block.type === "text" && block.text?.trim() && !who) {
      step(`Note: ${block.text.trim().replace(/\s+/g, " ").slice(0, 160)}`);
    }
  }
}

let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  step(`Stopped: hit the ${TIMEOUT_MS / 60_000}-minute limit`);
  child.kill("SIGINT");
  setTimeout(() => child.kill("SIGTERM"), 15_000);
}, TIMEOUT_MS);
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(sig, () => { step("Stopped from the computer"); child.kill(sig === "SIGHUP" ? "SIGTERM" : sig); });
}

const code = await new Promise((resolve) => {
  child.on("error", (e) => { stderr += `\n${e.message}`; resolve(-1); });
  child.on("close", (c) => resolve(c ?? -1));
});
clearTimeout(timer);
if (buf.trim()) handle(buf.trim());

if (!final) final = { type: "result", is_error: true, result: `Claude exited with code ${code} without a result.\n${stderr.slice(-2000)}` };
if (timedOut) final.is_error = true;
const denials = final.permission_denials || [];
state = final.is_error || code !== 0 ? "failed" : denials.length ? "needs_approval" : "done";
stateSent = false;
step(state === "done" ? "Finished" : state === "needs_approval" ? "Finished, but some actions were not approved" : "Failed");
writeFileSync(opt.out || "/dev/stdout", JSON.stringify(final));

clearInterval(ticker);
for (let i = 0; i < 4 && !stateSent; i++) {
  while (posting) await new Promise((r) => setTimeout(r, 200)); // let an in-flight post finish first
  await flush(true);
}
process.exit(code === 0 || code === null ? 0 : code);

// ---------- helpers ----------
function describe(name, input) {
  const s = (v, n = 110) => clip(String(v ?? ""), n);
  switch (name) {
    case "Bash": return `Running a command: ${s(input.description || input.command)}`;
    case "Read": return `Reading ${file(input.file_path)}`;
    case "Write": return `Writing ${file(input.file_path)}`;
    case "Edit": case "MultiEdit": case "NotebookEdit": return `Editing ${file(input.file_path || input.notebook_path)}`;
    case "Glob": return `Looking for files: ${s(input.pattern, 80)}`;
    case "Grep": return `Searching files for "${s(input.pattern, 60)}"`;
    case "WebSearch": return `Searching the web: ${s(input.query)}`;
    case "WebFetch": return `Reading a web page on ${host(input.url)}`;
    case "Agent": case "Task": return `Handing off to ${input.subagent_type || "a helper"}: ${s(input.description, 90)}`;
    case "TodoWrite": return "Updating its to-do list";
    case "Skill": return `Using the ${s(input.skill || input.name, 40)} skill`;
  }
  if (name.startsWith("mcp__")) {
    const [, server, ...rest] = name.split("__");
    return `Using ${server}: ${rest.join(" ").replace(/_/g, " ")}`;
  }
  return `Using ${name}`;
}
function file(p) { return p ? basename(String(p)) : "a file"; }
function host(u) { try { return new URL(u).host; } catch { return "the web"; } }
function clip(t, n) { t = t.replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; }
// Hide anything that looks like a key, token or long account number before it leaves the computer.
function redact(t) {
  return String(t)
    .replace(/(token|key|secret|password|bearer|authorization)(["'\s:=]+)\S+/gi, "$1$2•••")
    .replace(/\b[A-Za-z0-9_\-+/=]{32,}\b/g, "•••")
    .replace(/\b\d{6,}\b/g, (m) => "••••" + m.slice(-4));
}
