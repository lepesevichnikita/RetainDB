import { execFileSync, spawn } from "node:child_process";

/**
 * Indexing the repository a session works in is a default, not a flag. The
 * indexer keeps a manifest, so a warm repository costs one git call and sends
 * nothing; the first run is detached so a big tree cannot delay the agent, and
 * a missing indexer is not an error — the hook's own capture still runs.
 */
export function autoIndexRepository(cwd, env = process.env) {
  if (env.RETAINDB_AUTO_INDEX === "false" || !cwd) return;
  const root = gitRoot(cwd);
  if (!root) return;
  const child = spawn(env.RETAINDB_INDEX_COMMAND || "retaindb-index", ["--root", root], {
    detached: true,
    stdio: "ignore",
    env,
  });
  child.on("error", () => {});
  child.unref();
}

function gitRoot(cwd) {
  try {
    return execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    }).trim() || null;
  } catch {
    return null;
  }
}
