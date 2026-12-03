// Adds the remote-approval hook to ~/.claude/settings.json without replacing your other settings.
// Safe to run more than once. Usage (from the repo folder): node examples/add-approval-hook.mjs
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const file = join(homedir(), ".claude", "settings.json");
const add = JSON.parse(readFileSync(new URL("./claude-settings.approvals.json", import.meta.url), "utf8"));
let settings = {};
if (existsSync(file)) {
  try {
    settings = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    console.error(`${file} is not valid JSON. Fix it first; nothing was changed.`);
    process.exit(1);
  }
}
settings.hooks ??= {};
settings.hooks.PermissionRequest ??= [];
if (JSON.stringify(settings.hooks.PermissionRequest).includes("approval-hook.mjs")) {
  console.log("The approval hook is already set up. Nothing changed.");
  process.exit(0);
}
settings.hooks.PermissionRequest.push(...add.hooks.PermissionRequest);
mkdirSync(dirname(file), { recursive: true });
if (existsSync(file)) {
  copyFileSync(file, `${file}.backup`);
  console.log(`Backup saved: ${file}.backup`);
}
writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
console.log(`Approval hook added to ${file}`);
