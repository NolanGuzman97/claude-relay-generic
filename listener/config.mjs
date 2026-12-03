// Settings shared by the listener and helpers.
// Order of precedence: environment variable, then the JSON config file, then the default.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const CONFIG_PATH = process.env.CLAUDE_RELAY_CONFIG || join(homedir(), ".claude-relay", "config.json");

const ENV = {
  relay_url: "PUBLIC_BASE_URL",
  listener_token: "LISTENER_TOKEN",
  claude_bin: "CLAUDE_BIN",
  work_dir: "WORK_DIR",
  poll_seconds: "POLL_SECONDS",
  max_task_minutes: "MAX_TASK_MINUTES",
  default_agent: "DEFAULT_AGENT",
  allowed_agents: "ALLOWED_AGENTS",
  allowed_tools: "ALLOWED_TOOLS",
  permission_mode: "PERMISSION_MODE",
};

export function readConfig() {
  const c = existsSync(CONFIG_PATH) ? JSON.parse(readFileSync(CONFIG_PATH, "utf8")) : {};
  for (const [key, name] of Object.entries(ENV)) {
    const v = process.env[name];
    if (v === undefined || v === "") continue;
    if (key === "allowed_agents") c[key] = v.split(",").map((s) => s.trim()).filter(Boolean);
    else if (key === "poll_seconds" || key === "max_task_minutes") c[key] = Number(v);
    else c[key] = v;
  }
  return c;
}
