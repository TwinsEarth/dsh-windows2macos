/**
 * 进程内幂等去重表（§3.5.1，D8 已决）。
 *
 * - 去重键：`machine_id + '\n' + op_id`；只承担窗口内短路重复副作用的优化。
 * - 窗口：24 h 或 1 万条，先到者为准；FIFO 淘汰（按 insertedAtMs 升序），不用 LRU。
 * - 进程内 Map，**不落盘、不持久化**；重启清空。窗口外 / 重启后不命中，请求按新操作
 *   执行，重复性由域持久化自然键兜底。本表不返回任何"曾经来过"的判定码。
 */

export function createIdempotencyStore(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const ttlMs = options.ttlMs ?? 86_400_000;
  const maxEntries = options.maxEntries ?? 10_000;

  /** @type {Map<string, import('./http-util.mjs').DedupEntry>} */
  const entries = new Map();

  const keyOf = (machineId, opId) => `${machineId}\n${opId}`;

  function lookup(machineId, opId) {
    const key = keyOf(machineId, opId);
    const entry = entries.get(key);
    if (entry === undefined) return { hit: false };
    if (entry.expireAtMs <= now()) {
      entries.delete(key);
      return { hit: false };
    }
    return { hit: true, entry };
  }

  function record(machineId, opId, status, body) {
    const insertedAtMs = now();
    const entry = {
      opId,
      machineId,
      firstStatus: status,
      firstBody: body,
      insertedAtMs,
      expireAtMs: insertedAtMs + ttlMs,
    };
    entries.set(keyOf(machineId, opId), entry);
    evictIfNeeded();
    return entry;
  }

  function evictIfNeeded() {
    while (entries.size > maxEntries) {
      const oldestKey = [...entries.keys()].sort((a, b) => {
        const ea = entries.get(a);
        const eb = entries.get(b);
        return ea.insertedAtMs - eb.insertedAtMs;
      })[0];
      entries.delete(oldestKey);
    }
  }

  /** 每小时定时清扫过期条目（由 app.mjs 挂定时器）。 */
  function sweepExpired() {
    const cutoff = now();
    for (const [key, entry] of entries) {
      if (entry.expireAtMs <= cutoff) entries.delete(key);
    }
  }

  function snapshot() {
    return { entries: entries.size };
  }

  return { lookup, record, sweepExpired, snapshot };
}
