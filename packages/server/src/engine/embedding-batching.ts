import { readFileSync } from "node:fs";
import { cpus } from "node:os";

/**
 * How many threads the local inference backend may use.
 *
 * The answer used to be a literal `1`, and the alternative — trusting
 * `os.cpus()` — is worse: a container with a two-core quota on a four-core host
 * reports four cores, and a backend that believes it oversubscribes the quota,
 * so every thread waits on the scheduler and wall time grows.
 */

/** A positive integer from the environment, or the fallback. */
export function positiveInteger(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/** The CPU budget this process may use, from the cgroup it runs in. */
export function cpuQuota(root = "/sys/fs/cgroup"): number | undefined {
  const read = (path: string): string | undefined => {
    try {
      return readFileSync(path, "utf8").trim();
    } catch {
      return undefined;
    }
  };
  const v2 = read(`${root}/cpu.max`);
  if (v2) {
    const [quota, period] = v2.split(/\s+/);
    if (quota && quota !== "max") {
      const value = Number(quota) / Number(period || 100_000);
      if (Number.isFinite(value) && value > 0) return value;
    }
  }
  const v1Quota = read(`${root}/cpu/cpu.cfs_quota_us`);
  const v1Period = read(`${root}/cpu/cpu.cfs_period_us`);
  if (v1Quota && v1Quota !== "-1" && v1Period) {
    const value = Number(v1Quota) / Number(v1Period);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

/**
 * Threads for the inference backend: the quota is the default, `EMBEDDING_THREADS`
 * is an operator's measurement, and neither may exceed the machine's cores.
 */
export function workerThreads(override?: string, root = "/sys/fs/cgroup"): number {
  const cores = Math.max(1, cpus().length);
  const quota = Math.max(1, Math.ceil(cpuQuota(root) ?? cores));
  return Math.max(1, Math.min(positiveInteger(override, quota), cores));
}
