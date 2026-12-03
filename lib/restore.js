/**
 * Package-facing entry for the redesigned one-click restore-point subplugin:
 * `@twinsearth/w2m-dsh-plugin/restore`.
 *
 * The product surface is restore points only. The old repository/encryption/rotation/GC engine remains
 * in `dsh-backup` (disabled by default) and is not reachable from this entry. The implementation is
 * vendored under `src/restore/` so the published W2M package stays self-contained.
 */
export * from '../src/restore/lib/index.js';
export { default } from '../src/restore/lib/index.js';
