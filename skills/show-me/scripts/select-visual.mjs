#!/usr/bin/env node
/**
 * Standalone adapter for the ShowMe skill.
 *
 * The DSH tool `w2m_show_me` is the primary path. This script is the fallback for an agent that has
 * the repository on disk but not the W2M tool mounted: it reads one result JSON, runs the same pure
 * selector, optionally writes the same self-contained HTML, and prints a small selection envelope.
 *
 * Usage:
 *   node skills/show-me/scripts/select-visual.mjs --result result.json [--out view.html] [--kind score_matrix]
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { buildShowMeHtml, selectShowMe } from '../../../src/plugin/show-me.mjs';

function arg(name, fallback = '') {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : (process.argv[index + 1] ?? fallback);
}

const resultPath = arg('result');
if (resultPath === '') {
  process.stderr.write(
    'usage: node skills/show-me/scripts/select-visual.mjs --result result.json [--out view.html] [--kind score_matrix]\n',
  );
  process.exit(2);
}

const source = JSON.parse(readFileSync(resultPath, 'utf8'));
const selection = selectShowMe(source, {
  enabled: true,
  forcedType: arg('kind') || undefined,
  maxMarkdownChars: Number(arg('max-markdown-chars', '20000')),
});

if (!selection.shouldRender) {
  process.stdout.write(
    JSON.stringify(
      {
        ok: false,
        code: 'SHOW_ME_NO_VISUAL',
        visual_type: selection.type,
        reason: selection.reason,
        summary: selection.summary,
        verdict: selection.verdict ?? null,
        rationale: selection.rationale ?? '',
      },
      null,
      2,
    ) + '\n',
  );
  process.exit(0);
}

const out = arg('out');
let htmlPath = null;
if (out !== '') {
  const built = buildShowMeHtml(selection, source);
  mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  writeFileSync(path.resolve(out), built.html, 'utf8');
  htmlPath = path.resolve(out);
}

process.stdout.write(
  JSON.stringify(
    {
      ok: true,
      visual_type: selection.type,
      visual_label: selection.label,
      reason: selection.reason,
      title: selection.title,
      summary: selection.summary,
      markdown: selection.markdown,
      render: selection.render,
      verdict: selection.verdict ?? null,
      secondary: selection.secondary ?? null,
      secondary_label: selection.secondaryLabel ?? null,
      rationale: selection.rationale ?? '',
      ...(htmlPath === null ? {} : { html_path: htmlPath }),
    },
    null,
    2,
  ) + '\n',
);
