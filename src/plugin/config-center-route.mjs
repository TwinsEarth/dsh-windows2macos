/**
 * `/api/w2m/config-center` — the settings page's systematic parameter surface.
 *
 * GET  returns every declared row field with its effective value, default,
 *      source and bounds. Secrets come back as `{configured, expression}` and
 *      never as their value.
 * POST applies a validated patch to the profile's `cordis.patch.yml` through
 *      the line-preserving writer in `config-center-patch.mjs`, after a backup.
 *      Nothing is written unless every change validates.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_GROUPS, summarizeConfigGroups, validateConfigValue } from './config-center-schema.mjs';
import { parsePatchDocument, setConfigValue, setRowDisabled, writePatchFile } from './config-center-patch.mjs';

export const CONFIG_CENTER_ROUTE_PATH = '/api/w2m/config-center';
const NO_STORE = { 'cache-control': 'no-store' };
const MAX_BODY = 256 * 1024;

function profileFileOf(deps) {
  const dir = typeof deps.profileDir === 'function' ? deps.profileDir() : deps.profileDir;
  if (typeof dir !== 'string' || dir === '') return null;
  return join(dir, 'cordis.patch.yml');
}

function readText(file) {
  try {
    return { ok: true, text: readFileSync(file, 'utf8'), stat: statSync(file) };
  } catch (error) {
    return { ok: false, code: 'CONFIG_CENTER_UNREADABLE', error: error instanceof Error ? error.message : String(error) };
  }
}

/** Build the GET payload from the current document. */
export function describeConfigCenter(text, file) {
  const parsed = parsePatchDocument(text);
  const groups = CONFIG_GROUPS.map((group) => {
    const row = parsed.rows.find((candidate) => candidate.id === group.id) ?? null;
    const fields = group.fields.map((field) => {
      const present = row?.fields.get(field.key) ?? null;
      const secret = field.type === 'secret';
      const writable = field.writable !== false;
      return {
        key: field.key,
        label: field.label,
        type: field.type,
        default: field.default,
        min: field.min ?? null,
        max: field.max ?? null,
        values: field.values ?? null,
        note: field.note ?? null,
        danger: field.danger === true,
        writable,
        secret,
        row_present: row !== null,
        present: present !== null,
        source: present === null ? 'default' : 'row',
        complex: present?.complex === true,
        expression: present?.expression === true,
        value: secret ? null : (present?.complex === true ? null : (present?.value ?? field.default)),
        configured: secret ? (present !== null && present.value !== '' && present.value !== null) : false,
      };
    });
    return {
      id: group.id,
      title: group.title,
      note: group.note ?? null,
      present: row !== null,
      disabled: row?.disabled ?? group.defaultDisabled === true,
      fields,
    };
  });
  return {
    ok: true,
    path: file,
    updated_at: null,
    summary: summarizeConfigGroups(),
    groups,
  };
}

function jsonResponse(body, status = 200) {
  return Response.json(body, { status, headers: NO_STORE });
}

function fail(code, error, status = 400) {
  return jsonResponse({ ok: false, code, error }, status);
}

function readBody(request) {
  const length = Number(request?.headers?.['content-length'] ?? 0);
  if (Number.isFinite(length) && length > MAX_BODY) return null;
  return request.json().catch(() => null);
}

/** Validate one incoming change against the catalogue and the current row. */
function validateChange(change) {
  if (change === null || typeof change !== 'object' || Array.isArray(change)) return 'change must be an object';
  if (typeof change.row !== 'string' || change.row === '') return 'change.row is required';
  if (typeof change.key !== 'string' || change.key === '') return 'change.key is required';
  const group = CONFIG_GROUPS.find((candidate) => candidate.id === change.row);
  if (group === undefined) return `row "${change.row}" is not managed by this page`;
  const field = group.fields.find((candidate) => candidate.key === change.key);
  if (field === undefined) return `key "${change.key}" is not a field of "${change.row}"`;
  if (field.writable === false) return `"${change.row}.${change.key}" is read-only: ${field.note ?? 'no write path'}`;
  const problem = validateConfigValue(field, change.value);
  return problem === null ? null : `${change.row}.${change.key}: ${problem}`;
}

/**
 * @param {object} ctx Cordis context
 * @param {{profileDir?: string|(() => string|null)}} [deps]
 */
export function registerConfigCenterRoute(ctx, deps = {}) {
  const status = { mounted: false, reason: 'the host has no Connection service' };
  if (typeof ctx?.inject !== 'function') return status;
  ctx.inject(['connection'], (webCtx) => {
    const registry = webCtx?.connection?.fetch;
    if (registry === undefined || typeof registry.register !== 'function') {
      status.reason = 'the connection service carries no fetch registry';
      return;
    }
    registry.register({
      path: CONFIG_CENTER_ROUTE_PATH,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const file = profileFileOf(deps);
        if (file === null) return fail('CONFIG_CENTER_NO_PROFILE', 'no profile directory is known', 503);
        if (!existsSync(file)) return fail('CONFIG_CENTER_NO_PATCH', 'cordis.patch.yml is not present', 404);
        const read = readText(file);
        if (read.ok !== true) return fail(read.code, read.error, 500);

        if (request.method === 'GET') {
          const body = describeConfigCenter(read.text, file);
          body.updated_at = read.stat.mtime.toISOString();
          return jsonResponse(body);
        }

        const body = await readBody(request);
        if (body === null) return fail('CONFIG_CENTER_BAD_BODY', 'send a JSON object under 256 KiB');
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          return fail('CONFIG_CENTER_BAD_BODY', 'send a JSON object');
        }
        const action = body.action;
        if (action !== 'save' && action !== 'reset' && action !== 'toggle') {
          return fail('CONFIG_CENTER_BAD_ACTION', 'action must be save, reset or toggle');
        }

        let nextText = read.text;
        const changed = [];
        if (action === 'toggle') {
          if (typeof body.row !== 'string' || body.row === '') return fail('CONFIG_CENTER_BAD_ROW', 'row is required');
          if (typeof body.disabled !== 'boolean') return fail('CONFIG_CENTER_BAD_VALUE', 'disabled must be true or false');
          const group = CONFIG_GROUPS.find((candidate) => candidate.id === body.row);
          if (group === undefined) return fail('CONFIG_CENTER_BAD_ROW', `row "${body.row}" is not managed by this page`);
          try {
            nextText = setRowDisabled(nextText, body.row, body.disabled);
          } catch (error) {
            return fail(error.code ?? 'CONFIG_CENTER_WRITE_FAILED', error.message, 409);
          }
          changed.push({ row: body.row, key: 'disabled', value: body.disabled });
        } else {
          const changes = [];
          if (action === 'save') {
            if (!Array.isArray(body.changes) || body.changes.length === 0) {
              return fail('CONFIG_CENTER_NO_CHANGES', 'changes must be a non-empty array');
            }
            if (body.changes.length > 200) return fail('CONFIG_CENTER_TOO_MANY', 'at most 200 changes per request');
            changes.push(...body.changes);
          } else {
            if (!Array.isArray(body.rows) || body.rows.length === 0) {
              return fail('CONFIG_CENTER_NO_ROWS', 'rows must be a non-empty array');
            }
            const parsed = parsePatchDocument(read.text);
            for (const rowId of body.rows) {
              const group = CONFIG_GROUPS.find((candidate) => candidate.id === rowId);
              const row = parsed.rows.find((candidate) => candidate.id === rowId);
              if (group === undefined || row === undefined) return fail('CONFIG_CENTER_BAD_ROW', `row "${rowId}" is not in this profile patch`);
              for (const field of group.fields) {
                if (field.writable === false || field.type === 'secret') continue;
                if (!row.fields.has(field.key)) continue;
                changes.push({ row: rowId, key: field.key, value: field.default });
              }
            }
            if (changes.length === 0) return fail('CONFIG_CENTER_NO_CHANGES', 'nothing to reset in the selected rows');
          }

          const seen = new Set();
          for (const change of changes) {
            const key = `${change?.row}.${change?.key}`;
            if (seen.has(key)) return fail('CONFIG_CENTER_DUPLICATE', `duplicate change for ${key}`);
            seen.add(key);
            const problem = validateChange(change);
            if (problem !== null) return fail('CONFIG_CENTER_BAD_VALUE', problem);
            try {
              nextText = setConfigValue(nextText, change.row, change.key, change.value);
            } catch (error) {
              return fail(error.code ?? 'CONFIG_CENTER_WRITE_FAILED', error.message, 409);
            }
            const field = CONFIG_GROUPS.find((group) => group.id === change.row).fields.find((candidate) => candidate.key === change.key);
            changed.push({
              row: change.row,
              key: change.key,
              value: field.type === 'secret' ? null : change.value,
              secret: field.type === 'secret',
            });
          }
        }

        if (changed.length === 0) return fail('CONFIG_CENTER_NO_CHANGES', 'nothing changed');
        const written = writePatchFile(file, nextText);
        return jsonResponse({
          ok: true,
          changed,
          backup: written.backup,
          path: file,
          restart_required: true,
        });
      },
    });
    status.mounted = true;
    status.reason = null;
  });
  return status;
}
