/**
 * TeamAgent sub-plugin — shared primitives.
 *
 * Every module under `src/plugin/team-agent/` returns the same envelope: `{ ok: true, ... }` on
 * success and `fail(code, detail)` on refusal. Persistence is a small JSON store rooted at
 * `<stateDir>/team-agent` so a local install needs no database and no server.
 */

import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

export const TEAM_AGENT_SCHEMA = 'w2m.team-agent/1';
export const TEAM_AGENT_ROW_ID = 'dsh-team-agent';
export const TEAM_AGENT_MODES = Object.freeze(['novice', 'advanced']);
export const DEFAULT_TEAM_AGENT_MODE = 'novice';

export const TEAM_AGENT_CODE = Object.freeze({
  INPUT_INVALID: 'TEAM_AGENT_INPUT_INVALID',
  ID_INVALID: 'TEAM_AGENT_ID_INVALID',
  NOT_FOUND: 'TEAM_AGENT_NOT_FOUND',
  CONFLICT: 'TEAM_AGENT_CONFLICT',
  ROLE_INVALID: 'TEAM_AGENT_ROLE_INVALID',
  ROLE_EXISTS: 'TEAM_AGENT_ROLE_EXISTS',
  SOP_INVALID: 'TEAM_AGENT_SOP_INVALID',
  SOP_CYCLE: 'TEAM_AGENT_SOP_CYCLE',
  SOP_NOT_FOUND: 'TEAM_AGENT_SOP_NOT_FOUND',
  SOP_NOT_PUBLISHED: 'TEAM_AGENT_SOP_NOT_PUBLISHED',
  RUN_NOT_FOUND: 'TEAM_AGENT_RUN_NOT_FOUND',
  RUN_STATE_INVALID: 'TEAM_AGENT_RUN_STATE_INVALID',
  GATE_NOT_FOUND: 'TEAM_AGENT_GATE_NOT_FOUND',
  GATE_NOT_PENDING: 'TEAM_AGENT_GATE_NOT_PENDING',
  GATE_REJECTED: 'TEAM_AGENT_GATE_REJECTED',
  EXECUTOR_UNKNOWN: 'TEAM_AGENT_EXECUTOR_UNKNOWN',
  EXECUTOR_FAILED: 'TEAM_AGENT_EXECUTOR_FAILED',
  SANDBOX_DOCKER_UNAVAILABLE: 'TEAM_AGENT_SANDBOX_DOCKER_UNAVAILABLE',
  SANDBOX_FAILED: 'TEAM_AGENT_SANDBOX_FAILED',
  ARTIFACT_MISSING: 'TEAM_AGENT_ARTIFACT_MISSING',
  ROLLBACK_LIMIT: 'TEAM_AGENT_ROLLBACK_LIMIT',
  SCRIPT_FAILED: 'TEAM_AGENT_SCRIPT_FAILED',
  VERIFY_FAILED: 'TEAM_AGENT_VERIFY_FAILED',
  SUB_SOP_INVALID: 'TEAM_AGENT_SUB_SOP_INVALID',
  SUB_SOP_FAILED: 'TEAM_AGENT_SUB_SOP_FAILED',
  CHAT_INVALID: 'TEAM_AGENT_CHAT_INVALID',
  SCHEDULE_INVALID: 'TEAM_AGENT_SCHEDULE_INVALID',
  CRON_INVALID: 'TEAM_AGENT_CRON_INVALID',
  TEMPLATE_INVALID: 'TEAM_AGENT_TEMPLATE_INVALID',
  DELIVERY_INVALID: 'TEAM_AGENT_DELIVERY_INVALID',
  PROTECTED_BRANCH: 'TEAM_AGENT_PROTECTED_BRANCH',
  TRACKER_FAILED: 'TEAM_AGENT_TRACKER_FAILED',
  PRESCRIPTION_INVALID: 'TEAM_AGENT_PRESCRIPTION_INVALID',
  STORE_PATH_INVALID: 'TEAM_AGENT_STORE_PATH_INVALID',
});

export function fail(code, detail) {
  return { ok: false, code, detail: detail === undefined ? null : detail };
}

export function isFail(value) {
  return value !== null && typeof value === 'object' && value.ok === false;
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function isValidId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

export function newId(prefix, random) {
  const bytes = (typeof random === 'function' ? random(8) : randomBytes(8)).toString('hex');
  return `${prefix}-${bytes.slice(0, 12)}`;
}

/** A clock returning ISO strings, built from an injectable `now` (number, Date or function). */
export function createClock(now) {
  const read = typeof now === 'function' ? now : () => (now === undefined ? Date.now() : now);
  return () => {
    const value = read();
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
  };
}

export function isoAt(now) {
  return createClock(now)();
}

/** Order-independent JSON digest, so the same object always hashes the same. */
export function digestJson(value) {
  const canonical = (input) => {
    if (Array.isArray(input)) return input.map(canonical);
    if (isPlainObject(input)) {
      const out = {};
      for (const key of Object.keys(input).sort()) out[key] = canonical(input[key]);
      return out;
    }
    return input;
  };
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

export function resolveTeamAgentRoot(stateDir) {
  const base =
    typeof stateDir === 'string' && stateDir.trim() !== '' ? resolve(stateDir.trim()) : join(homedir(), '.dsh');
  return join(base, 'team-agent');
}

function normalizeRelPath(rel) {
  if (typeof rel !== 'string' || rel.trim() === '') return null;
  const cleaned = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  if (cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) return null;
  const parts = cleaned.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null;
  return parts.join('/');
}

/**
 * Durable JSON storage under one root. Relative POSIX paths only; `..`, absolute paths and drive
 * letters are refused so a bad id can never escape the state directory. Writes are temp-file +
 * rename with mode 0600 — a half-written run record is worse than a missing one.
 */
export function createJsonStore(root) {
  const base = resolve(root);
  const abs = (rel) => {
    const normalized = normalizeRelPath(rel);
    if (normalized === null) return null;
    const target = resolve(base, normalized);
    if (target !== base && !target.startsWith(base + sep)) return null;
    return target;
  };

  function path(rel) {
    return abs(rel);
  }

  function has(rel) {
    const target = abs(rel);
    return target !== null && existsSync(target);
  }

  function read(rel) {
    const target = abs(rel);
    if (target === null) return fail(TEAM_AGENT_CODE.STORE_PATH_INVALID, String(rel));
    if (!existsSync(target)) return fail(TEAM_AGENT_CODE.NOT_FOUND, rel);
    try {
      return { ok: true, value: JSON.parse(readFileSync(target, 'utf8')) };
    } catch (error) {
      return fail(TEAM_AGENT_CODE.INPUT_INVALID, `cannot parse ${rel}: ${error.message}`);
    }
  }

  function readText(rel) {
    const target = abs(rel);
    if (target === null) return fail(TEAM_AGENT_CODE.STORE_PATH_INVALID, String(rel));
    if (!existsSync(target)) return fail(TEAM_AGENT_CODE.NOT_FOUND, rel);
    return { ok: true, text: readFileSync(target, 'utf8') };
  }

  function write(rel, value) {
    return writeText(rel, `${JSON.stringify(value, null, 2)}\n`);
  }

  function writeText(rel, text) {
    const target = abs(rel);
    if (target === null) return fail(TEAM_AGENT_CODE.STORE_PATH_INVALID, String(rel));
    try {
      mkdirSync(dirname(target), { recursive: true });
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, text, { mode: 0o600 });
      renameSync(tmp, target);
      return { ok: true, path: rel };
    } catch (error) {
      return fail(TEAM_AGENT_CODE.INPUT_INVALID, error.message);
    }
  }

  function list(rel) {
    const target = abs(rel ?? '.');
    if (target === null) return fail(TEAM_AGENT_CODE.STORE_PATH_INVALID, String(rel));
    if (!existsSync(target)) return { ok: true, entries: [] };
    try {
      return { ok: true, entries: readdirSync(target).sort() };
    } catch (error) {
      return fail(TEAM_AGENT_CODE.INPUT_INVALID, error.message);
    }
  }

  function appendJsonl(rel, value) {
    const target = abs(rel);
    if (target === null) return fail(TEAM_AGENT_CODE.STORE_PATH_INVALID, String(rel));
    try {
      mkdirSync(dirname(target), { recursive: true });
      appendFileSync(target, `${JSON.stringify(value)}\n`, { mode: 0o600 });
      return { ok: true };
    } catch (error) {
      return fail(TEAM_AGENT_CODE.INPUT_INVALID, error.message);
    }
  }

  function readJsonl(rel) {
    const target = abs(rel);
    if (target === null) return fail(TEAM_AGENT_CODE.STORE_PATH_INVALID, String(rel));
    if (!existsSync(target)) return { ok: true, values: [] };
    const values = [];
    for (const line of readFileSync(target, 'utf8').split(/\r?\n/)) {
      if (line.trim() === '') continue;
      try {
        values.push(JSON.parse(line));
      } catch {
        // A torn last line is skipped rather than failing the whole ledger.
      }
    }
    return { ok: true, values };
  }

  return { root: base, path, has, read, readText, write, writeText, list, appendJsonl, readJsonl };
}

export function clampText(value, max = 16_000) {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 16))}\n...[truncated]`;
}