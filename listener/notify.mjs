// Sends a notice: desktop notification (macOS) plus email via the relay, if email is configured.
// Usage: node notify.mjs <subject> [bodyfile]
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { readConfig } from "./config.mjs";

const [subject, bodyFile] = process.argv.slice(2);
if (!subject) {
  console.error("usage: node notify.mjs <subject> [bodyfile]");
  process.exit(2);
}
const body = bodyFile ? readFileSync(bodyFile, "utf8") : "";
try {
  execFileSync("osascript", ["-e", `display notification ${JSON.stringify(body.slice(0, 180))} with title "Claude Relay" subtitle ${JSON.stringify(subject.slice(0, 100))}`]);
} catch { /* not macOS, or notifications unavailable */ }
try {
  const cfg = readConfig();
  const res = await fetch(cfg.relay_url.replace(/\/$/, "") + "/listener/notify", {
    method: "POST",
    headers: { authorization: `Bearer ${cfg.listener_token}`, "content-type": "application/json" },
    body: JSON.stringify({ subject, body }),
    signal: AbortSignal.timeout(20000),
  });
  console.log(`email: HTTP ${res.status} ${await res.text()}`);
} catch (e) {
  console.log(`email failed: ${e.message}`);
}
