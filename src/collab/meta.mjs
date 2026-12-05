/**
 * 服务契约常量（§3.8）。
 *
 * 纯常量导出，无内部依赖。`features` 只暴露服务级域能力位；项目级策略旋钮
 * （fixed_executor / escalated_retention_hours / max_wait_hours 等）不得写入这里。
 */

export const API_VERSION = '1';
export const MIN_CLIENT_VERSION = '3.9.3';
export const SERVER_VERSION = '3.10.0';

/** 固定枚举子集；未知项在 `/v1/meta` 响应里被忽略。 */
export const FEATURES = Object.freeze([
  'locks',
  'room',
  'refs',
  'reviews',
  'merge_queue',
  'approvals',
  'reconcile',
  'retro_rules',
  'evidence',
  'skills_registry',
]);

/** 不允许出现在 features / /status 回显里的策略旋钮位。 */
export const HIDDEN_POLICY_KEYS = Object.freeze([
  'fixed_executor',
  'merge_executor',
  'escalated_retention_hours',
  'max_wait_hours',
  'fixed_executor',
]);

export function buildMeta() {
  return {
    api_version: API_VERSION,
    min_client_version: MIN_CLIENT_VERSION,
    features: [...FEATURES],
  };
}
