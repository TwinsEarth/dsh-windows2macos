/**
 * `w2m_show_me` — materialize a result-driven ShowMe view.
 *
 * The selector is deterministic (`../show-me.mjs`); this tool only resolves a source, writes an
 * optional self-contained HTML artifact under the W2M state directory, and returns the bounded
 * markdown. It never calls a model and never puts a token or a key into the answer.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { buildShowMeHtml, normalizeShowMeConfig, selectShowMe, SHOW_ME_TYPES } from '../show-me.mjs';
import { resolveShowMeTrigger, SHOW_ME_TRIGGERS } from '../show-me/dispatcher.mjs';
import { request, resolveToken, throwIfAborted, W2MError } from './shared.mjs';

const MAX_RESULT_BYTES = 16 * 1024 * 1024;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseResultJson(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new W2MError(
      'SHOW_ME_INPUT_INVALID',
      'SHOW_ME_INPUT_INVALID: result_json must be a non-empty JSON object',
    );
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new W2MError(
      'SHOW_ME_INPUT_INVALID',
      `SHOW_ME_INPUT_INVALID: result_json is not JSON (${error.message})`,
    );
  }
  if (!isObject(value)) {
    throw new W2MError(
      'SHOW_ME_INPUT_INVALID',
      'SHOW_ME_INPUT_INVALID: result_json must be a JSON object, not an array or scalar',
    );
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_RESULT_BYTES) {
    throw new W2MError(
      'SHOW_ME_INPUT_TOO_LARGE',
      `SHOW_ME_INPUT_TOO_LARGE: result_json exceeds ${MAX_RESULT_BYTES} bytes`,
    );
  }
  return value;
}

function safeId(value) {
  const text = String(value ?? '')
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 64);
  return text === '' ? 'result' : text;
}

function artifactDirFor(cfg, showMe) {
  if (typeof showMe.artifactDir === 'string' && showMe.artifactDir !== '') {
    return path.resolve(showMe.artifactDir);
  }
  const base =
    typeof cfg.stateDir === 'string' && cfg.stateDir !== '' ? cfg.stateDir : path.join(os.tmpdir(), 'w2m');
  return path.join(base, 'show-me');
}

async function taskResult(cfg, taskId, signal) {
  if (typeof cfg.rabbitUrl !== 'string' || cfg.rabbitUrl.trim() === '') {
    throw new W2MError('W2M_CONFIG', 'W2M_CONFIG: rabbitUrl is not set, so ShowMe cannot read a task result');
  }
  const token = await resolveToken(cfg);
  const response = await request({
    rabbitUrl: cfg.rabbitUrl,
    token,
    signal,
    pathname: `/v1/tasks/${encodeURIComponent(taskId)}/report`,
    query: { format: 'json' },
    maxBytes: MAX_RESULT_BYTES,
    accept: 'application/json',
  });
  if (!response.ok) {
    throw new W2MError(
      'W2M_RABBIT_REFUSED',
      `W2M_RABBIT_REFUSED: GET /v1/tasks/${taskId}/report?format=json returned HTTP ${response.status}${response.error ? ` (${response.error.code}: ${response.error.message})` : ''}; run w2m_wait first, or use result_json`,
      { hint: 'run w2m_wait first, or pass result_json from w2m_wait' },
    );
  }
  const body = response.json ?? response.text;
  if (isObject(body) && isObject(body.report)) return body.report;
  if (isObject(body)) return body;
  if (typeof body === 'string') {
    try {
      const parsed = JSON.parse(body);
      return isObject(parsed) ? parsed : { report: body };
    } catch {
      return { report: body };
    }
  }
  throw new W2MError(
    'SHOW_ME_INPUT_INVALID',
    'SHOW_ME_INPUT_INVALID: the relay returned no object for the task report',
  );
}

/**
 * Register the tool. `output` is `createShowMeToolOutput(showMe)`, supplied by the plugin entry so
 * the UI card and the selector share one configuration.
 */
export function registerShowMe(ctx, deps) {
  const { cfg, defineTool, output, fleetJointService = null } = deps;
  const showMe = normalizeShowMeConfig(cfg.showMe);

  ctx.tools.register(
    defineTool({
      name: 'w2m_show_me',
      description:
        'Render a W2M result as the smallest useful visual view. Deterministic: the result shape selects ' +
        'fleet status, score matrix, semantic diff, call/component/file tree, pseudocode, Mermaid, or a code block. ' +
        'A fleet verdict (consistent/divergent/divergent-platform/partial/failed/unverifiable) takes priority over ' +
        'the topic shape. The last-resort html_infographic view is selected only when concept density exceeds ' +
        'Mermaid; a local self-contained HTML artifact may also accompany any selected view when enabled. ' +
        'Read-only with respect to the fleet; never calls a model and never returns credentials.',
      parameters: {
        result_json: {
          type: 'string',
          description:
            'A JSON string containing the result object from w2m_wait/w2m_report/w2m_joint_status. Use this when the result is already in hand; task_id/round_id are the other sources.',
        },
        task_id: {
          type: 'string',
          description: 'Read the finished task report from the relay instead of passing result_json.',
        },
        round_id: {
          type: 'string',
          description: 'Read a local PlanA/PlanB round status instead of passing result_json.',
        },
        kind: {
          type: 'string',
          description: `Force one visual vocabulary. One of ${SHOW_ME_TYPES.join(', ')}. Default: auto.`,
        },
        format: {
          type: 'string',
          description: 'auto (markdown + HTML when enabled), markdown, or html. Default: auto.',
        },
        write_html: {
          type: 'boolean',
          description: 'Override the showMe.html setting for this call. Default: the plugin setting.',
        },
        trigger: {
          type: 'string',
          description:
            `Why ShowMe is running. One of ${SHOW_ME_TRIGGERS.join(', ')}. Default: result_driven. ` +
            'model_autonomous is rejected by design (disable-model-invocation). user_command renders locally and ' +
            'returns a fleet SKILL_INTENT to broadcast; fleet_intent renders from the local snapshot.',
        },
        origin_machine_id: {
          type: 'string',
          description:
            'The machine that originated a user_command trigger. Used only as the intent origin; never used for authorization.',
        },
      },
      output,
      presentCall: (args) => ({
        card: 'generic',
        title: 'w2m show-me ' + (args?.task_id ?? args?.round_id ?? 'result'),
        kind: 'read',
        rawInput: {
          task_id: args?.task_id,
          round_id: args?.round_id,
          kind: args?.kind,
          has_result_json: typeof args?.result_json === 'string' && args.result_json !== '',
        },
      }),
      async execute(args, exec) {
        throwIfAborted(exec?.signal);
        if (showMe.enabled !== true) {
          throw new W2MError(
            'SHOW_ME_DISABLED',
            'SHOW_ME_DISABLED: showMe.enabled is false; enable it before rendering',
          );
        }

        const trigger =
          typeof args?.trigger === 'string' && args.trigger.trim() !== ''
            ? args.trigger.trim()
            : 'result_driven';
        const originMachine =
          typeof args?.origin_machine_id === 'string' && args.origin_machine_id.trim() !== ''
            ? args.origin_machine_id.trim()
            : typeof cfg.machineId === 'string'
              ? cfg.machineId
              : '';
        const resolvedTrigger = resolveShowMeTrigger({ trigger, originMachine });
        if (!resolvedTrigger.ok) {
          throw new W2MError(
            resolvedTrigger.code,
            `${resolvedTrigger.code}: ${
              trigger === 'model_autonomous'
                ? 'ShowMe has disable-model-invocation: true; the model cannot trigger it on its own'
                : `unknown trigger ${JSON.stringify(trigger)}`
            }`,
          );
        }

        let source;
        let sourceName;
        const taskId = typeof args?.task_id === 'string' ? args.task_id.trim() : '';
        const roundId = typeof args?.round_id === 'string' ? args.round_id.trim() : '';

        if (typeof args?.result_json === 'string' && args.result_json.trim() !== '') {
          source = parseResultJson(args.result_json);
          sourceName = 'result_json';
        } else if (taskId !== '') {
          source = await taskResult(cfg, taskId, exec?.signal);
          sourceName = 'task_id';
        } else if (roundId !== '') {
          if (fleetJointService === null || typeof fleetJointService.status !== 'function') {
            throw new W2MError(
              'SHOW_ME_INPUT_REQUIRED',
              'SHOW_ME_INPUT_REQUIRED: this machine has no fleet-joint service; pass result_json or task_id',
            );
          }
          source = await fleetJointService.status({ roundId, includeFinal: true });
          sourceName = 'round_id';
        } else {
          throw new W2MError(
            'SHOW_ME_INPUT_REQUIRED',
            'SHOW_ME_INPUT_REQUIRED: pass result_json, task_id, or round_id',
          );
        }

        if (!isObject(source)) {
          throw new W2MError(
            'SHOW_ME_INPUT_INVALID',
            'SHOW_ME_INPUT_INVALID: the selected source is not an object',
          );
        }

        const forcedType =
          typeof args?.kind === 'string' && args.kind.trim() !== '' ? args.kind.trim() : undefined;
        if (forcedType !== undefined && forcedType !== 'html' && !SHOW_ME_TYPES.includes(forcedType)) {
          throw new W2MError(
            'SHOW_ME_INPUT_INVALID',
            `SHOW_ME_INPUT_INVALID: unknown kind ${JSON.stringify(forcedType)}`,
          );
        }
        const selection = selectShowMe(source, {
          enabled: true,
          forcedType,
          maxMarkdownChars: showMe.maxMarkdownChars,
        });

        const format = args?.format === 'markdown' || args?.format === 'html' ? args.format : 'auto';
        if (!selection.shouldRender) {
          return JSON.stringify(
            {
              ok: false,
              code: 'SHOW_ME_NO_VISUAL',
              visual_type: selection.type,
              visual_label: selection.label,
              reason: selection.reason,
              summary: selection.summary,
              verdict: selection.verdict ?? null,
              rationale: selection.rationale ?? '',
              trigger: resolvedTrigger.trigger,
              source: sourceName,
              message:
                selection.verdict === 'failed' || selection.verdict === 'unverifiable'
                  ? 'The fleet verdict is not renderable; read the error or anchor-mismatch pointer instead of a decorative view.'
                  : 'No recognised visual structure; keep the structured result instead of drawing a chart.',
            },
            null,
            2,
          );
        }

        const writeHtml =
          format === 'markdown'
            ? false
            : format === 'html'
              ? true
              : typeof args?.write_html === 'boolean'
                ? args.write_html
                : showMe.html;
        let htmlPath = null;
        let htmlSha = null;
        let htmlBytes = null;
        let htmlSkipped = null;

        if (writeHtml) {
          const built = buildShowMeHtml(selection, source);
          if (built.bytes > showMe.maxHtmlBytes) {
            htmlSkipped = 'SHOW_ME_HTML_BUDGET';
          } else {
            const basis = taskId || roundId || selection.title;
            const digest = createHash('sha256')
              .update(`${selection.type}\n${selection.markdown}`)
              .digest('hex')
              .slice(0, 8);
            const dir = artifactDirFor(cfg, showMe);
            const file = path.join(dir, `show-me-${safeId(basis)}-${digest}.html`);
            try {
              mkdirSync(dir, { recursive: true, mode: 0o700 });
              writeFileSync(file, built.html, { encoding: 'utf8', mode: 0o600 });
            } catch (error) {
              throw new W2MError('SHOW_ME_WRITE_FAILED', `SHOW_ME_WRITE_FAILED: ${error.message}`, {
                hint: `check the showMe artifact directory ${dir}`,
              });
            }
            htmlPath = file;
            htmlSha = createHash('sha256').update(built.html).digest('hex');
            htmlBytes = built.bytes;
          }
        }

        return JSON.stringify(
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
            trigger: resolvedTrigger.trigger,
            ...(resolvedTrigger.intent === null ? {} : { intent: resolvedTrigger.intent }),
            source: sourceName,
            ...(htmlPath === null
              ? {}
              : {
                  html_path: htmlPath,
                  html_url: pathToFileURL(htmlPath).href,
                  html_sha256: htmlSha,
                  html_bytes: htmlBytes,
                  html_scope: 'local',
                  html_cross_machine: 'data_plane_not_ready',
                }),
            ...(htmlSkipped === null ? {} : { html_skipped: htmlSkipped, html_budget: showMe.maxHtmlBytes }),
          },
          null,
          2,
        );
      },
    }),
  );
}
