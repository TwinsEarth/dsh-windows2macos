/**
 * Whole-document three-way blend for fleet-joint.
 *
 * The patch path (`merge-engine.mjs`) applies per-module git patches. This module is the other
 * granularity: it takes one base document and N candidate documents, and produces one full text
 * plus an explicit conflict list. It never guesses a conflict away:
 *
 *   - a change made by exactly one candidate is taken as-is;
 *   - the same change made by several candidates is taken once;
 *   - different changes over the same base range become a conflict, reported by base range and
 *     candidate id, and either fail-closed (`conflictPolicy: 'fail'`) or rendered with markers
 *     (`conflictPolicy: 'markers'`).
 *
 * `resolveDocumentConflicts` applies operator/user resolutions by conflict id. Only after every
 * conflict has a resolution does the result become `complete: true`.
 *
 * The implementation is line-based and deterministic. It is deliberately small: a full text
 * merge is not a patch engine, and the failure mode that matters is saying "conflict" instead of
 * silently choosing one candidate's words.
 */

const splitLines = (text) => {
  const normalized = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  if (normalized === '') return [];
  const lines = normalized.split('\n');
  // A trailing newline is a property of the document, not an empty final line.
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
};

const joinLines = (lines, trailingNewline) =>
  lines.length === 0 ? '' : lines.join('\n') + (trailingNewline ? '\n' : '');

/** Longest-common-subsequence table for two line arrays. */
function lcsTable(a, b) {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const table = Array.from({ length: rows }, () => new Uint32Array(cols));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  return table;
}

/**
 * One variant's changes against the base, as half-open base ranges with replacement lines.
 *
 * @returns {Array<{base_start:number, base_end:number, lines:string[]}>}
 */
function changesAgainstBase(baseLines, variantLines) {
  const table = lcsTable(baseLines, variantLines);
  const changes = [];
  let i = 0;
  let j = 0;
  let open = null;
  const flush = () => {
    if (open !== null) {
      changes.push(open);
      open = null;
    }
  };
  while (i < baseLines.length || j < variantLines.length) {
    if (i < baseLines.length && j < variantLines.length && baseLines[i] === variantLines[j]) {
      flush();
      i += 1;
      j += 1;
    } else if (j < variantLines.length && (i >= baseLines.length || table[i][j + 1] >= table[i + 1][j])) {
      if (open === null) open = { base_start: i, base_end: i, lines: [] };
      open.lines.push(variantLines[j]);
      j += 1;
    } else {
      if (open === null) open = { base_start: i, base_end: i, lines: [] };
      open.base_end = i + 1;
      i += 1;
    }
  }
  flush();
  return changes;
}

const sameLines = (a, b) => a.length === b.length && a.every((line, index) => line === b[index]);

/**
 * Per-line merge for the common case where every replacement hunk has exactly one line
 * replacement per base line. This is stricter than the cluster fallback: two changes that
 * merely touch the same multi-line hunk (A changes ALPHA+BETA, B changes BETA+GAMMA) conflict
 * only on BETA, and ALPHA-A / GAMMA-B survive the resolution. The cluster fallback below is
 * still used when a hunk inserts or deletes lines, where per-line slicing would be ambiguous.
 */
function blendPerLine({ baseLines, changesByVariant, variantIds, trailingNewline, policy }) {
  const perLine = new Map();
  const insertions = new Map();
  const add = (map, key, id, lines) => {
    const entry = map.get(key) ?? new Map();
    const current = entry.get(id) ?? [];
    entry.set(id, current.concat(lines));
    map.set(key, entry);
  };
  for (const { id, changes } of changesByVariant) {
    for (const change of changes) {
      if (change.base_start === change.base_end) {
        add(insertions, change.base_start, id, change.lines);
      } else {
        for (let offset = 0; offset < change.lines.length; offset += 1) {
          add(perLine, change.base_start + offset, id, [change.lines[offset]]);
        }
      }
    }
  }

  const blocks = [];
  const conflicts = [];
  const pushSame = (line) => {
    const last = blocks[blocks.length - 1];
    if (last?.kind === 'same') last.lines.push(line);
    else blocks.push({ kind: 'same', lines: [line] });
  };
  const pushChange = (lines, baseStart, baseEnd, ids) => {
    blocks.push({ kind: 'change', base_start: baseStart, base_end: baseEnd, variants: ids, lines });
  };
  const pushConflict = (baseStart, baseEnd, base, entries) => {
    const id = 'cf_' + String(conflicts.length + 1).padStart(4, '0');
    const variants = [...entries.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([variantId, lines]) => ({ id: variantId, lines }));
    const conflict = { id, base_start: baseStart, base_end: baseEnd, base, variants };
    conflicts.push(conflict);
    blocks.push({ kind: 'conflict', conflict_id: id, conflict });
  };

  for (let pos = 0; pos <= baseLines.length; pos += 1) {
    const inserted = insertions.get(pos);
    if (inserted !== undefined) {
      const values = [...inserted.entries()];
      const common = values.every(([, lines]) => sameLines(lines, values[0][1]));
      if (common)
        pushChange(
          values[0][1],
          pos,
          pos,
          values.map(([id]) => id),
        );
      else pushConflict(pos, pos, [], inserted);
    }
    if (pos === baseLines.length) break;
    const edited = perLine.get(pos);
    if (edited === undefined) {
      pushSame(baseLines[pos]);
      continue;
    }
    const values = [...edited.entries()];
    const common = values.every(([, lines]) => sameLines(lines, values[0][1]));
    if (common)
      pushChange(
        values[0][1],
        pos,
        pos + 1,
        values.map(([id]) => id),
      );
    else pushConflict(pos, pos + 1, [baseLines[pos]], edited);
  }

  const mergedText = joinLines(
    blocks.flatMap((block) => {
      if (block.kind === 'same' || block.kind === 'change') return block.lines;
      if (policy === 'markers') {
        return [
          `<<<<<<< base`,
          ...block.conflict.base,
          ...block.conflict.variants.flatMap((variant) => [`======= ${variant.id}`, ...variant.lines]),
          `>>>>>>>`,
        ];
      }
      return [
        `<<<<<<< CONFLICT ${block.conflict.id} (base ${block.conflict.base_start}-${block.conflict.base_end}) >>>>>>>`,
      ];
    }),
    trailingNewline,
  );

  if (conflicts.length > 0 && policy === 'fail') {
    return {
      ok: false,
      code: 'BLEND_CONFLICT',
      detail: { conflicts, blocks, partial_text: mergedText, variant_ids: variantIds },
    };
  }
  return {
    ok: true,
    merged_text: mergedText,
    complete: conflicts.length === 0,
    conflicts,
    blocks,
    variant_ids: variantIds,
  };
}

/**
 * Merge each variant's change list. Ranges that overlap are one cluster; inside a cluster the
 * replacement is common only if every variant that touched the range produced the same lines.
 */
function clusterChanges(changesByVariant, baseLength) {
  const all = [];
  for (const { id, changes } of changesByVariant) {
    for (const change of changes) all.push({ ...change, id });
  }
  all.sort((a, b) => a.base_start - b.base_start || a.base_end - b.base_end || (a.id < b.id ? -1 : 1));

  const clusters = [];
  for (const change of all) {
    const last = clusters[clusters.length - 1];
    const bothInsertionsAtSamePoint =
      last !== undefined &&
      change.base_start === last.base_end &&
      change.base_start === change.base_end &&
      last.base_start === last.base_end;
    if (last !== undefined && (change.base_start < last.base_end || bothInsertionsAtSamePoint)) {
      last.base_end = Math.max(last.base_end, change.base_end);
      last.changes.push(change);
    } else {
      clusters.push({ base_start: change.base_start, base_end: change.base_end, changes: [change] });
    }
  }
  // A cluster touching baseLength is valid; baseLength is not an index.
  return clusters.map((cluster) => {
    const variants = new Map();
    for (const change of cluster.changes) {
      const current = variants.get(change.id);
      if (current === undefined) variants.set(change.id, change.lines);
      else if (!sameLines(current, change.lines)) variants.set(change.id, current.concat(change.lines));
    }
    const values = [...variants.values()];
    const common = values.length > 0 && values.every((lines) => sameLines(lines, values[0]));
    return {
      base_start: cluster.base_start,
      base_end: Math.min(cluster.base_end, baseLength),
      variants,
      common,
      replacement: common ? values[0] : null,
    };
  });
}

/**
 * @param {{base?: string, variants?: Array<{id:string, text:string}>, conflictPolicy?: 'fail'|'markers'}} input
 * @returns {{
 *   ok: true,
 *   merged_text: string,
 *   complete: boolean,
 *   conflicts: Array<object>,
 *   blocks: Array<object>,
 *   variant_ids: string[],
 * } | {ok:false, code:string, detail?:object}}
 */
export function blendDocuments(input = {}) {
  if (typeof input.base !== 'string') return { ok: false, code: 'BLEND_BASE_REQUIRED' };
  const variants = Array.isArray(input.variants) ? input.variants : [];
  if (variants.length < 2) return { ok: false, code: 'BLEND_VARIANTS_REQUIRED' };
  const ids = new Set();
  for (const variant of variants) {
    if (typeof variant?.id !== 'string' || variant.id === '' || !('text' in variant)) {
      return { ok: false, code: 'BLEND_VARIANT_INVALID', detail: { variant } };
    }
    if (ids.has(variant.id))
      return { ok: false, code: 'BLEND_VARIANT_DUPLICATE', detail: { id: variant.id } };
    ids.add(variant.id);
  }
  const policy = input.conflictPolicy === 'markers' ? 'markers' : 'fail';
  const baseLines = splitLines(input.base);
  const trailingNewline = String(input.base).endsWith('\n');
  const variantLines = variants.map((variant) => ({ id: variant.id, lines: splitLines(variant.text) }));
  const changesByVariant = variantLines.map((variant) => ({
    id: variant.id,
    changes: changesAgainstBase(baseLines, variant.lines),
  }));
  const perLineCompatible = changesByVariant.every(({ changes }) =>
    changes.every(
      (change) =>
        change.base_start === change.base_end || change.lines.length === change.base_end - change.base_start,
    ),
  );
  if (perLineCompatible) {
    return blendPerLine({
      baseLines,
      changesByVariant,
      variantIds: [...ids],
      trailingNewline,
      policy,
    });
  }
  const clusters = clusterChanges(changesByVariant, baseLines.length);

  const blocks = [];
  const conflicts = [];
  let cursor = 0;
  for (const cluster of clusters) {
    if (cluster.base_start > cursor) {
      blocks.push({ kind: 'same', lines: baseLines.slice(cursor, cluster.base_start) });
    }
    if (cluster.common) {
      blocks.push({
        kind: 'change',
        base_start: cluster.base_start,
        base_end: cluster.base_end,
        variants: [...cluster.variants.keys()],
        lines: cluster.replacement,
      });
    } else {
      const conflict = {
        id: 'cf_' + String(conflicts.length + 1).padStart(4, '0'),
        base_start: cluster.base_start,
        base_end: cluster.base_end,
        base: baseLines.slice(cluster.base_start, cluster.base_end),
        variants: [...cluster.variants.entries()].map(([id, lines]) => ({ id, lines })),
      };
      conflicts.push(conflict);
      blocks.push({ kind: 'conflict', conflict_id: conflict.id, conflict });
    }
    cursor = cluster.base_end;
  }
  if (cursor < baseLines.length) blocks.push({ kind: 'same', lines: baseLines.slice(cursor) });

  const trailing = trailingNewline || variants.some((variant) => String(variant.text).endsWith('\n'));
  const mergedText = joinLines(
    blocks.flatMap((block) => {
      if (block.kind === 'same' || block.kind === 'change') return block.lines;
      if (policy === 'markers') {
        return [
          `<<<<<<< base`,
          ...block.conflict.base,
          ...block.conflict.variants.flatMap((variant) => [`======= ${variant.id}`, ...variant.lines]),
          `>>>>>>>`,
        ];
      }
      // Fail-closed output still names the base range; it never silently picks a variant.
      return [
        `<<<<<<< CONFLICT ${block.conflict.id} (base ${block.conflict.base_start}-${block.conflict.base_end}) >>>>>>>`,
      ];
    }),
    trailing,
  );

  if (conflicts.length > 0 && policy === 'fail') {
    return {
      ok: false,
      code: 'BLEND_CONFLICT',
      detail: { conflicts, blocks, partial_text: mergedText, variant_ids: [...ids] },
    };
  }
  return {
    ok: true,
    merged_text: mergedText,
    complete: conflicts.length === 0,
    conflicts,
    blocks,
    variant_ids: [...ids],
  };
}

/**
 * Apply explicit resolutions to every conflict. `resolutions` is `{ [conflict_id]: text }`, or
 * `{ [conflict_id]: { variant_id } }` to take one candidate's lines verbatim.
 *
 * Unresolved conflicts are a refusal, not a partial merge.
 */
export function resolveDocumentConflicts({ blend, resolutions = {} } = {}) {
  if (blend === null || typeof blend !== 'object' || !Array.isArray(blend.blocks)) {
    return { ok: false, code: 'BLEND_INVALID' };
  }
  const conflicts = Array.isArray(blend.conflicts) ? blend.conflicts : [];
  if (conflicts.length === 0) {
    return { ok: true, merged_text: blend.merged_text, complete: true, conflicts: [] };
  }
  const chosen = new Map();
  for (const conflict of conflicts) {
    const resolution = resolutions?.[conflict.id];
    if (typeof resolution === 'string') {
      chosen.set(conflict.id, splitLines(resolution));
      continue;
    }
    if (resolution !== null && typeof resolution === 'object' && typeof resolution.variant_id === 'string') {
      const variant = conflict.variants.find((entry) => entry.id === resolution.variant_id);
      if (variant === undefined) {
        return {
          ok: false,
          code: 'BLEND_RESOLUTION_UNKNOWN_VARIANT',
          detail: { conflict_id: conflict.id, variant_id: resolution.variant_id },
        };
      }
      chosen.set(conflict.id, variant.lines);
      continue;
    }
    return { ok: false, code: 'BLEND_CONFLICT_UNRESOLVED', detail: { conflict_id: conflict.id } };
  }
  const lines = blend.blocks.flatMap((block) => {
    if (block.kind === 'same' || block.kind === 'change') return block.lines;
    return chosen.get(block.conflict_id) ?? [];
  });
  const trailing = String(blend.merged_text ?? '').endsWith('\n');
  return {
    ok: true,
    merged_text: joinLines(lines, trailing),
    complete: true,
    conflicts: conflicts.map((conflict) => ({ id: conflict.id, resolved: true })),
  };
}
