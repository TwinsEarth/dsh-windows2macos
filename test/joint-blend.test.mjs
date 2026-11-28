import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { blendDocuments, resolveDocumentConflicts } from '../src/plugin/joint-dev/blend.mjs';

const base = ['alpha', 'beta', 'gamma', 'delta'].join('\n') + '\n';

describe('joint-dev whole-document blend', () => {
  it('takes non-overlapping whole-document edits and keeps document order', () => {
    const blended = blendDocuments({
      base,
      variants: [
        { id: 'tf', text: ['alpha', 'beta from TF', 'gamma', 'delta', 'epsilon'].join('\n') + '\n' },
        { id: 'hsd', text: ['alpha', 'beta', 'gamma from HSD', 'delta', 'epsilon'].join('\n') + '\n' },
      ],
    });
    assert.equal(blended.ok, true, JSON.stringify(blended));
    assert.equal(blended.complete, true);
    assert.equal(blended.conflicts.length, 0);
    assert.equal(
      blended.merged_text,
      ['alpha', 'beta from TF', 'gamma from HSD', 'delta', 'epsilon'].join('\n') + '\n',
    );
  });

  it('reports a same-line conflict and refuses to choose a candidate silently', () => {
    const blended = blendDocuments({
      base,
      variants: [
        { id: 'tf', text: ['alpha', 'beta from TF', 'gamma', 'delta'].join('\n') + '\n' },
        { id: 'im2a', text: ['alpha', 'beta from IM2A', 'gamma', 'delta'].join('\n') + '\n' },
      ],
    });
    assert.equal(blended.ok, false);
    assert.equal(blended.code, 'BLEND_CONFLICT');
    assert.equal(blended.detail.conflicts.length, 1);
    assert.deepEqual(blended.detail.conflicts[0].variants.map((entry) => entry.id).sort(), ['im2a', 'tf']);
    assert.match(blended.detail.partial_text, /CONFLICT cf_0001/);
  });

  it('resolves a conflict by taking one candidate verbatim', () => {
    const blended = blendDocuments({
      base,
      conflictPolicy: 'markers',
      variants: [
        { id: 'tf', text: ['alpha', 'beta from TF', 'gamma', 'delta'].join('\n') + '\n' },
        { id: 'im2a', text: ['alpha', 'beta from IM2A', 'gamma', 'delta'].join('\n') + '\n' },
      ],
    });
    assert.equal(blended.ok, true);
    assert.equal(blended.complete, false);
    assert.equal(blended.conflicts.length, 1);
    const conflictId = blended.conflicts[0].id;
    const resolved = resolveDocumentConflicts({
      blend: blended,
      resolutions: { [conflictId]: { variant_id: 'tf' } },
    });
    assert.equal(resolved.ok, true, JSON.stringify(resolved));
    assert.equal(resolved.complete, true);
    assert.equal(resolved.merged_text, ['alpha', 'beta from TF', 'gamma', 'delta'].join('\n') + '\n');
  });

  it('keeps independent edits when two hunks only touch at one conflicting line', () => {
    const doc = ['HEADER', 'ALPHA', 'BETA', 'GAMMA', 'FOOTER'].join('\n') + '\n';
    const blended = blendDocuments({
      base: doc,
      conflictPolicy: 'markers',
      variants: [
        { id: 'tf', text: ['HEADER', 'ALPHA-A', 'BETA-A', 'GAMMA', 'FOOTER'].join('\n') + '\n' },
        { id: 'im2a', text: ['HEADER', 'ALPHA', 'BETA-B', 'GAMMA-B', 'FOOTER'].join('\n') + '\n' },
      ],
    });
    assert.equal(blended.ok, true, JSON.stringify(blended));
    assert.equal(blended.complete, false);
    assert.equal(blended.conflicts.length, 1);
    assert.equal(blended.conflicts[0].id, 'cf_0001');
    assert.deepEqual(blended.conflicts[0].base, ['BETA']);
    const resolved = resolveDocumentConflicts({
      blend: blended,
      resolutions: { cf_0001: { variant_id: 'tf' } },
    });
    assert.equal(resolved.ok, true, JSON.stringify(resolved));
    assert.equal(
      resolved.merged_text,
      ['HEADER', 'ALPHA-A', 'BETA-A', 'GAMMA-B', 'FOOTER'].join('\n') + '\n',
    );
  });

  it('refuses a partial resolution instead of emitting an unresolved document', () => {
    const blended = blendDocuments({
      base,
      conflictPolicy: 'markers',
      variants: [
        { id: 'tf', text: ['alpha', 'beta from TF', 'gamma', 'delta'].join('\n') + '\n' },
        { id: 'im2a', text: ['alpha', 'beta from IM2A', 'gamma', 'delta'].join('\n') + '\n' },
      ],
    });
    const resolved = resolveDocumentConflicts({ blend: blended, resolutions: {} });
    assert.equal(resolved.ok, false);
    assert.equal(resolved.code, 'BLEND_CONFLICT_UNRESOLVED');
  });
});
