#!/usr/bin/env node
// PermissionRequest hook: lets you approve Claude Code actions remotely through the relay.
// Only active in unattended runs (the listener, or your own scheduled jobs, set CLAUDE_APPROVALS=1).
// In your own terminal sessions it stays out of the way and Claude Code asks you as usual.
import { readFileSync } from "node:fs";
import { readConfig } from "./config.mjs";

if (process.env.CLAUDE_APPROVALS !== "1") process.exit(0); // no decision: normal behaviour

const input = JSON.parse(readFileSync(0, "utf8") || "{}");
const waitMin = Math.min(Math.max(Number(process.env.CLAUDE_APPROVAL_WAIT_MIN) || 20, 1), 120);
const source = (process.env.CLAUDE_APPROVAL_SOURCE || "Claude Code").slice(0, 200);

// Show the wait on the status page (best effort; never blocks the decision).
const runId = process.env.CLAUDE_RUN_ID;
async function progress(state, text) {
  if (!runId || !cfg) return;
  try {
    await fetch(`${cfg.relay_url.replace(/\/$/, "")}/listener/progress`, {
      method: "POST", headers: { authorization: `Bearer ${cfg.listener_token}`, "content-type": "application/json" },
      body: JSON.stringify({ run_id: runId, state, steps: [{ ts: Date.now(), text }] }), signal: AbortSignal.timeout(8000),
    });
  } catch { /* ignore */ }
}

const decide = async (behavior, message) => {
  await progress("running", behavior === "allow" ? `Approval ${id || ""} granted, continuing` : `Not approved${id ? ` (${id})` : ""}, carrying on without it`);
  const decision = behavior === "allow" ? { behavior } : { behavior, message, interrupt: false };
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } }));
  process.exit(0);
};

let cfg;
let id;
try {
  cfg = readConfig();
  if (!cfg.relay_url || !cfg.listener_token) throw new Error("incomplete config");
} catch {
  await decide("deny", "Remote approvals aren't set up on this computer (no relay config), so this action was denied.");
}
const base = cfg.relay_url.replace(/\/$/, "");
const headers = { authorization: `Bearer ${cfg.listener_token}`, "content-type": "application/json" };

const tool = input.tool_name || "unknown tool";
const ti = input.tool_input || {};
const what = ti.command ? `Command: ${ti.command}` : ti.file_path ? `File: ${ti.file_path}` : "";
const detail = JSON.stringify(ti, null, 2).slice(0, 2500);
const summary = [what, ti.description ? `Why: ${ti.description}` : "", `Folder: ${input.cwd || "?"}`, "", "Details:", detail]
  .filter((x) => x !== "").join("\n");

try {
  const res = await fetch(`${base}/listener/approvals`, {
    method: "POST", headers, body: JSON.stringify({ tool, summary, source, wait_minutes: waitMin }),
    signal: AbortSignal.timeout(20000),
  });
  const out = await res.json();
  if (!res.ok) await decide("deny", `Couldn't ask for approval (${out.error || res.status}), so this action was denied.`);
  id = out.id;
  await progress("waiting", `Waiting for your approval ${id}: ${tool}`);
} catch (e) {
  await decide("deny", `Couldn't reach the relay to ask for approval (${e.message}), so this action was denied.`);
}

const deadline = Date.now() + (waitMin + 1) * 60_000;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 5000));
  try {
    const res = await fetch(`${base}/listener/approvals/${id}`, { headers, signal: AbortSignal.timeout(15000) });
    const a = await res.json();
    if (a.status === "approved") await decide("allow");
    if (a.status === "denied") await decide("deny", `The owner denied this remotely${a.note ? `: ${a.note.replace(/[.!]?$/, ".")}` : "."} Don't retry it; explain what you couldn't do.`);
    if (a.status === "expired") break;
  } catch {
    // transient network error: keep waiting
  }
}
await decide("deny", `Nobody answered approval ${id} within ${waitMin} minutes, so it was denied. Don't retry it; explain what is waiting on the owner.`);
