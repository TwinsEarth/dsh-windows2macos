/**
 * ShowMe: deterministic, result-driven visual selection for W2M.
 *
 * The upstream `humanlayer/skills` ShowMe skill is user-driven: a person types `/show-me` and the
 * model decides what to draw. W2M needs the opposite contract: the *result* decides, before a model
 * is asked to describe it. This module therefore contains no LLM call and no free-form prompt. It
 * classifies a result's shape, picks one visual vocabulary, and renders a bounded, replayable view.
 *
 * The selector is intentionally conservative. A result with no recognisable structure produces a
 * `text_summary` selection and is left alone; drawing a chart over an unknown object is worse than
 * showing the object itself.
 *
 * Attribution: the visual vocabulary and the "smallest useful view" principle are adapted from
 * HumanLayer's `skills` repository, `plugins/show-me/skills/show-me/SKILL.md` (MIT). See
 * `THIRD_PARTY_NOTICES.md` and `docs/SHOW-ME.md`. This file is not a byte-for-byte copy.
 */

/**
 * The seven view vocabularies, in the order the SKILL.md names them, followed by the W2M-specific
 * result views and the legacy aliases kept for existing results and tests.
 *
 * `component_tree`, `file_tree` and `code_block` are the three that were missing from the original
 * seven: the old selector only had their *diff* forms, so a UI structure or a full replacement was
 * rendered as a change list. The alias types stay accepted on input; new selections prefer the
 * canonical seven.
 */
export const SHOW_ME_TYPES = Object.freeze([
  'pseudocode',
  'call_tree',
  'component_tree',
  'file_tree',
  'mermaid_sequence',
  'diff',
  'code_block',
  'fleet_status',
  'score_matrix',
  'mermaid_flowchart',
  'file_tree_diff',
  'component_tree_diff',
  'html_infographic',
  'text_summary',
]);

/** The seven views the upstream vocabulary names, plus the W2M result views. */
export const SHOW_ME_VIEW_KINDS = Object.freeze([
  'pseudocode',
  'call_tree',
  'component_tree',
  'file_tree',
  'mermaid_sequence',
  'diff',
  'code_block',
  'html',
]);

/** The six-state fleet gate that decides the view before the topic shape does. */
export const FLEET_VERDICTS = Object.freeze([
  'consistent',
  'divergent',
  'divergent-platform',
  'partial',
  'failed',
  'unverifiable',
]);

const TYPE_LABEL = Object.freeze({
  fleet_status: '舰队状态表',
  score_matrix: '评分矩阵',
  diff: '语义 diff',
  call_tree: '调用/步骤树',
  component_tree: '组件树',
  file_tree: '浅层文件树',
  code_block: '完整代码块',
  file_tree_diff: '文件树 diff',
  component_tree_diff: '组件树 diff',
  pseudocode: '伪代码',
  mermaid_sequence: 'Mermaid 时序图',
  mermaid_flowchart: 'Mermaid 流程图',
  html_infographic: '聚焦信息图',
  text_summary: '结构化文本',
});

const DEFAULT_LIMITS = Object.freeze({
  enabled: true,
  html: true,
  maxMarkdownChars: 20_000,
  maxHtmlBytes: 262_144,
  artifactDir: '',
});

/** @param {unknown} value */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value */
function isArray(value) {
  return Array.isArray(value);
}

/** @param {unknown} value */
function stringValue(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** @param {unknown} value */
function arrayValue(value) {
  return isArray(value) ? value : [];
}

/** @param {string} value @param {number} max */
function clip(value, max) {
  const text = String(value);
  return text.length <= max ? text : text.slice(0, Math.max(0, max - 1)) + '…';
}

/** Keep machine ids readable without turning them into a trust claim. */
function machineLabel(machine, index) {
  if (isPlainObject(machine)) {
    return (
      stringValue(machine.machine_name) ||
      stringValue(machine.name) ||
      stringValue(machine.machine_id) ||
      `machine-${index + 1}`
    );
  }
  return `machine-${index + 1}`;
}

function machineId(machine) {
  return isPlainObject(machine) ? stringValue(machine.machine_id) : '';
}

function shortId(value, length = 12) {
  const text = stringValue(value);
  return text.length <= length ? text : text.slice(0, length) + '…';
}

function escapeMarkdownCell(value) {
  return clip(
    stringValue(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/\|/g, '\\|')
      .replace(/\r?\n/g, '<br>'),
    160,
  );
}

function mdTable(headers, rows) {
  const head = '| ' + headers.map((header) => String(header)).join(' | ') + ' |';
  const rule = '| ' + headers.map(() => '---').join(' | ') + ' |';
  return [head, rule, ...rows.map((row) => '| ' + row.map(escapeMarkdownCell).join(' | ') + ' |')].join('\n');
}

function bytesOf(text) {
  try {
    return new TextEncoder().encode(String(text)).length;
  } catch {
    return String(text).length;
  }
}

/**
 * Normalize the `showMe` block from the plugin config.
 *
 * Booleans are accepted because an operator may write `showMe: false`; an object is the normal
 * shape. Invalid optional numbers fall back to the documented defaults rather than turning a
 * presentation preference into a startup failure.
 *
 * @param {unknown} raw
 * @returns {{enabled:boolean, html:boolean, maxMarkdownChars:number, maxHtmlBytes:number, artifactDir:string}}
 */
export function normalizeShowMeConfig(raw) {
  if (raw === false) return { ...DEFAULT_LIMITS, enabled: false };
  if (raw === true || raw === undefined || raw === null) return { ...DEFAULT_LIMITS };
  if (!isPlainObject(raw)) return { ...DEFAULT_LIMITS };

  const enabled = raw.enabled === false ? false : true;
  const html = raw.html === false ? false : true;
  const maxMarkdownChars =
    Number.isFinite(raw.maxMarkdownChars) && Number(raw.maxMarkdownChars) >= 500
      ? Math.min(200_000, Math.floor(Number(raw.maxMarkdownChars)))
      : DEFAULT_LIMITS.maxMarkdownChars;
  const maxHtmlBytes =
    Number.isFinite(raw.maxHtmlBytes) && Number(raw.maxHtmlBytes) >= 4096
      ? Math.min(2_000_000, Math.floor(Number(raw.maxHtmlBytes)))
      : DEFAULT_LIMITS.maxHtmlBytes;
  return {
    enabled,
    html,
    maxMarkdownChars,
    maxHtmlBytes,
    artifactDir: typeof raw.artifactDir === 'string' ? raw.artifactDir.trim() : '',
  };
}

/** @param {unknown} input @returns {{ok:true,value:object}|{ok:false,reason:string}} */
function parseSource(input) {
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed === '') return { ok: false, reason: 'empty_input' };
    try {
      const value = JSON.parse(trimmed);
      return isPlainObject(value) ? { ok: true, value } : { ok: false, reason: 'not_an_object' };
    } catch {
      return { ok: false, reason: 'invalid_json' };
    }
  }
  if (isPlainObject(input)) return { ok: true, value: input };
  return { ok: false, reason: 'not_an_object' };
}

/** @param {unknown} value */
function normalizeType(value) {
  if (typeof value !== 'string') return null;
  const type = value.trim();
  // `html` is the conceptual eighth entry in SHOW_ME_VIEW_KINDS; the concrete W2M type is
  // `html_infographic`, so a forced `kind:"html"` resolves to it instead of failing.
  if (type === 'html') return 'html_infographic';
  return SHOW_ME_TYPES.includes(type) ? type : null;
}

/** Normalize the six-state spelling: `divergent_platform` and `Divergent-Platform` are one state. */
function normalizeVerdict(value) {
  if (typeof value !== 'string') return null;
  const kind = value.trim().toLowerCase().replace(/_/g, '-');
  return FLEET_VERDICTS.includes(kind) ? kind : null;
}

/**
 * Read the fleet gate verdict out of a result, wherever the producing tool put it.
 *
 * `w2m_reduce` / `w2m_joint_status` / `w2m_joint_tally` all expose the same six states under
 * slightly different keys. The selector only needs the state, not the gate's evidence, so this is a
 * read-only lookup and never invents a verdict when the result has none.
 *
 * @param {object} value
 * @returns {{kind:string, source:string, gate:object|null}|null}
 */
export function resolveFleetVerdict(value) {
  if (!isPlainObject(value)) return null;
  const directSources = [
    ['verdict', value.verdict],
    ['verdict.kind', value.verdict?.kind],
    ['gate_state', value.gate_state],
    ['six_state', value.six_state],
    ['six_state_gate.state', value.six_state_gate?.state],
    ['round.six_state', value.round?.six_state],
    ['round.gate_state', value.round?.gate_state],
    ['tally.gate_state', value.tally?.gate_state],
    ['tally.tally.gate_state', value.tally?.tally?.gate_state],
    ['round.tally.gate_state', value.round?.tally?.gate_state],
    ['gate.state', value.gate?.state],
    ['round.six_state_gate.state', value.round?.six_state_gate?.state],
  ];
  for (const [source, candidate] of directSources) {
    const kind = normalizeVerdict(candidate);
    if (kind !== null) {
      const gate =
        value.tally?.gate ?? value.gate ?? value.round?.six_state_gate ?? value.six_state_gate ?? null;
      return { kind, source, gate: isPlainObject(gate) ? gate : null };
    }
  }
  return null;
}

/** Proposals are a fleet surface too: a consistent round may carry only proposals, no machines. */
function proposalArray(value) {
  return isArray(value?.proposals)
    ? value.proposals
    : isArray(value?.round?.proposals)
      ? value.round.proposals
      : [];
}

/** @param {object} value */
function roundIdentifier(value) {
  return (
    stringValue(value?.round_id) ||
    stringValue(value?.round?.round_id) ||
    stringValue(value?.task_id) ||
    'round'
  );
}

function groupProposalsByPlatform(value) {
  const rawGroups = arrayValue(value?.tally?.groups ?? value?.groups ?? value?.round?.tally?.groups);
  if (rawGroups.length > 0) {
    return rawGroups.map((group, index) => {
      const item = isPlainObject(group) ? group : {};
      const items = arrayValue(item.proposals ?? item.ranking ?? item.items);
      return {
        platform: stringValue(item.platform) || stringValue(item.name) || `platform-${index + 1}`,
        items,
      };
    });
  }
  const grouped = new Map();
  for (const proposal of proposalArray(value)) {
    const item = isPlainObject(proposal) ? proposal : {};
    const platform = stringValue(item.platform) || 'unlabelled';
    if (!grouped.has(platform)) grouped.set(platform, []);
    grouped.get(platform).push(item);
  }
  return [...grouped.entries()].map(([platform, items]) => ({ platform, items }));
}

/** @param {object} value */
function scoreRanking(value) {
  const ranking = value.tally?.tally?.ranking ?? value.tally?.ranking ?? value.ranking ?? value.scores;
  return isArray(ranking) ? ranking : null;
}

/** @param {object} value */
function looksLikeScore(value) {
  const ranking = scoreRanking(value);
  if (ranking === null) return false;
  if (ranking.length === 0) return false;
  return ranking.some(
    (row) =>
      isPlainObject(row) &&
      (Number.isFinite(Number(row.sum)) ||
        Number.isFinite(Number(row.average)) ||
        Number.isFinite(Number(row.score)) ||
        Number.isFinite(Number(row.weighted_score))),
  );
}

/** @param {object} value */
function looksLikeFleet(value) {
  if (isArray(value.machines) || isArray(value.devices) || isArray(value.tasks)) return true;
  if (proposalArray(value).length > 0) return true;
  const members = isArray(value.roster?.members)
    ? value.roster.members
    : isArray(value.members)
      ? value.members
      : null;
  return (
    members !== null &&
    members.some((member) => isPlainObject(member) && typeof member.machine_id === 'string')
  );
}

/** @param {object} value */
function looksLikeSequence(value) {
  const events = isArray(value.events) ? value.events : isArray(value.timeline) ? value.timeline : null;
  if (events === null || events.length === 0) return false;
  return events.some((event) => isPlainObject(event) && (event.from !== undefined || event.to !== undefined));
}

/** @param {object} value */
function looksLikeFlowchart(value) {
  return (
    (isArray(value.states) && value.states.length > 1) ||
    (isArray(value.state_history) && value.state_history.length > 1) ||
    (isArray(value.transitions) && value.transitions.length > 0)
  );
}

/** @param {object} value */
function looksLikeTree(value) {
  return isPlainObject(value.task_tree) || isPlainObject(value.tree) || isArray(value.steps);
}

/** @param {object} value */
function looksLikeFileDiff(value) {
  const entries = arrayValue(value.files ?? value.changed_files ?? value.file_changes);
  if (entries.length === 0) return false;
  return entries.some(
    (entry) =>
      isPlainObject(entry) &&
      (typeof entry.status === 'string' ||
        typeof entry.change === 'string' ||
        typeof entry.patch === 'string' ||
        typeof entry.diff === 'string'),
  );
}

/** A file list without change semantics is a shallow file tree, not a diff. */
function looksLikeFileTree(value) {
  if (isPlainObject(value.file_tree) || isPlainObject(value.files_tree)) return true;
  const entries = arrayValue(value.files ?? value.changed_files ?? value.file_changes);
  return entries.length > 0 && !looksLikeFileDiff(value);
}

/** @param {object} value */
function looksLikeComponentTree(value) {
  if (isPlainObject(value.component_tree) || isPlainObject(value.ui?.tree)) return true;
  const entries = arrayValue(value.components);
  if (entries.length === 0) return false;
  return (
    entries.some(
      (entry) =>
        isPlainObject(entry) &&
        (isArray(entry.children) || isPlainObject(entry.props) || typeof entry.file === 'string'),
    ) &&
    !entries.some(
      (entry) =>
        isPlainObject(entry) && (typeof entry.status === 'string' || typeof entry.change === 'string'),
    )
  );
}

/** @param {object} value */
function looksLikeComponentDiff(value) {
  const entries = arrayValue(value.components ?? value.component_changes);
  if (entries.length === 0) return false;
  return entries.some(
    (entry) => isPlainObject(entry) && (typeof entry.status === 'string' || typeof entry.change === 'string'),
  );
}

/** @param {object} value */
function looksLikePseudocode(value) {
  return (
    typeof value.pseudocode === 'string' || typeof value.algorithm === 'string' || isArray(value.plan_steps)
  );
}

/** A full replacement: the topic is mostly new content, so show the code, not a diff. */
function codeText(value) {
  const candidates = [
    value?.code,
    value?.code_block,
    value?.full_content,
    value?.full_code,
    value?.new_content,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate;
  }
  if (typeof value?.content === 'string' && value.content.trim() !== '') {
    if (value.is_new === true || value.mode === 'new' || value.replacement === true) return value.content;
  }
  return null;
}

/** @param {object} value */
function looksLikeCodeBlock(value) {
  return codeText(value) !== null;
}

/** @param {object} value */
function looksLikeInfographic(value) {
  if (typeof value.report === 'string' && value.report.length > 240) return true;
  if (typeof value.text === 'string' && value.text.length > 240 && !looksLikeFleet(value)) return true;
  return false;
}

/** @param {object} value */
function fleetRows(value) {
  const memberRows = (members) =>
    members.map((member, index) => {
      const row = isPlainObject(member) ? member : {};
      return {
        label: machineLabel(member, index),
        machine_id: machineId(member),
        status: row.online === true ? 'online' : stringValue(row.state) || 'unknown',
        exit_code: '—',
        transport: stringValue(row.source) || '—',
        bytes: null,
        sha: '',
        refusal: '',
      };
    });
  const roster = isArray(value.roster?.members) ? value.roster.members : null;
  if (roster !== null) {
    return memberRows(roster);
  }
  // A caller may pass the fleet snapshot's `members[]` directly. `looksLikeFleet` already accepted
  // that shape, so rendering it as an empty table was the renderer disagreeing with its own
  // selector. Keep the same precedence: roster, then top-level members, then proposals.
  if (isArray(value.members)) {
    return memberRows(value.members);
  }
  if (isArray(value.proposals) || isArray(value.round?.proposals)) {
    return (isArray(value.proposals) ? value.proposals : value.round.proposals).map((proposal, index) => {
      const row = isPlainObject(proposal) ? proposal : {};
      const verification = isPlainObject(row.verification) ? row.verification : {};
      const state =
        stringValue(row.state) || stringValue(verification.state) || stringValue(row.status) || 'proposed';
      return {
        label: stringValue(row.machine_name) || stringValue(row.machine_id) || `proposal-${index + 1}`,
        machine_id: stringValue(row.machine_id),
        status: stringValue(row.platform) === '' ? state : `${state} · ${row.platform}`,
        exit_code: '—',
        transport: '—',
        bytes: typeof row.text === 'string' ? bytesOf(row.text) : null,
        sha: stringValue(row.text_sha256) || stringValue(row.sha256) || '',
        refusal: stringValue(row.reason),
      };
    });
  }
  if (isArray(value.machines)) {
    return value.machines.map((machine, index) => {
      const row = isPlainObject(machine) ? machine : {};
      const outcome =
        stringValue(row.outcome) || stringValue(row.status) || stringValue(row.lease_state) || '—';
      return {
        label: machineLabel(machine, index),
        machine_id: machineId(machine),
        status: outcome,
        exit_code: row.exit_code === null || row.exit_code === undefined ? '—' : String(row.exit_code),
        transport:
          stringValue(row.transport) || stringValue(row.p2p?.path) || stringValue(row.p2p?.mode) || '—',
        bytes: row.stdout_bytes ?? row.output_bytes ?? null,
        sha: stringValue(row.stdout_sha256) || stringValue(row.envelope?.stdout_sha256) || '',
        refusal: stringValue(row.refusal_reason),
      };
    });
  }
  if (isArray(value.devices)) {
    return value.devices.map((device, index) => {
      const row = isPlainObject(device) ? device : {};
      return {
        label: machineLabel(device, index),
        machine_id: machineId(device),
        status: row.online === true ? 'online' : row.online === false ? 'offline' : 'unknown',
        exit_code: '—',
        transport: stringValue(row.transport) || '—',
        bytes: null,
        sha: '',
        refusal: '',
      };
    });
  }
  if (isArray(value.tasks)) {
    return value.tasks.map((task, index) => {
      const row = isPlainObject(task) ? task : {};
      return {
        label: stringValue(row.task_id) || `task-${index + 1}`,
        machine_id: stringValue(row.machine_id),
        status: stringValue(row.state) || stringValue(row.status) || '—',
        exit_code: row.exit_code === null || row.exit_code === undefined ? '—' : String(row.exit_code),
        transport: stringValue(row.transport) || '—',
        bytes: row.stdout_bytes ?? null,
        sha: stringValue(row.stdout_sha256) || '',
        refusal: stringValue(row.refusal_reason),
      };
    });
  }
  return [];
}

function fleetCounts(rows) {
  const counts = new Map();
  for (const row of rows) counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
  return Object.fromEntries([...counts.entries()].sort((left, right) => left[0].localeCompare(right[0])));
}

function fleetMarkdown(value, rows) {
  const taskId = stringValue(value.task_id);
  const title = taskId === '' ? '舰队状态' : `舰队执行 · ${shortId(taskId, 24)}`;
  const state =
    stringValue(value.state) || stringValue(value.verdict) || (rows.length === 0 ? 'unknown' : 'reported');
  const counts = fleetCounts(rows);
  const summaryParts = [
    state,
    `${rows.length} 台`,
    ...Object.entries(counts).map(([key, count]) => `${key}:${count}`),
  ];
  const summary = summaryParts.join(' · ');
  const table = mdTable(
    ['机器', '状态', '退出码', '传输', '字节', 'SHA-256'],
    rows.map((row) => [
      row.label,
      row.status,
      row.exit_code,
      row.transport,
      row.bytes === null || row.bytes === undefined ? '—' : String(row.bytes),
      row.sha === '' ? '—' : shortId(row.sha, 16),
    ]),
  );
  const differences = arrayValue(value.differences);
  const diffBlock =
    differences.length === 0 ? '' : '\n\n### 差异\n' + diffMarkdown(value, differences).markdown;
  return {
    title,
    summary,
    markdown: `**${title}**\n\n${summary}\n\n${table}${diffBlock}`,
  };
}

function diffLines(value) {
  const raw = isArray(value.differences) ? value.differences : isArray(value.diff) ? value.diff : [];
  const lines = [];
  for (const entry of raw) {
    if (typeof entry === 'string') {
      lines.push('- ' + clip(entry, 600));
      continue;
    }
    if (isPlainObject(entry)) {
      const baseLabel =
        stringValue(entry.machine_name) ||
        stringValue(entry.machine_id) ||
        stringValue(entry.field) ||
        'entry';
      const label =
        stringValue(entry.field) !== '' && baseLabel !== entry.field
          ? `${baseLabel}.${entry.field}`
          : baseLabel;
      const left = entry.left ?? entry.a ?? entry.expected ?? entry.value;
      const right = entry.right ?? entry.b ?? entry.actual ?? entry.other;
      if (left !== undefined || right !== undefined) {
        if (left !== undefined) lines.push(`- ${label}: ${clip(JSON.stringify(left), 600)}`);
        if (right !== undefined) lines.push(`+ ${label}: ${clip(JSON.stringify(right), 600)}`);
        continue;
      }
      lines.push(`- ${label}: ${clip(JSON.stringify(entry), 600)}`);
      continue;
    }
    lines.push('- ' + clip(JSON.stringify(entry), 600));
  }
  return lines;
}

function diffMarkdown(value, providedLines = null) {
  // `providedLines` may be structured differences (objects with machine/field/left/right), not only
  // preformatted strings. Running String() over an object produced `[object Object]` in the fleet
  // visual (D7), so both paths go through the same formatter.
  const lines = providedLines === null ? diffLines(value) : diffLines({ differences: providedLines });
  const count = lines.length;
  const title = '差异对照';
  return {
    title,
    summary: `${count} 条差异`,
    markdown: `**${title}**\n\n${count} 条差异。\n\n\`\`\`diff\n${lines.join('\n')}\n\`\`\``,
  };
}

function scoreMarkdown(value, ranking) {
  const winnerId =
    stringValue(value.tally?.tally?.winner_proposal_id) ||
    stringValue(value.tally?.winner_proposal_id) ||
    stringValue(value.winner_proposal_id);
  const rows = ranking.map((row, index) => {
    const item = isPlainObject(row) ? row : {};
    const score = Number.isFinite(Number(item.sum))
      ? Number(item.sum)
      : Number.isFinite(Number(item.score))
        ? Number(item.score)
        : 0;
    const average = Number.isFinite(Number(item.average))
      ? Number(item.average)
      : Number.isFinite(Number(item.weighted_score))
        ? Number(item.weighted_score)
        : score;
    const proposal = stringValue(item.proposal_id) || `proposal-${index + 1}`;
    const label =
      stringValue(item.machine_name) ||
      (stringValue(item.machine_id) === '' ? shortId(proposal, 18) : shortId(item.machine_id, 18));
    const winner = winnerId !== '' && proposal === winnerId ? '★' : String(index + 1);
    const barWidth = Math.max(0, Math.min(10, Math.round((average / 100) * 10)));
    return {
      rank: winner,
      proposal,
      label,
      score,
      average,
      bar: '█'.repeat(barWidth) + '░'.repeat(10 - barWidth),
    };
  });
  const winner = rows.find((row) => row.rank === '★');
  const finalPlan = value.tally?.final_plan ?? value.final_plan;
  const finalText = stringValue(finalPlan?.text);
  const finalSha = stringValue(value.tally?.tally?.final_sha256) || stringValue(value.final_sha256);
  const summary =
    winner === undefined
      ? `${rows.length} 个 proposal · 尚无冠军`
      : `${rows.length} 个 proposal · 冠军 ${winner.label} · ${winner.average}/100`;
  const table = mdTable(
    ['#', 'proposal', '机器', '总分', '均分', '强度'],
    rows.map((row) => [row.rank, row.proposal, row.label, row.score, row.average, row.bar]),
  );
  const finalBlock = [
    finalText === '' ? '' : `\n\n**最终方案** ${bytesOf(finalText)} UTF-8 bytes`,
    finalSha === '' ? '' : `\n**final_sha256** \`${finalSha}\``,
  ].join('');
  return {
    title: value.round_id ? `PlanB 评分 · ${shortId(value.round_id, 24)}` : '评分矩阵',
    summary,
    markdown: `**${value.round_id ? `PlanB 评分 · ${shortId(value.round_id, 24)}` : '评分矩阵'}**\n\n${summary}\n\n${table}${finalBlock}`,
  };
}

function treeLines(node, prefix = '', depth = 0) {
  if (depth > 8) return [prefix + '…'];
  if (isArray(node)) {
    const lines = [];
    node.slice(0, 80).forEach((item, index) => {
      const last = index === Math.min(node.length, 80) - 1;
      const branch = last ? '└─ ' : '├─ ';
      if (isPlainObject(item)) {
        const label =
          stringValue(item.title) || stringValue(item.id) || stringValue(item.name) || `step-${index + 1}`;
        lines.push(prefix + branch + clip(label, 120));
        const children = item.children ?? item.steps ?? item.nodes;
        if (isArray(children) && children.length > 0) {
          lines.push(...treeLines(children, prefix + (last ? '   ' : '│  '), depth + 1));
        }
      } else {
        lines.push(prefix + branch + clip(stringValue(item), 120));
      }
    });
    return lines;
  }
  if (isPlainObject(node)) {
    const entries = Object.entries(node).slice(0, 60);
    return entries.flatMap(([key, child], index) => {
      const last = index === entries.length - 1;
      const branch = last ? '└─ ' : '├─ ';
      if (isPlainObject(child) || isArray(child)) {
        return [
          prefix + branch + clip(key, 100),
          ...treeLines(child, prefix + (last ? '   ' : '│  '), depth + 1),
        ];
      }
      return [prefix + branch + clip(`${key}: ${stringValue(child)}`, 120)];
    });
  }
  return [prefix + clip(stringValue(node), 120)];
}

function treeMarkdown(value, type) {
  const tree = value.task_tree ?? value.tree ?? value.steps ?? value;
  const title = type === 'call_tree' ? '步骤树' : '文件树';
  const lines = treeLines(tree);
  return {
    title,
    summary: `${lines.length} 行`,
    markdown: `**${title}**\n\n\`\`\`text\n${lines.join('\n')}\n\`\`\``,
  };
}

function fileDiffMarkdown(value) {
  const entries = arrayValue(value.files ?? value.changed_files ?? value.file_changes);
  const lines = entries.slice(0, 200).map((entry) => {
    if (typeof entry === 'string') return `+ ${entry}`;
    if (!isPlainObject(entry)) return `+ ${clip(JSON.stringify(entry), 300)}`;
    const path = stringValue(entry.path) || stringValue(entry.file) || stringValue(entry.name) || 'file';
    const status = stringValue(entry.status) || stringValue(entry.change) || 'changed';
    const prefix = status === 'deleted' || status === 'removed' ? '-' : status === 'added' ? '+' : '!';
    return `${prefix} ${path} [${status}]`;
  });
  return {
    title: '文件树 diff',
    summary: `${entries.length} 个文件`,
    markdown: `**文件树 diff**\n\n${entries.length} 个文件变更。\n\n\`\`\`diff\n${lines.join('\n')}\n\`\`\``,
  };
}

function componentDiffMarkdown(value) {
  const entries = arrayValue(value.components ?? value.component_changes);
  const lines = entries.slice(0, 200).map((entry, index) => {
    if (!isPlainObject(entry)) return `! ${clip(stringValue(entry), 300)}`;
    const name = stringValue(entry.name) || stringValue(entry.component) || `component-${index + 1}`;
    const status = stringValue(entry.status) || 'changed';
    return `! ${name} [${status}]`;
  });
  return {
    title: '组件树 diff',
    summary: `${entries.length} 个组件`,
    markdown: `**组件树 diff**\n\n${entries.length} 个组件变更。\n\n\`\`\`diff\n${lines.join('\n')}\n\`\`\``,
  };
}

function pseudocodeMarkdown(value) {
  const source =
    typeof value.pseudocode === 'string'
      ? value.pseudocode
      : typeof value.algorithm === 'string'
        ? value.algorithm
        : null;
  const steps = isArray(value.plan_steps) ? value.plan_steps : isArray(value.steps) ? value.steps : [];
  let body;
  if (source !== null) {
    body = source;
  } else {
    body = steps
      .map((step, index) => {
        const label = isPlainObject(step)
          ? stringValue(step.title) || stringValue(step.id) || stringValue(step.name) || JSON.stringify(step)
          : stringValue(step);
        return `${String(index + 1).padStart(2, '0')}  ${label}`;
      })
      .join('\n');
  }
  return {
    title: '伪代码',
    summary: `${steps.length || body.split('\n').length} 步`,
    markdown: `**伪代码**\n\n\`\`\`text\n${clip(body, 8000)}\n\`\`\``,
  };
}

function participantAliases(value) {
  const machines = arrayValue(value.machines);
  const aliases = new Map();
  machines.forEach((machine, index) => aliases.set(`M${index}`, machineLabel(machine, index)));
  if (aliases.size === 0) aliases.set('C', 'Controller');
  return aliases;
}

function sequenceMarkdown(value) {
  const events = arrayValue(value.events ?? value.timeline);
  const aliases = participantAliases(value);
  const lines = ['sequenceDiagram'];
  for (const [alias, label] of aliases) lines.push(`  participant ${alias} as ${clip(label, 40)}`);
  if (events.length === 0) {
    const machines = arrayValue(value.machines);
    machines.forEach((machine, index) => {
      lines.push(`  C->>M${index}: dispatch`);
      lines.push(`  M${index}-->>C: result`);
    });
  } else {
    const indexFor = (name) => {
      const found = [...aliases.entries()].find(([, label]) => label === name);
      return found?.[0] ?? 'C';
    };
    for (const event of events.slice(0, 80)) {
      if (!isPlainObject(event)) continue;
      const from = indexFor(stringValue(event.from));
      const to = indexFor(stringValue(event.to));
      const label = clip(stringValue(event.label) || stringValue(event.type) || 'message', 80);
      lines.push(`  ${from}->>${to}: ${label}`);
    }
  }
  return {
    title: '多机时序',
    summary: `${events.length || arrayValue(value.machines).length} 个事件`,
    markdown: `**多机时序**\n\n\`\`\`mermaid\n${lines.join('\n')}\n\`\`\``,
  };
}

function flowchartMarkdown(value) {
  const states = arrayValue(value.states ?? value.state_history);
  const transitions = arrayValue(value.transitions);
  const lines = ['stateDiagram-v2'];
  const seen = new Set();
  for (const state of states.slice(0, 80)) {
    const label = isPlainObject(state)
      ? stringValue(state.name) || stringValue(state.id) || 'state'
      : stringValue(state);
    const id = label.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 60) || 'state';
    if (!seen.has(id)) {
      seen.add(id);
      lines.push(`  state "${clip(label, 40)}" as ${id}`);
    }
  }
  for (const transition of transitions.slice(0, 100)) {
    if (!isPlainObject(transition)) continue;
    const from = stringValue(transition.from).replace(/[^A-Za-z0-9_]/g, '_') || 'from';
    const to = stringValue(transition.to).replace(/[^A-Za-z0-9_]/g, '_') || 'to';
    const label = clip(stringValue(transition.label) || stringValue(transition.event) || '', 60);
    lines.push(`  ${from} --> ${to}${label === '' ? '' : `: ${label}`}`);
  }
  return {
    title: '状态/决策流',
    summary: `${states.length} 个状态 · ${transitions.length} 条迁移`,
    markdown: `**状态/决策流**\n\n\`\`\`mermaid\n${lines.join('\n')}\n\`\`\``,
  };
}

function infographicMarkdown(value) {
  const rows = [];
  const keys = [
    'task_id',
    'round_id',
    'state',
    'verdict',
    'ok',
    'complete',
    'winner_proposal_id',
    'final_sha256',
    'generated_at',
  ];
  for (const key of keys) {
    const found = value[key] ?? value.tally?.tally?.[key];
    if (found !== undefined && found !== null && typeof found !== 'object') rows.push([key, found]);
  }
  const body = typeof value.report === 'string' ? clip(value.report, 3000) : '';
  return {
    title: '聚焦信息图',
    summary: rows.length === 0 ? '结构未归类' : `${rows.length} 个关键字段`,
    markdown: `**聚焦信息图**\n\n${rows.length === 0 ? '没有可安全渲染的标量字段。' : mdTable(['字段', '值'], rows)}${body === '' ? '' : `\n\n### 摘要\n${body}`}`,
  };
}

/**
 * Flatten every file path a result may carry: explicit file lists, file_tree objects, and
 * ArtifactRef paths. Bounded because the view is a summary, not an inventory.
 */
function collectFilePaths(value) {
  const paths = [];
  const push = (candidate) => {
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      paths.push(candidate.trim().replace(/\\/g, '/'));
      return;
    }
    if (isPlainObject(candidate)) {
      push(candidate.path ?? candidate.file ?? candidate.name);
    }
  };
  const lists = [
    value?.files,
    value?.changed_files,
    value?.file_changes,
    value?.artifacts,
    value?.round?.artifacts,
    value?.file_tree?.files,
    value?.file_tree?.paths,
  ];
  for (const list of lists) {
    if (isArray(list)) for (const entry of list) push(entry);
  }
  if (isPlainObject(value?.file_tree) && !isArray(value.file_tree.files) && !isArray(value.file_tree.paths)) {
    for (const key of Object.keys(value.file_tree)) {
      if (key.includes('/') || key.includes('.')) push(key);
    }
  }
  for (const proposal of proposalArray(value)) {
    const artifacts = isArray(proposal?.artifacts) ? proposal.artifacts : [];
    for (const artifact of artifacts) push(artifact);
  }
  return [...new Set(paths)].slice(0, 200);
}

/** A deliberately shallow tree: top-level directory + file count, root files by name. */
function shallowFileTree(paths) {
  const tops = new Map();
  const rootFiles = [];
  for (const file of paths) {
    const parts = file.split('/').filter(Boolean);
    if (parts.length <= 1) {
      rootFiles.push(parts[0] ?? file);
      continue;
    }
    const top = `${parts[0]}/`;
    tops.set(top, (tops.get(top) ?? 0) + 1);
  }
  return {
    tree: {
      ...Object.fromEntries([...tops.entries()].map(([top, count]) => [top, `${count} files`])),
      ...Object.fromEntries(rootFiles.map((file) => [file, 'file'])),
    },
    tops: tops.size,
    rootFiles: rootFiles.length,
  };
}

function coverageSummary(value) {
  const ballots = value?.tally?.ballots ?? value?.ballots ?? value?.tally?.votes;
  const required =
    value?.tally?.required_ballots ??
    value?.required_ballots ??
    value?.tally?.required ??
    value?.tally?.quorum ??
    value?.round?.required_ballots ??
    value?.round?.quorum;
  const parts = [];
  if (Number.isFinite(Number(ballots)) && Number.isFinite(Number(required)) && Number(required) > 0) {
    parts.push(`${Number(ballots)}/${Number(required)} 票`);
  }
  const missing = arrayValue(
    value?.missing_machine_ids ??
      value?.tally?.missing_machine_ids ??
      value?.missing_machines ??
      value?.tally?.missing_machines ??
      value?.missing,
  );
  if (missing.length > 0) {
    parts.push(
      `缺失 ${missing.length} 台：${missing
        .slice(0, 8)
        .map((item) => stringValue(item))
        .join(', ')}`,
    );
  }
  if (parts.length > 0) return parts.join(' · ');
  return '覆盖率未报告';
}

function fileTreeMarkdown(value, options = {}) {
  const paths = collectFilePaths(value);
  const shallow = shallowFileTree(paths);
  const body = paths.length === 0 ? '(no file paths reported)' : treeLines(shallow.tree).join('\n');
  const note = options.coverageNote ? `\n\n> 覆盖率损失：${options.coverageNote}。不进入评分或择优。` : '';
  return {
    title: options.title ?? '浅层文件树',
    summary:
      paths.length === 0
        ? options.coverageNote
          ? `无文件 · ${options.coverageNote}`
          : '无文件路径'
        : `${paths.length} 个文件 · ${shallow.tops} 个顶层目录${options.coverageNote ? ` · ${options.coverageNote}` : ''}`,
    markdown: `**${options.title ?? '浅层文件树'}**\n\n\`\`\`text\n${body}\n\`\`\`${note}`,
  };
}

function componentNode(entry, index) {
  const item = isPlainObject(entry) ? entry : {};
  const name =
    stringValue(item.name) || stringValue(item.id) || stringValue(item.title) || `component-${index + 1}`;
  const children = [];
  if (typeof item.file === 'string' && item.file !== '') children.push({ title: `file: ${item.file}` });
  const props = isPlainObject(item.props) ? Object.keys(item.props) : isArray(item.props) ? item.props : null;
  if (props !== null) children.push({ title: `props: ${props.length}` });
  const states = arrayValue(item.states ?? item.state);
  if (states.length > 0)
    children.push({
      title: `states: ${states
        .slice(0, 6)
        .map((state) => stringValue(state))
        .join(', ')}`,
    });
  for (const [childIndex, child] of arrayValue(item.children).entries()) {
    children.push(componentNode(child, childIndex));
  }
  return { title: name, children };
}

function componentTreeMarkdown(value) {
  const objectTree = isPlainObject(value.component_tree)
    ? value.component_tree
    : isPlainObject(value.ui?.tree)
      ? value.ui.tree
      : null;
  const nodes =
    objectTree === null
      ? arrayValue(value.components).map((entry, index) => componentNode(entry, index))
      : null;
  const body =
    nodes === null
      ? treeLines(objectTree).join('\n')
      : nodes.map((node) => treeLines([node]).join('\n')).join('\n');
  const count = nodes === null ? Object.keys(objectTree).length : nodes.length;
  return {
    title: '组件树',
    summary: `${count} 个顶层组件`,
    markdown: `**组件树**\n\n\`\`\`text\n${body || '(no components reported)'}\n\`\`\``,
  };
}

function codeBlockMarkdown(value) {
  const code = codeText(value) ?? (typeof value.content === 'string' ? value.content : '');
  const language =
    (stringValue(value.language) || stringValue(value.lang) || 'text')
      .replace(/[^A-Za-z0-9_+-]/g, '')
      .slice(0, 20) || 'text';
  const fence = code.includes('```') ? '````' : '```';
  return {
    title: '完整代码块',
    summary: `${language} · ${code.split('\n').length} 行`,
    markdown: `**完整代码块**\n\n${fence}${language}\n${clip(code, 12_000)}\n${fence}`,
  };
}

function platformDiffMarkdown(value) {
  const groups = groupProposalsByPlatform(value);
  const lines = [];
  let total = 0;
  for (const group of groups) {
    lines.push(`[${group.platform}]`);
    for (const entry of group.items) {
      const item = isPlainObject(entry) ? entry : {};
      const id = stringValue(item.proposal_id) || stringValue(item.id) || stringValue(entry) || 'proposal';
      const machine = stringValue(item.machine_id) || stringValue(item.machine_name) || '—';
      const score = item.score ?? item.total ?? '—';
      const state = stringValue(item.state) || stringValue(item.status) || '—';
      lines.push(`  ${id}  ${machine}  score=${score}  ${state}`);
      total += 1;
    }
  }
  return {
    title: '平台差异',
    summary: `${groups.length} 个平台 · ${total} 个候选`,
    markdown: `**平台差异**\n\n\`\`\`diff\n${lines.join('\n') || '(no platform groups reported)'}\n\`\`\``,
  };
}

/** Build a machine-grouped tree so a divergent round reads as execution-path differences. */
function buildDivergenceTree(value) {
  const round = roundIdentifier(value);
  const tree = { [round]: {} };
  const groups = new Map();
  for (const proposal of proposalArray(value)) {
    const item = isPlainObject(proposal) ? proposal : {};
    const machine = stringValue(item.machine_id) || stringValue(item.machine_name) || 'unknown';
    if (!groups.has(machine)) groups.set(machine, []);
    const id = stringValue(item.proposal_id) || stringValue(item.id) || 'proposal';
    const state = stringValue(item.state) || stringValue(item.status) || 'proposed';
    groups.get(machine).push(`${id} · ${state}`);
  }
  if (groups.size === 0) {
    for (const machine of arrayValue(value.machines)) {
      const label = machineLabel(machine, groups.size);
      groups.set(label, ['(no proposal)']);
    }
  }
  for (const [machine, items] of groups) tree[round][machine] = items;
  return tree;
}

function divergencePseudocodeMarkdown(value) {
  if (looksLikePseudocode(value)) return pseudocodeMarkdown(value);
  const proposals = proposalArray(value);
  const machines = new Set(
    proposals.map(
      (proposal) => stringValue(proposal?.machine_id) || stringValue(proposal?.machine_name) || 'unknown',
    ),
  );
  const lines = [
    `01  read ${roundIdentifier(value)}`,
    `02  collect ${proposals.length} proposals from ${machines.size} machines`,
    `03  group by machine: ${[...machines].slice(0, 8).join(', ') || '—'}`,
    '04  compare execution paths; the divergence itself is the verdict',
    '05  hand off to scoring / review; do not pick a winner in this view',
  ];
  return {
    title: '伪代码（辅助）',
    summary: `${proposals.length} 个方案 · ${machines.size} 台机器`,
    markdown: `**伪代码（辅助）**\n\n\`\`\`text\n${lines.join('\n')}\n\`\`\``,
  };
}

function verdictTextSummary(value, kind) {
  const gate = isPlainObject(value.tally?.gate)
    ? value.tally.gate
    : isPlainObject(value.gate)
      ? value.gate
      : isPlainObject(value.six_state_gate)
        ? value.six_state_gate
        : isPlainObject(value.round?.six_state_gate)
          ? value.round.six_state_gate
          : null;
  const pointer =
    stringValue(gate?.reason) ||
    stringValue(value.reason) ||
    stringValue(value.code) ||
    stringValue(value.message) ||
    stringValue(value.error?.code) ||
    stringValue(value.error?.message) ||
    stringValue(value.anchor_code) ||
    stringValue(value.anchor?.code) ||
    stringValue(value.anchor_mismatch?.code) ||
    stringValue(value.round?.six_state_gate?.reason);
  return {
    title: kind === 'failed' ? '失败结果' : '不可验证结果',
    summary: pointer === '' ? `${kind}: 不做美化视图` : `${kind}: ${clip(pointer, 120)}`,
    markdown: '',
  };
}

function textSummary(value) {
  const state = stringValue(value.state) || stringValue(value.verdict) || stringValue(value.ok);
  return {
    title: '结构化结果',
    summary: state === '' ? '无视觉结构，保留原始结果' : state,
    markdown: '',
  };
}

function makeSelection(type, reason, value, patch = {}) {
  const render =
    {
      fleet_status: () => fleetMarkdown(value, fleetRows(value)),
      score_matrix: () => scoreMarkdown(value, scoreRanking(value) ?? []),
      diff: () => diffMarkdown(value),
      call_tree: () => treeMarkdown(value, 'call_tree'),
      component_tree: () => componentTreeMarkdown(value),
      file_tree: () => fileTreeMarkdown(value),
      code_block: () => codeBlockMarkdown(value),
      file_tree_diff: () => fileDiffMarkdown(value),
      component_tree_diff: () => componentDiffMarkdown(value),
      pseudocode: () => pseudocodeMarkdown(value),
      mermaid_sequence: () => sequenceMarkdown(value),
      mermaid_flowchart: () => flowchartMarkdown(value),
      html_infographic: () => infographicMarkdown(value),
      text_summary: () => textSummary(value),
    }[type] ?? (() => textSummary(value));
  const rendered = render();
  const secondary = normalizeType(patch.secondary);
  return {
    type,
    label: TYPE_LABEL[type] ?? type,
    reason,
    title: rendered.title,
    summary: rendered.summary,
    markdown: rendered.markdown,
    render:
      type === 'text_summary'
        ? 'text'
        : type.startsWith('mermaid_')
          ? 'mermaid'
          : type.startsWith('html_')
            ? 'html'
            : 'markdown',
    // The two names below are aliases, not a replacement: `render` is the historical mode string
    // (and several callers read it), while `body` is the thing to print. A renderer that treated
    // `render` as the document wrote an empty file; exposing the body explicitly makes that mistake
    // harder to repeat without breaking the published shape.
    render_mode:
      type === 'text_summary'
        ? 'text'
        : type.startsWith('mermaid_')
          ? 'mermaid'
          : type.startsWith('html_')
            ? 'html'
            : 'markdown',
    body: rendered.markdown,
    shouldRender: type !== 'text_summary',
    htmlEligible: type !== 'text_summary',
    secondary,
    secondaryLabel: secondary === null ? null : (TYPE_LABEL[secondary] ?? secondary),
    verdict: patch.verdict ?? null,
    rationale: patch.rationale ?? '',
  };
}

/**
 * The verdict is the first-priority signal: it says what the fleet result *means*, which is a
 * stronger hint than the shape of the topic. A platform difference is a diff, not a winner; a
 * divergence is an execution-path question; a failure gets a pointer, not decoration.
 */
function selectForVerdict(verdict, value) {
  const meta = { verdict: verdict.kind, rationale: `${verdict.source}=${verdict.kind}` };
  switch (verdict.kind) {
    case 'consistent': {
      if (collectFilePaths(value).length > 0) {
        return makeSelection('file_tree', 'verdict_consistent', value, {
          ...meta,
          rationale: `${meta.rationale}: 一致，只给浅层文件树`,
        });
      }
      if (looksLikeSequence(value)) {
        return makeSelection('mermaid_sequence', 'verdict_consistent', value, {
          ...meta,
          rationale: `${meta.rationale}: 一致，单张时序图足够`,
        });
      }
      if (looksLikeFleet(value)) {
        return makeSelection('fleet_status', 'verdict_consistent', value, {
          ...meta,
          rationale: `${meta.rationale}: 一致，只给舰队/方案摘要，不展开细节`,
        });
      }
      return {
        ...textSummary(value),
        type: 'text_summary',
        label: TYPE_LABEL.text_summary,
        reason: 'verdict_consistent',
        render: 'text',
        shouldRender: false,
        htmlEligible: false,
        secondary: null,
        secondaryLabel: null,
        verdict: verdict.kind,
        rationale: `${meta.rationale}: 无结构可画，保留文本摘要`,
      };
    }
    case 'divergent-platform': {
      const hasGroups = groupProposalsByPlatform(value).length > 0;
      if (!hasGroups) {
        return makeSelection('diff', 'verdict_divergent_platform', value, {
          ...meta,
          rationale: `${meta.rationale}: 平台分组缺失，退回语义 diff`,
        });
      }
      const platform = platformDiffMarkdown(value);
      return {
        ...makeSelection('diff', 'verdict_divergent_platform', value, meta),
        title: platform.title,
        summary: platform.summary,
        markdown: platform.markdown,
      };
    }
    case 'divergent': {
      const selection = makeSelection(
        'call_tree',
        'verdict_divergent',
        { task_tree: buildDivergenceTree(value) },
        {
          ...meta,
          secondary: 'pseudocode',
          rationale: `${meta.rationale}: 用调用树展示执行路径分歧，伪代码补充关键逻辑`,
        },
      );
      const auxiliary = divergencePseudocodeMarkdown(value);
      return {
        ...selection,
        markdown: `${selection.markdown}\n\n### 辅助视图 · 伪代码\n\n${auxiliary.markdown}`,
        summary: `${selection.summary} · 辅助：伪代码`,
      };
    }
    case 'partial': {
      const coverage = coverageSummary(value);
      const selection = makeSelection('file_tree', 'verdict_partial', value, {
        ...meta,
        rationale: `${meta.rationale}: 文件树 + 覆盖率损失 ${coverage}，不进入评分或择优`,
      });
      const tree = fileTreeMarkdown(value, { title: '浅层文件树 · 覆盖率', coverageNote: coverage });
      return {
        ...selection,
        ...tree,
        type: 'file_tree',
        label: TYPE_LABEL.file_tree,
        reason: 'verdict_partial',
        render: 'markdown',
        shouldRender: true,
        htmlEligible: true,
        secondary: null,
        secondaryLabel: null,
        verdict: verdict.kind,
        rationale: `${meta.rationale}: 覆盖率损失 ${coverage}，不进入评分或择优`,
      };
    }
    case 'failed':
    case 'unverifiable':
    default: {
      const summary = verdictTextSummary(value, verdict.kind);
      return {
        ...summary,
        type: 'text_summary',
        label: TYPE_LABEL.text_summary,
        reason: `verdict_${verdict.kind}`,
        render: 'text',
        shouldRender: false,
        htmlEligible: false,
        secondary: null,
        secondaryLabel: null,
        verdict: verdict.kind,
        rationale: `${meta.rationale}: 不做美化视图，直接指向错误或锚点失配`,
      };
    }
  }
}

/**
 * Select the smallest visual vocabulary that fits a W2M result.
 *
 * @param {unknown} input A canonical result object, or its JSON string.
 * @param {{enabled?:boolean, forcedType?:string, maxMarkdownChars?:number}} [options]
 * @returns {{type:string,label:string,reason:string,title:string,summary:string,markdown:string,render:string,shouldRender:boolean,htmlEligible:boolean}}
 */
export function selectShowMe(input, options = {}) {
  const enabled = options.enabled !== false;
  if (!enabled) {
    const empty = textSummary({});
    return {
      ...empty,
      type: 'text_summary',
      label: TYPE_LABEL.text_summary,
      reason: 'disabled',
      render: 'text',
      shouldRender: false,
      htmlEligible: false,
    };
  }

  const parsed = parseSource(input);
  if (parsed.ok !== true) {
    const empty = textSummary({});
    return {
      ...empty,
      type: 'text_summary',
      label: TYPE_LABEL.text_summary,
      reason: parsed.reason,
      render: 'text',
      shouldRender: false,
      htmlEligible: false,
    };
  }

  const value = parsed.value;
  const state = String(value.state ?? '');
  if (value.ok === false || state === 'failed' || state === 'unverifiable') {
    const empty = textSummary({});
    return {
      ...empty,
      type: 'text_summary',
      label: TYPE_LABEL.text_summary,
      reason: 'failed_result',
      render: 'text',
      shouldRender: false,
      htmlEligible: false,
      secondary: null,
      secondaryLabel: null,
      verdict: resolveFleetVerdict(value)?.kind ?? null,
      rationale: 'hard failure: 不做美化视图',
    };
  }
  const forced = normalizeType(options.forcedType ?? value.show_me?.type ?? value.visual_hint);
  if (forced === 'text_summary') {
    const empty = textSummary({});
    return {
      ...empty,
      type: 'text_summary',
      label: TYPE_LABEL.text_summary,
      reason: 'forced_text_summary',
      render: 'text',
      shouldRender: false,
      htmlEligible: false,
      secondary: null,
      secondaryLabel: null,
      verdict: resolveFleetVerdict(value)?.kind ?? null,
      rationale: 'explicit type override: text_summary',
    };
  }
  if (forced !== null) {
    return finalize(
      makeSelection(forced, 'forced_type', value, {
        verdict: resolveFleetVerdict(value)?.kind ?? null,
        rationale: `explicit type override: ${forced}`,
      }),
      options,
    );
  }

  // First priority: the fleet verdict decides what the result *means* before the topic shape does.
  const fleetVerdict = resolveFleetVerdict(value);
  if (fleetVerdict !== null) {
    return finalize(selectForVerdict(fleetVerdict, value), options);
  }

  // A task-level `partial` without a gate verdict keeps the old safe behaviour: no decoration.
  if (state === 'partial' || state === 'failed' || state === 'unverifiable') {
    const empty = textSummary({});
    return {
      ...empty,
      type: 'text_summary',
      label: TYPE_LABEL.text_summary,
      reason: 'failed_result',
      render: 'text',
      shouldRender: false,
      htmlEligible: false,
      secondary: null,
      secondaryLabel: null,
      verdict: null,
      rationale: 'task state is not renderable as a verdict',
    };
  }

  if (looksLikeScore(value))
    return finalize(makeSelection('score_matrix', 'ranking_present', value), options);
  if (looksLikeSequence(value))
    return finalize(makeSelection('mermaid_sequence', 'multi_machine_sequence', value), options);
  if (looksLikeFlowchart(value))
    return finalize(makeSelection('mermaid_flowchart', 'state_transitions_present', value), options);
  if (looksLikeFleet(value))
    return finalize(makeSelection('fleet_status', 'fleet_rows_present', value), options);
  if (looksLikeTree(value)) return finalize(makeSelection('call_tree', 'task_tree_present', value), options);
  if (looksLikeComponentDiff(value))
    return finalize(makeSelection('component_tree_diff', 'component_changes_present', value), options);
  if (looksLikeComponentTree(value))
    return finalize(makeSelection('component_tree', 'component_structure_present', value), options);
  if (looksLikeFileDiff(value))
    return finalize(makeSelection('file_tree_diff', 'file_changes_present', value), options);
  if (looksLikeFileTree(value))
    return finalize(makeSelection('file_tree', 'file_paths_present', value), options);
  if (looksLikePseudocode(value))
    return finalize(makeSelection('pseudocode', 'algorithm_or_steps_present', value), options);
  if (arrayValue(value.differences).length > 0 || arrayValue(value.diff).length > 0) {
    return finalize(makeSelection('diff', 'differences_present', value), options);
  }
  if (looksLikeCodeBlock(value))
    return finalize(makeSelection('code_block', 'replacement_content_present', value), options);
  if (looksLikeInfographic(value))
    return finalize(makeSelection('html_infographic', 'dense_text_result', value), options);

  const summary = textSummary(value);
  return {
    ...summary,
    type: 'text_summary',
    label: TYPE_LABEL.text_summary,
    reason: 'no_visual_structure',
    render: 'text',
    shouldRender: false,
    htmlEligible: false,
    secondary: null,
    secondaryLabel: null,
    verdict: null,
    rationale: 'no recognisable structure: 不画图',
  };
}

function finalize(selection, options) {
  const max = Number.isFinite(options.maxMarkdownChars)
    ? Number(options.maxMarkdownChars)
    : DEFAULT_LIMITS.maxMarkdownChars;
  return {
    ...selection,
    markdown: clip(selection.markdown, max),
  };
}

/** A JSON-safe slice for `presentationMeta`; no raw result and no credential-shaped fields. */
export function publicSelection(selection) {
  return {
    type: selection.type,
    label: selection.label,
    reason: selection.reason,
    title: clip(selection.title, 160),
    summary: clip(selection.summary, 300),
    markdown: selection.shouldRender ? clip(selection.markdown, 20_000) : '',
    render: selection.render,
    secondary: selection.secondary ?? null,
    secondary_label: selection.secondaryLabel ?? null,
    verdict: selection.verdict ?? null,
    rationale: clip(selection.rationale ?? '', 300),
  };
}

/**
 * Render one explicit view type. This is the renderer entry the dispatcher and the HTML writer
 * share, so a forced view and an automatically selected view go through the same code path.
 *
 * @param {string} type
 * @param {unknown} input
 * @param {{maxMarkdownChars?:number}} [options]
 */
export function renderShowMeView(type, input, options = {}) {
  const normalized = normalizeType(type);
  if (normalized === null) return null;
  const parsed = parseSource(input);
  if (parsed.ok !== true) return null;
  return finalize(
    makeSelection(normalized, 'explicit_render', parsed.value, {
      verdict: resolveFleetVerdict(parsed.value)?.kind ?? null,
      rationale: `explicit render: ${normalized}`,
    }),
    options,
  );
}

/**
 * Build a self-contained HTML artifact. No CDN, no script, no remote font, no network call.
 *
 * @param {ReturnType<typeof selectShowMe>} selection
 * @param {unknown} source
 * @returns {{html:string, bytes:number}}
 */
export function buildShowMeHtml(selection, source) {
  const parsed = parseSource(source);
  const value = parsed.ok === true ? parsed.value : {};
  const title = escapeHtml(selection.title || 'ShowMe');
  const body = htmlBody(selection.type, value, selection);
  const generated = stringValue(value.generated_at);
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
:root{color-scheme:dark;--bg:#0b0f17;--panel:#111827;--line:#263244;--text:#e6edf3;--muted:#9aa7b8;--accent:#7ee787;--warn:#f2cc60;--bad:#ff7b72}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
main{max-width:1100px;margin:0 auto;padding:28px 22px 40px}
header{border-bottom:1px solid var(--line);padding-bottom:16px;margin-bottom:20px}
h1{font-size:20px;line-height:1.35;margin:0 0 8px}
.meta{color:var(--muted);display:flex;flex-wrap:wrap;gap:8px 18px;font-size:12px}
.badge{display:inline-block;border:1px solid var(--line);border-radius:999px;padding:2px 10px;color:var(--accent)}
.summary{color:var(--muted);margin:12px 0 0}
table{width:100%;border-collapse:collapse;background:var(--panel);border:1px solid var(--line);border-radius:10px;overflow:hidden}
th,td{padding:10px 12px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top;font-size:13px}
th{color:var(--muted);font-weight:600;background:#0f1622}
tr:last-child td{border-bottom:0}
td.num{white-space:nowrap;font-variant-numeric:tabular-nums}
.bar{display:inline-block;color:var(--accent);letter-spacing:1px}
.win{color:var(--accent);font-weight:700}
pre{margin:0;padding:16px;background:var(--panel);border:1px solid var(--line);border-radius:10px;overflow:auto;white-space:pre-wrap;word-break:break-word;font:12px/1.55 ui-monospace,SFMono-Regular,Consolas,monospace}
.diff .add{color:var(--accent)}.diff .del{color:var(--bad)}.diff .mark{color:var(--warn)}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px}
.card b{display:block;color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.08em;margin-bottom:6px}
.card span{font-size:18px;word-break:break-all}
footer{margin-top:22px;padding-top:14px;border-top:1px solid var(--line);color:var(--muted);font-size:11px}
@media (max-width:640px){main{padding:18px 12px}th,td{padding:8px}table{display:block;overflow-x:auto}}
</style>
</head>
<body><main>
<header>
<h1>${title}</h1>
<div class="meta"><span class="badge">${escapeHtml(selection.label)}</span><span>${escapeHtml(selection.reason)}</span>${generated === '' ? '' : `<span>${escapeHtml(generated)}</span>`}</div>
<p class="summary">${escapeHtml(selection.summary)}</p>
</header>
${body}
<footer>ShowMe · result-driven visualization for W2M · vocabulary adapted from HumanLayer skills (MIT)</footer>
</main></body></html>`;
  return { html, bytes: bytesOf(html) };
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function htmlTable(headers, rows, numericColumns = []) {
  return `<table><thead><tr>${headers.map((header) => `<th>${escapeHtml(header)}</th>`).join('')}</tr></thead><tbody>${rows
    .map(
      (row) =>
        `<tr>${row.map((cell, index) => `<td${numericColumns.includes(index) ? ' class="num"' : ''}>${cell}</td>`).join('')}</tr>`,
    )
    .join('')}</tbody></table>`;
}

function htmlBody(type, value, selection) {
  if (type === 'fleet_status') {
    const rows = fleetRows(value);
    if (rows.length === 0) return `<pre>${escapeHtml(selection.markdown)}</pre>`;
    return htmlTable(
      ['机器', '状态', '退出码', '传输', '字节', 'SHA-256'],
      rows.map((row) => [
        escapeHtml(row.label),
        escapeHtml(row.status),
        escapeHtml(row.exit_code),
        escapeHtml(row.transport),
        escapeHtml(row.bytes ?? '—'),
        `<code>${escapeHtml(row.sha === '' ? '—' : shortId(row.sha, 16))}</code>`,
      ]),
      [2, 4],
    );
  }
  if (type === 'score_matrix') {
    const rows = scoreRanking(value) ?? [];
    if (rows.length === 0) return `<pre>${escapeHtml(selection.markdown)}</pre>`;
    const winner =
      stringValue(value.tally?.tally?.winner_proposal_id) || stringValue(value.winner_proposal_id);
    const htmlRows = rows.map((row, index) => {
      const item = isPlainObject(row) ? row : {};
      const proposal = stringValue(item.proposal_id) || `proposal-${index + 1}`;
      const label =
        stringValue(item.machine_name) ||
        (stringValue(item.machine_id) === '' ? shortId(proposal, 18) : shortId(item.machine_id, 18));
      const average = Number.isFinite(Number(item.average)) ? Number(item.average) : Number(item.sum ?? 0);
      const width = Math.max(0, Math.min(100, Math.round(average)));
      const win = winner !== '' && proposal === winner;
      return [
        `<span class="${win ? 'win' : ''}">${win ? '★' : index + 1}</span>`,
        `<code>${escapeHtml(proposal)}</code>`,
        escapeHtml(label),
        escapeHtml(item.sum ?? item.score ?? '—'),
        escapeHtml(item.average ?? item.weighted_score ?? '—'),
        `<span class="bar">${'█'.repeat(Math.round(width / 10))}${'░'.repeat(10 - Math.round(width / 10))}</span>`,
      ];
    });
    return htmlTable(['#', 'proposal', '机器', '总分', '均分', '强度'], htmlRows, [3, 4]);
  }
  if (type === 'diff') {
    if (groupProposalsByPlatform(value).length > 0) {
      return `<pre class="diff">${escapeHtml(selection.markdown)}</pre>`;
    }
    const lines = diffLines(value);
    return `<pre class="diff">${lines.map((line) => `<span class="${line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'mark'}">${escapeHtml(line)}</span>`).join('\n')}</pre>`;
  }
  if (type === 'file_tree_diff') {
    const entries = arrayValue(value.files ?? value.changed_files ?? value.file_changes);
    const lines = entries.slice(0, 200).map((entry) => {
      if (typeof entry === 'string') return `+ ${entry}`;
      if (!isPlainObject(entry)) return `! ${clip(JSON.stringify(entry), 300)}`;
      const path = stringValue(entry.path) || stringValue(entry.file) || stringValue(entry.name) || 'file';
      const status = stringValue(entry.status) || 'changed';
      return `${status === 'deleted' ? '-' : status === 'added' ? '+' : '!'} ${path} [${status}]`;
    });
    return `<pre class="diff">${lines.map((line) => `<span class="${line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'mark'}">${escapeHtml(line)}</span>`).join('\n')}</pre>`;
  }
  if (type === 'component_tree_diff') {
    return `<pre class="diff">${escapeHtml(selection.markdown)}</pre>`;
  }
  if (
    type === 'call_tree' ||
    type === 'pseudocode' ||
    type === 'mermaid_sequence' ||
    type === 'mermaid_flowchart'
  ) {
    return `<pre>${escapeHtml(selection.markdown)}</pre>`;
  }
  if (type === 'html_infographic') {
    const rows = [];
    for (const key of [
      'task_id',
      'round_id',
      'state',
      'verdict',
      'ok',
      'complete',
      'winner_proposal_id',
      'final_sha256',
      'generated_at',
    ]) {
      const found = value[key] ?? value.tally?.tally?.[key];
      if (found !== undefined && found !== null && typeof found !== 'object') rows.push([key, found]);
    }
    if (rows.length > 0) {
      return `<div class="cards">${rows.map(([key, val]) => `<div class="card"><b>${escapeHtml(key)}</b><span>${escapeHtml(shortId(val, 80))}</span></div>`).join('')}</div>`;
    }
    return `<pre>${escapeHtml(selection.markdown)}</pre>`;
  }
  return `<pre>${escapeHtml(selection.markdown)}</pre>`;
}

/**
 * The shared `jsonOutput` used by W2M tools, extended with automatic UI presentation.
 *
 * The model still receives the canonical JSON string. Only the UI-facing `presentResult` is
 * replaced, which is why this can be enabled without changing any tool's answer shape.
 *
 * @param {unknown} rawShowMe
 */
export function createJsonOutput(rawShowMe) {
  const config = normalizeShowMeConfig(rawShowMe);
  return {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: value }],
    presentationMeta(_args, value) {
      if (!config.enabled) return { show_me: null };
      const selection = selectShowMe(value, { enabled: true, maxMarkdownChars: config.maxMarkdownChars });
      return { show_me: selection.shouldRender ? publicSelection(selection) : null };
    },
    presentResult(_args, result) {
      const selection = result?.meta?.show_me;
      if (!isPlainObject(selection) || typeof selection.markdown !== 'string' || selection.markdown === '')
        return undefined;
      return {
        card: 'generic',
        title: `${selection.title || 'ShowMe'} · ${selection.label || selection.type || 'visual'}`,
        content: [{ type: 'text', text: selection.markdown }],
      };
    },
  };
}

/**
 * Output contract for the `w2m_show_me` tool itself: its JSON contains the already-selected
 * markdown, so the card can show it without re-classifying a nested envelope.
 */
export function createShowMeToolOutput(rawShowMe) {
  const config = normalizeShowMeConfig(rawShowMe);
  return {
    ...createJsonOutput({ ...config, enabled: false }),
    presentationMeta(_args, value) {
      let parsed;
      try {
        parsed = typeof value === 'string' ? JSON.parse(value) : value;
      } catch {
        return { show_me: null };
      }
      if (
        !isPlainObject(parsed) ||
        parsed.ok !== true ||
        typeof parsed.markdown !== 'string' ||
        parsed.markdown === ''
      )
        return { show_me: null };
      return {
        show_me: {
          type: parsed.visual_type,
          label: parsed.visual_label || parsed.visual_type,
          title: parsed.title || 'ShowMe',
          summary: parsed.summary || '',
          markdown: parsed.markdown,
          render: parsed.render || 'markdown',
          secondary: parsed.secondary ?? null,
          secondary_label: parsed.secondary_label ?? null,
          verdict: parsed.verdict ?? null,
          rationale: parsed.rationale ?? '',
        },
      };
    },
    presentResult(_args, result) {
      const selection = result?.meta?.show_me;
      if (!isPlainObject(selection) || typeof selection.markdown !== 'string' || selection.markdown === '')
        return undefined;
      return {
        card: 'generic',
        title: `${selection.title || 'ShowMe'} · ${selection.label || selection.type || 'visual'}`,
        content: [{ type: 'text', text: selection.markdown }],
      };
    },
  };
}
