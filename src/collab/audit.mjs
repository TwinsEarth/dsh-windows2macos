/**
 * 协作审计（§3.7）：在 W2 `redline-audit-file.mjs` 的哈希链文件后端之上做适配层。
 *
 * - 追加 / 校验 / 90 天裁剪全部委托给既有文件后端；本模块不另起一套链格式。
 * - 调用方传入的 collab 事件形状映射到文件后端白名单字段；白名单外字段在底层被
 *   拒绝（FIELD_UNKNOWN），不在此剥离。
 * - `approvals-consumed.jsonl` 不经过本模块裁剪（永久保留，§3.5.1 例外）。
 */

import {
  appendAuditRecord,
  verifyAuditChain,
  purgeExpiredAudit,
  createFileAudit,
} from '../util/redline-audit-file.mjs';

export function createCollabAudit(options = {}) {
  const file = options.file;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const retentionDays = options.retentionDays ?? 90;

  if (typeof file !== 'string' || file === '') {
    throw new Error('audit: file path is required');
  }

  /**
   * @param {{event:string, actor?:{kind:string,id:string}, target?:unknown,
   *   result?:string, controlBytes?:number, controlSha256?:string, planSha256?:string,
   *   approvalSha256?:string, taskId?:string, machineId?:string}} entry
   */
  function append(entry) {
    const actor = entry.actor ?? {};
    const outcome = entry.result === 'ok' ? 'accepted' : (entry.result ?? null);

    // 白名单无 approval_sha256 槽位：审批摘要优先占用 plan_sha256（无计划摘要时），
    // 否则记入 control_sha256（同为 hex64 摘要槽）。不新增白名单外字段。
    let planSha256 = entry.planSha256 ?? null;
    let controlSha256 = entry.controlSha256 ?? null;
    if (planSha256 === null && entry.approvalSha256 !== undefined) {
      planSha256 = entry.approvalSha256;
    } else if (controlSha256 === null && entry.approvalSha256 !== undefined) {
      controlSha256 = entry.approvalSha256;
    }

    const event = {
      event: entry.event,
      actor_kind: actor.kind ?? null,
      actor_id: actor.id ?? null,
      actor_status: 'bound',
      plan_sha256: planSha256,
      task_id: entry.taskId ?? null,
      machine_id: entry.machineId ?? null,
      outcome,
      control_bytes: entry.controlBytes ?? null,
      control_sha256: controlSha256,
    };

    return appendAuditRecord(file, event, { now });
  }

  function verify() {
    return verifyAuditChain(file);
  }

  function prune() {
    const result = purgeExpiredAudit(file, { retentionDays, now });
    return { removed: result.purged ?? 0, retained: result.retained ?? 0, ok: result.ok !== false };
  }

  function records() {
    return createFileAudit(file).records();
  }

  return { append, verify, prune, records, file };
}
