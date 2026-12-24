/**
 * TeamAgent insights & cost: a token/cost ledger priced from a configurable public list-price
 * table, engineering metrics aggregated per SOP, and static HTML / SVG report export.
 */

import { TEAM_AGENT_CODE, fail, isPlainObject } from './shared.mjs';

export const DEFAULT_PRICE_TABLE = Object.freeze({
  default: { input: 3, output: 15 },
  'deepseek-chat': { input: 0.27, output: 1.1 },
  'deepseek-reasoner': { input: 0.55, output: 2.19 },
  'claude-sonnet-4': { input: 3, output: 15 },
  'gpt-5': { input: 1.25, output: 10 },
  'gemini-2.5-pro': { input: 1.25, output: 10 },
});

export function priceFor(model, table = DEFAULT_PRICE_TABLE) {
  if (typeof model === 'string' && model !== '' && table[model]) return table[model];
  return table.default ?? { input: 0, output: 0 };
}

export function computeRunCost(run, table = DEFAULT_PRICE_TABLE) {
  const tokens = run.totals?.tokens ?? { input: 0, output: 0 };
  const models = new Set(
    Object.values(run.roleSnapshots ?? {})
      .map((role) => role.model)
      .filter(Boolean),
  );
  const prices = models.size === 0 ? [priceFor('', table)] : [...models].map((model) => priceFor(model, table));
  const avgInput = prices.reduce((sum, price) => sum + price.input, 0) / prices.length;
  const avgOutput = prices.reduce((sum, price) => sum + price.output, 0) / prices.length;
  const costUsd = (tokens.input * avgInput + tokens.output * avgOutput) / 1_000_000;
  return { tokens: { input: tokens.input ?? 0, output: tokens.output ?? 0 }, costUsd: Math.round(costUsd * 1e6) / 1e6 };
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function createCostService({ store, engine, now = () => new Date().toISOString(), priceTable = DEFAULT_PRICE_TABLE } = {}) {
  if (!store) throw new TypeError('store is required');
  if (!engine) throw new TypeError('engine is required');
  const stamp = () => (typeof now === 'function' ? now() : new Date().toISOString());

  function table() {
    const stored = store.read('cost/prices.json');
    const merged = { ...DEFAULT_PRICE_TABLE, ...(priceTable ?? {}) };
    if (stored.ok && isPlainObject(stored.value)) Object.assign(merged, stored.value);
    return merged;
  }

  function setPrice(model, price) {
    if (typeof model !== 'string' || model.trim() === '') return fail(TEAM_AGENT_CODE.INPUT_INVALID, 'model is required');
    if (!isPlainObject(price) || !Number.isFinite(price.input) || !Number.isFinite(price.output)) {
      return fail(TEAM_AGENT_CODE.INPUT_INVALID, 'price must be { input, output } numbers (USD per 1M tokens)');
    }
    const stored = store.read('cost/prices.json');
    const current = stored.ok && isPlainObject(stored.value) ? stored.value : {};
    current[model] = { input: price.input, output: price.output };
    store.write('cost/prices.json', current);
    return { ok: true, model, price: current[model] };
  }

  async function ledger() {
    const listed = await engine.listRuns({});
    const prices = table();
    const entries = (listed.runs ?? []).map((summary) => {
      const loaded = store.read(`runs/${summary.id}.json`);
      const run = loaded.ok ? loaded.value : { totals: summary.totals, roleSnapshots: {} };
      const cost = computeRunCost(run, prices);
      return {
        runId: summary.id,
        title: summary.title,
        sopId: summary.sopId,
        sopVersion: summary.sopVersion,
        status: summary.status,
        tokens: cost.tokens,
        costUsd: cost.costUsd,
        executorCalls: run.totals?.executorCalls ?? 0,
        scriptCalls: run.totals?.scriptCalls ?? 0,
        durationMs: run.totals?.durationMs ?? 0,
        rollbacks: run.rollbackCount ?? 0,
        createdAt: run.createdAt ?? summary.createdAt,
      };
    });
    const totals = entries.reduce(
      (acc, entry) => {
        acc.runs += 1;
        acc.tokens.input += entry.tokens.input;
        acc.tokens.output += entry.tokens.output;
        acc.costUsd += entry.costUsd;
        acc.executorCalls += entry.executorCalls;
        acc.scriptCalls += entry.scriptCalls;
        acc.rollbacks += entry.rollbacks;
        return acc;
      },
      { runs: 0, tokens: { input: 0, output: 0 }, costUsd: 0, executorCalls: 0, scriptCalls: 0, rollbacks: 0 },
    );
    totals.costUsd = Math.round(totals.costUsd * 1e6) / 1e6;
    return { ok: true, entries, totals };
  }

  async function insights() {
    const book = await ledger();
    const bySopMap = new Map();
    const byStatus = {};
    for (const entry of book.entries) {
      byStatus[entry.status] = (byStatus[entry.status] ?? 0) + 1;
      const bucket = bySopMap.get(entry.sopId) ?? {
        sopId: entry.sopId,
        runs: 0,
        succeeded: 0,
        failed: 0,
        tokens: { input: 0, output: 0 },
        costUsd: 0,
        rollbacks: 0,
        durationMs: 0,
      };
      bucket.runs += 1;
      if (entry.status === 'succeeded') bucket.succeeded += 1;
      if (entry.status === 'failed') bucket.failed += 1;
      bucket.tokens.input += entry.tokens.input;
      bucket.tokens.output += entry.tokens.output;
      bucket.costUsd += entry.costUsd;
      bucket.rollbacks += entry.rollbacks;
      bucket.durationMs += entry.durationMs;
      bySopMap.set(entry.sopId, bucket);
    }
    const bySop = [...bySopMap.values()].map((bucket) => ({
      ...bucket,
      costUsd: Math.round(bucket.costUsd * 1e6) / 1e6,
      successRate: bucket.runs === 0 ? 0 : Math.round((bucket.succeeded / bucket.runs) * 100) / 100,
      avgDurationMs: bucket.runs === 0 ? 0 : Math.round(bucket.durationMs / bucket.runs),
    }));
    const succeeded = byStatus.succeeded ?? 0;
    const finished = succeeded + (byStatus.failed ?? 0);
    return {
      ok: true,
      totals: book.totals,
      byStatus,
      bySop,
      metrics: {
        successRate: finished === 0 ? 0 : Math.round((succeeded / finished) * 100) / 100,
        avgCostPerRunUsd: book.entries.length === 0 ? 0 : Math.round((book.totals.costUsd / book.entries.length) * 1e6) / 1e6,
        rollbackRate: book.entries.length === 0 ? 0 : Math.round((book.totals.rollbacks / book.entries.length) * 100) / 100,
      },
      generatedAt: stamp(),
    };
  }

  async function exportSvg() {
    const report = await insights();
    const rows = report.bySop;
    const width = 720;
    const rowHeight = 34;
    const height = Math.max(120, 70 + rows.length * rowHeight);
    const maxRuns = Math.max(1, ...rows.map((row) => row.runs));
    const bars = rows
      .map((row, index) => {
        const y = 50 + index * rowHeight;
        const barWidth = Math.round((row.runs / maxRuns) * 360);
        const okWidth = Math.round((row.succeeded / maxRuns) * 360);
        return [
          `<text x="16" y="${y + 14}" font-size="12" fill="#1f2937">${escapeHtml(row.sopId)}</text>`,
          `<rect x="170" y="${y}" width="${barWidth}" height="20" rx="4" fill="#cbd5e1"/>`,
          `<rect x="170" y="${y}" width="${okWidth}" height="20" rx="4" fill="#2563eb"/>`,
          `<text x="${180 + barWidth}" y="${y + 14}" font-size="11" fill="#475569">${row.runs} runs · ${Math.round(row.successRate * 100)}% · $${row.costUsd.toFixed(4)}</text>`,
        ].join('');
      })
      .join('');
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
      `<rect width="100%" height="100%" fill="#f8fafc"/>` +
      `<text x="16" y="28" font-size="16" font-weight="600" fill="#0f172a">TeamAgent SOP insights — ${escapeHtml(report.generatedAt)}</text>` +
      `${bars}` +
      `<text x="16" y="${height - 12}" font-size="11" fill="#64748b">runs=${report.totals.runs} · tokens=${report.totals.tokens.input + report.totals.tokens.output} · cost=$${report.totals.costUsd.toFixed(4)}</text>` +
      `</svg>`;
    return { ok: true, format: 'svg', svg, generatedAt: report.generatedAt };
  }

  async function exportHtml() {
    const report = await insights();
    const svg = await exportSvg();
    const rows = report.bySop
      .map(
        (row) =>
          `<tr><td>${escapeHtml(row.sopId)}</td><td>${row.runs}</td><td>${row.succeeded}</td><td>${row.failed}</td>` +
          `<td>${Math.round(row.successRate * 100)}%</td><td>${row.tokens.input + row.tokens.output}</td><td>$${row.costUsd.toFixed(4)}</td><td>${row.rollbacks}</td></tr>`,
      )
      .join('');
    const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>TeamAgent insights</title>
<style>body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:24px;color:#0f172a;background:#fff}h1{font-size:20px}table{border-collapse:collapse;margin:16px 0;width:100%}th,td{border:1px solid #e2e8f0;padding:6px 10px;font-size:13px;text-align:left}th{background:#f1f5f9}.cards{display:flex;gap:12px;flex-wrap:wrap}.card{border:1px solid #e2e8f0;border-radius:8px;padding:10px 14px;min-width:140px}.card b{display:block;font-size:18px}</style>
</head><body>
<h1>TeamAgent 洞察与成本报告</h1>
<p>生成时间：${escapeHtml(report.generatedAt)}</p>
<div class="cards">
<div class="card">运行总数<b>${report.totals.runs}</b></div>
<div class="card">成功率<b>${Math.round(report.metrics.successRate * 100)}%</b></div>
<div class="card">Token 总量<b>${report.totals.tokens.input + report.totals.tokens.output}</b></div>
<div class="card">总成本<b>$${report.totals.costUsd.toFixed(4)}</b></div>
<div class="card">回滚次数<b>${report.totals.rollbacks}</b></div>
</div>
<h2>按 SOP</h2>
<table><thead><tr><th>SOP</th><th>runs</th><th>succeeded</th><th>failed</th><th>成功率</th><th>tokens</th><th>成本</th><th>回滚</th></tr></thead><tbody>${rows || '<tr><td colspan="8">暂无运行记录</td></tr>'}</tbody></table>
<h2>图表</h2>
${svg.svg}
</body></html>`;
    const written = store.writeText('exports/insights.html', html);
    if (!written.ok) return written;
    store.writeText('exports/insights.svg', svg.svg);
    return {
      ok: true,
      format: 'html',
      html,
      path: store.path('exports/insights.html'),
      svgPath: store.path('exports/insights.svg'),
      generatedAt: report.generatedAt,
    };
  }

  return { ledger, insights, exportSvg, exportHtml, setPrice, table };
}