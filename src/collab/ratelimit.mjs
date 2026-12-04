/**
 * 按机 / 按 IP 限流（§3.5）。
 *
 * - 固定窗口（60 s 桶，按分钟边界归桶）；写 120/min、读 600/min。
 * - 计数键：已认证请求用认证解析出的 machine_id（身份来自登记公钥指纹，不接受 body
 *   自报）；未认证请求按对端 IP 入匿名桶。
 * - 内存上限 maxEntries；超限淘汰最旧窗口对应的整条桶。不持久化，重启清零。
 */

export function createRateLimiter(options = {}) {
  const writePerMinute = options.writePerMinute ?? 120;
  const readPerMinute = options.readPerMinute ?? 600;
  const maxEntries = options.maxEntries ?? 4096;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const windowMs = 60_000;

  /** @type {Map<string, {write: number, read: number, windowStart: number}>} */
  const buckets = new Map();

  const bucketKey = (principal) => {
    if (principal && typeof principal.machineId === 'string' && principal.machineId !== '') {
      return `m:${principal.machineId}`;
    }
    return `ip:${principal?.ip ?? 'anonymous'}`;
  };

  function check(principal, kind) {
    const key = bucketKey(principal);
    const nowMs = now();
    const windowStart = Math.floor(nowMs / windowMs) * windowMs;

    let bucket = buckets.get(key);
    if (bucket === undefined || bucket.windowStart !== windowStart) {
      bucket = { write: 0, read: 0, windowStart };
      buckets.set(key, bucket);
    }

    const limit = kind === 'write' ? writePerMinute : readPerMinute;
    bucket[kind] += 1;

    if (bucket[kind] > limit) {
      const elapsedSec = Math.floor((nowMs - windowStart) / 1000);
      const retryAfterSec = Math.max(1, 60 - elapsedSec);
      return { allowed: false, retryAfterSec };
    }

    evictIfNeeded();
    return { allowed: true, retryAfterSec: 0 };
  }

  function evictIfNeeded() {
    if (buckets.size <= maxEntries) return;
    // 淘汰最旧窗口对应的整条桶：按 windowStart 升序，先删最早的。
    const ordered = [...buckets.entries()].sort((a, b) => a[1].windowStart - b[1].windowStart);
    const excess = buckets.size - maxEntries;
    for (let i = 0; i < excess; i += 1) {
      buckets.delete(ordered[i][0]);
    }
  }

  function snapshot() {
    return { entries: buckets.size };
  }

  return { check, snapshot };
}
