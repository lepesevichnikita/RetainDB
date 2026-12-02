import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

/**
 * Where the hooks send captured events.
 *
 * The environment wins, then the same config file the CLI and the MCP server read, so a
 * machine configured once does not need the base URL and key repeated in every hook process.
 */
function readConfig() {
  const path = process.env.RETAINDB_CONFIG || join(homedir(), ".retaindb-mcp", "config.json");
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

const config = readConfig();

export function resolveHookBaseUrl(fallback = "http://localhost:3111") {
  return (process.env.RETAINDB_BASE_URL || config.api || fallback).replace(/\/+$/, "");
}

export const BASE_URL = resolveHookBaseUrl();
export const API_KEY = process.env.RETAINDB_API_KEY || config.token || "";
const machine = process.env.RETAINDB_MACHINE ?? config.machine;
export const HOOK_MACHINE = typeof machine === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(machine.trim())
  ? machine.trim() : undefined;
function resolveHookEmbeddingMode(mode) {
  if (mode === "local" || mode === "workstation") return "workstation";
  if (mode === "server") return "server";
  process.stderr.write("RetainDB: invalid hook embedding mode; expected local, workstation, or server. Hook requests skipped.\n");
  return "invalid";
}
export const HOOK_EMBEDDING_MODE = resolveHookEmbeddingMode(process.env.RETAINDB_HOOK_EMBEDDING_MODE ?? config.hook_embedding_mode ?? "server");
export const HOOK_EMBEDDING_MODEL = process.env.RETAINDB_HOOK_EMBEDDING_MODEL || config.hook_embedding_model || "Xenova/multilingual-e5-large";
/**
 * The repository a capture belongs to, or null outside one.
 *
 * A project is a repository, not a directory: two sessions that run from the same home
 * directory while editing different repositories must never land in one graph. Asking git
 * for the work tree answers that; the directory's own name cannot, because the directory
 * says where the shell stood, not what the work was.
 */
function repositoryName(cwd) {
  if (!cwd) return null;
  try {
    const root = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 500,
    }).trim();
    return root ? basename(root) : null;
  } catch {
    return null;
  }
}

/**
 * Which project a capture is filed under. An explicit scope wins: the environment, then a
 * project the client put in the payload. Otherwise the session's repository names it, and
 * only a session outside any repository falls back to the machine-wide configured project.
 */
export function resolveHookProject(data = {}) {
  return process.env.RETAINDB_PROJECT
    || data.project
    || repositoryName(data.cwd || process.cwd())
    || config.project
    || "default";
}
