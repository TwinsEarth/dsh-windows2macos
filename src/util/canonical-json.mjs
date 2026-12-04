/**
 * Deterministic JSON used by the joint relay frame hash and the project-sync ordering.
 *
 * The implementation is deliberately small and local: key order is lexicographic, `undefined`
 * object members are omitted, and non-finite numbers become `null`. That is enough for a
 * deterministic digest between processes that both build the same plain object; it is not a
 * general-purpose RFC 8785 implementation.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  const type = typeof value;
  if (type === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((entry) => canonicalJson(entry)).join(',') + ']';
  if (type === 'object') {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(String(value));
}
