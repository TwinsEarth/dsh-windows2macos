/**
 * ShowMe fleet dispatcher.
 *
 * ShowMe is a result-driven post-processing skill, not a `w2m_*` tool-surface peer. It sits above
 * the fleet result: it never dispatches work, never scores, and never rewrites the `w2m_reduce`
 * verdict. Its only job is to decide *how the result is read*.
 *
 * Trigger semantics:
 *   - `result_driven`  — automatic after a fleet result is produced; no user command needed.
 *   - `user_command`   — a user explicitly invoked `/show-me`; the intent is broadcast to the fleet.
 *   - `fleet_intent`   — a peer's broadcast arrived; render locally from the local reduce snapshot.
 *   - `model_autonomous` — refused: `disable-model-invocation: true` still holds.
 *
 * The broadcast carries intent, never rendered content. Each machine selects its own view from its
 * own snapshot; if the selections disagree the origin keeps all of them and marks
 * `visualization_divergent`, instead of forcing one machine's view onto the others.
 */
import { publicSelection, selectShowMe } from '../show-me.mjs';

export const SHOW_ME_TRIGGERS = Object.freeze([
  'result_driven',
  'user_command',
  'fleet_intent',
  'model_autonomous',
]);

/** The control-plane event name a `user_command` emits. */
export const SHOW_ME_INTENT_EVENT = 'SKILL_INTENT';

/** Errors are codes, not prose: callers map them to tool errors without leaking credentials. */
export class ShowMeDispatchError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'ShowMeDispatchError';
    this.code = code;
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Resolve what a trigger is allowed to do. This is pure: it does not publish anything and does not
 * render anything, so a caller can inspect the intent before handing it to a transport.
 *
 * @param {{trigger?:string, originMachine?:string, fleetId?:string}} [input]
 */
export function resolveShowMeTrigger(input = {}) {
  const trigger = text(input.trigger) || 'result_driven';
  const originMachine = text(input.originMachine) || null;
  const fleetId = text(input.fleetId) || null;

  if (!SHOW_ME_TRIGGERS.includes(trigger)) {
    return { ok: false, code: 'SHOW_ME_TRIGGER_INVALID', trigger };
  }
  if (trigger === 'model_autonomous') {
    return { ok: false, code: 'USER_INVOCATION_REQUIRED', trigger };
  }
  if (trigger === 'user_command') {
    return {
      ok: true,
      trigger,
      action: 'render_and_propagate',
      broadcast: true,
      intent: {
        type: SHOW_ME_INTENT_EVENT,
        skill: 'show-me',
        origin: originMachine,
        fleet_id: fleetId,
        trigger: 'fleet_intent',
      },
      rationale: '用户显式触发：本机渲染，并把意图广播为 fleet_intent（不广播视图内容）',
    };
  }
  if (trigger === 'fleet_intent') {
    return {
      ok: true,
      trigger,
      action: 'render_local',
      broadcast: false,
      intent: null,
      rationale: '接收编队意图：各机以本地 w2m_reduce 快照独立选择视图',
    };
  }
  return {
    ok: true,
    trigger: 'result_driven',
    action: 'render_local',
    broadcast: false,
    intent: null,
    rationale: '结果驱动后处理：w2m_* 返回后自动选择视图，无需用户命令',
  };
}

/**
 * Attach a selection to a result *without* changing the result's own fields.
 *
 * The returned `enriched` is a shallow copy with an added `visualization` envelope; the original
 * object is untouched. `w2m_reduce`'s verdict, proposals and scores are never rewritten.
 *
 * @param {object} result
 * @param {{trigger?:string, originMachine?:string, fleetId?:string, enabled?:boolean, selection?:object, selectionOptions?:object}} [options]
 */
export function attachVisualization(result, options = {}) {
  if (options.enabled === false) {
    return {
      ok: true,
      skipped: true,
      reason: 'show-me-disabled',
      selection: null,
      public: null,
      enriched: result,
    };
  }
  const resolved = resolveShowMeTrigger(options);
  if (!resolved.ok) {
    return {
      ok: false,
      code: resolved.code,
      trigger: resolved.trigger,
      selection: null,
      public: null,
      enriched: result,
    };
  }
  const selection = isObject(options.selection)
    ? options.selection
    : selectShowMe(result, options.selectionOptions ?? {});
  const projected = publicSelection(selection);
  const enriched = isObject(result)
    ? {
        ...result,
        visualization: {
          trigger: resolved.trigger,
          selection: projected,
          intent: resolved.intent,
          broadcast: resolved.broadcast,
        },
      }
    : result;
  return {
    ok: true,
    skipped: false,
    trigger: resolved.trigger,
    action: resolved.action,
    broadcast: resolved.broadcast,
    intent: resolved.intent,
    selection,
    public: projected,
    enriched,
  };
}

/**
 * Merge selections reported by several machines.
 *
 * Disagreement is a first-class result, not an error and not something to average away. The origin
 * keeps every selection so the user can choose which machine's reading to trust.
 *
 * @param {Array<{machine_id?:string, selection?:object}>} entries
 */
export function mergeFleetSelections(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { ok: false, code: 'SHOW_ME_SELECTION_REQUIRED', visualization_divergent: false, selections: [] };
  }
  const selections = entries.map((entry, index) => {
    const item = isObject(entry) ? entry : {};
    const selection = isObject(item.selection) ? item.selection : {};
    return {
      machine_id: text(item.machine_id) || text(item.machine) || `machine-${index + 1}`,
      type: text(selection.type) || 'text_summary',
      label: text(selection.label) || text(selection.type) || 'text_summary',
      reason: text(selection.reason),
      verdict: text(selection.verdict) || null,
    };
  });
  const types = [...new Set(selections.map((selection) => selection.type))];
  const divergent = types.length > 1;
  return {
    ok: true,
    visualization_divergent: divergent,
    type: divergent ? null : types[0],
    types,
    selections,
    note: divergent
      ? '各机视图选择不一致：保留全部选择并标注 visualization_divergent，由用户决定看哪一份'
      : '各机视图选择一致，无需合并',
  };
}
