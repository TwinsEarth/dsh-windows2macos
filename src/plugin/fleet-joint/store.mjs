/**
 * 联合编队本地持久化。
 *
 * 每个 round 一个 JSON 文件，0600（Windows 忽略位），写入走临时文件 + rename，避免半个文件。
 * round 正文可能包含用户任务文本，所以只放在本机 profile；audit 只写元数据（round id、事件、
 * 状态、计划 hash、方案数量），不写 task brief、方案正文、评分明细。
 */
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function atomicWrite(path, content) {
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, content, { encoding: 'utf8', mode: 0o600 });
  renameSync(temp, path);
}

function ensureDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
}

export class FleetJointStore {
  constructor({ stateDir }) {
    if (typeof stateDir !== 'string' || stateDir === '')
      throw new TypeError('FleetJointStore requires stateDir');
    this.stateDir = stateDir;
    this.roundsDir = join(stateDir, 'rounds');
    this.auditPath = join(stateDir, 'audit.jsonl');
    this.memoryPath = join(stateDir, 'memory.jsonl');
    ensureDir(this.roundsDir);
  }

  roundPath(roundId) {
    if (typeof roundId !== 'string' || !/^jr_[a-f0-9]{24}$/.test(roundId)) return null;
    return join(this.roundsDir, `${roundId}.json`);
  }

  saveRound(round) {
    if (round === null || typeof round !== 'object' || typeof round.round_id !== 'string') {
      return { ok: false, code: 'JOINT_ROUND_INVALID' };
    }
    const path = this.roundPath(round.round_id);
    if (path === null) return { ok: false, code: 'JOINT_ROUND_ID_INVALID' };
    const body = JSON.stringify({ v: 1, round, round_sha256: digest(JSON.stringify(round)) });
    atomicWrite(path, body);
    return { ok: true, path, bytes: Buffer.byteLength(body, 'utf8') };
  }

  /**
   * Move a round that never reached a deliverable peer out of the live list.
   *
   * `open` persists the round before inviting peers so the invite frame has a stable id. When
   * every invite fails, keeping that file would advertise a `collecting` round nobody can ever
   * join. The file is moved under `rounds/aborted/` (never deleted) so diagnostics keep the
   * failed attempt while `listRounds()` stops treating it as live.
   */
  abortRound(roundId) {
    const path = this.roundPath(roundId);
    if (path === null) return { ok: false, code: 'JOINT_ROUND_ID_INVALID' };
    const target = join(this.roundsDir, 'aborted', `${roundId}.json`);
    try {
      ensureDir(join(this.roundsDir, 'aborted'));
      renameSync(path, target);
      return { ok: true, path: target, missing: false };
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: true, path: target, missing: true };
      return {
        ok: false,
        code: 'JOINT_ROUND_ABORT_FAILED',
        detail: String(error?.message ?? error).slice(0, 120),
      };
    }
  }

  loadRound(roundId) {
    const path = this.roundPath(roundId);
    if (path === null) return { ok: false, code: 'JOINT_ROUND_ID_INVALID' };
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT')
        return { ok: false, code: 'JOINT_ROUND_NOT_FOUND', detail: { round_id: roundId } };
      return {
        ok: false,
        code: 'JOINT_ROUND_CORRUPT',
        detail: String(error?.message ?? error).slice(0, 120),
      };
    }
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      parsed.v !== 1 ||
      parsed.round === null ||
      typeof parsed.round !== 'object'
    ) {
      return { ok: false, code: 'JOINT_ROUND_CORRUPT' };
    }
    if (parsed.round.round_id !== roundId || parsed.round_sha256 !== digest(JSON.stringify(parsed.round))) {
      return { ok: false, code: 'JOINT_ROUND_TAMPERED', detail: { round_id: roundId } };
    }
    return { ok: true, round: parsed.round, path };
  }

  listRounds({ limit = 50 } = {}) {
    let names = [];
    try {
      names = readdirSync(this.roundsDir).filter((name) => name.endsWith('.json'));
    } catch {
      return { ok: true, rounds: [] };
    }
    const rounds = [];
    for (const name of names) {
      const loaded = this.loadRound(name.slice(0, -5));
      if (loaded.ok === true)
        rounds.push({
          round_id: loaded.round.round_id,
          mode: loaded.round.mode,
          status: loaded.round.status,
          title: loaded.round.task?.title ?? null,
          initiator: loaded.round.initiator?.machine_id ?? null,
          participants: loaded.round.participants?.length ?? 0,
          opened_at: loaded.round.opened_at,
          updated_at: loaded.round.updated_at,
          plan_sha256: loaded.round.plan_sha256,
        });
    }
    rounds.sort((left, right) => (right.updated_at ?? 0) - (left.updated_at ?? 0));
    return { ok: true, rounds: rounds.slice(0, Math.max(1, Math.min(200, limit))) };
  }

  /**
   * 审计链：seq + prev_hash + hash。只写元数据；调用方传入的 detail 会被白名单过滤。
   */
  appendAudit(event) {
    const allowed = [
      'round_id',
      'mode',
      'event',
      'status',
      'plan_sha256',
      'proposals',
      'ballots',
      'machine_id',
      'step_id',
      'count',
      'partial',
      'release_ready',
      'remaining_ms',
    ];
    const record = { at: Date.now(), seq: 0, prev_hash: null };
    for (const key of allowed) if (event[key] !== undefined) record[key] = event[key];
    try {
      let existing = [];
      try {
        existing = readFileSync(this.auditPath, 'utf8').trim().split('\n').filter(Boolean);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      const last = existing.length === 0 ? null : JSON.parse(existing[existing.length - 1]);
      record.seq = (last?.seq ?? 0) + 1;
      record.prev_hash = last?.hash ?? null;
      record.hash = digest(JSON.stringify(record));
      const line = `${JSON.stringify(record)}\n`;
      const currentSize = (() => {
        try {
          return statSync(this.auditPath).size;
        } catch {
          return 0;
        }
      })();
      if (currentSize > 32 * 1024 * 1024) {
        const rotated = `${this.auditPath}.1`;
        try {
          unlinkSync(rotated);
        } catch {
          /* no old rotation */
        }
        renameSync(this.auditPath, rotated);
      }
      writeFileSync(this.auditPath, line, { encoding: 'utf8', mode: 0o600, flag: 'a' });
      return { ok: true, audit: record };
    } catch (error) {
      return {
        ok: false,
        code: 'JOINT_AUDIT_WRITE_FAILED',
        detail: String(error?.message ?? error).slice(0, 120),
      };
    }
  }

  readAudit({ limit = 100 } = {}) {
    try {
      const lines = readFileSync(this.auditPath, 'utf8').trim().split('\n').filter(Boolean);
      const entries = lines.slice(-Math.max(1, Math.min(500, limit))).map((line) => JSON.parse(line));
      return { ok: true, audit: entries };
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: true, audit: [] };
      return { ok: false, code: 'JOINT_AUDIT_READ_FAILED' };
    }
  }

  appendMemory(entry) {
    try {
      writeFileSync(this.memoryPath, `${JSON.stringify(entry)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'a',
      });
      return { ok: true, path: this.memoryPath };
    } catch (error) {
      return { ok: false, code: 'JOINT_MEMORY_WRITE_FAILED', detail: String(error?.message ?? error).slice(0, 120) };
    }
  }

  readMemory({ limit = 100 } = {}) {
    try {
      const lines = readFileSync(this.memoryPath, 'utf8').trim().split('\n').filter(Boolean);
      return {
        ok: true,
        memory: lines.slice(-Math.max(1, Math.min(500, limit))).map((line) => JSON.parse(line)),
      };
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: true, memory: [] };
      return { ok: false, code: 'JOINT_MEMORY_READ_FAILED' };
    }
  }
}

export function createFleetJointStore(options) {
  return new FleetJointStore(options);
}
