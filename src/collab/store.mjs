/**
 * 持久化层（§3.6 / §4）。
 *
 * - 快照类 JSON：`<name>.tmp` 写入 → renameSync 覆盖正式文件 → fsync 目录句柄；
 *   崩溃在 rename 前后都不会留下半截正式文件。
 * - append-only JSONL：每行写入后 fsync 文件句柄再返回；`approvals-consumed.jsonl`
 *   与其它 JSONL 走同一通道，每行强制 fsync。
 * - 恢复：`replay()` 重放，坏行跳过并计数，不抛异常。
 *
 * 本模块只依赖 node:fs/path/crypto，不 import 任何 collab 件与 relay 单例。
 */

import fs from 'node:fs';
import path from 'node:path';

export function createStore(options) {
  const stateDir = options.stateDir;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();

  if (typeof stateDir !== 'string' || stateDir.trim() === '') {
    throw new Error('store: stateDir is required');
  }

  let skippedLines = 0;

  const ensureDir = (dir) => {
    fs.mkdirSync(dir, { recursive: true });
  };

  const resolve = (name) => path.join(stateDir, name);

  /** 快照类原子读；文件不存在或损坏返回 null（由调用方决定是否致命）。 */
  function readSnapshot(name) {
    const file = resolve(name);
    if (!fs.existsSync(file)) return null;
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
  }

  /** 快照类原子写：tmp → rename → fsync 目录。 */
  function writeSnapshot(name, data) {
    const file = resolve(name);
    ensureDir(path.dirname(file));
    const tmp = `${file}.tmp`;
    const body = JSON.stringify(data, null, 2);
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, body);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    fsyncDir(path.dirname(file));
  }

  /** append-only 追加；返回新行序号（从 1 起）。每行 fsync。 */
  function appendLine(file, row) {
    const full = resolve(file);
    ensureDir(path.dirname(full));
    const line = JSON.stringify(row) + '\n';
    const fd = fs.openSync(full, 'a');
    try {
      fs.writeSync(fd, line);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return countLines(full);
  }

  /** 启动重放；坏行跳过并累计 skipped。 */
  function replay(file) {
    const full = resolve(file);
    if (!fs.existsSync(full)) return [];
    const raw = fs.readFileSync(full, 'utf8');
    if (raw === '') return [];
    const rows = [];
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue;
      try {
        rows.push(JSON.parse(line));
      } catch {
        skippedLines += 1;
      }
    }
    return rows;
  }

  /**
   * 启动恢复钩子：确保根目录与子目录就位。域状态的 restore 由 app.mjs 编排；
   * 这里返回已重放跳过的坏行数，供上层判断是否需要以退出码 3 拒绝起服。
   */
  function recoverAll() {
    ensureDir(stateDir);
    return { restored: {}, skipped: skippedLines };
  }

  /** 关闭前全量快照入口（app.mjs 把各域 snapshot 结果经 writeSnapshot 落盘）。 */
  function snapshotAll() {
    // 实际快照内容由 app.mjs 编排调用 writeSnapshot；此处保留生命周期钩子。
    return { stateDir, files: describe().files };
  }

  function countLines(file) {
    if (!fs.existsSync(file)) return 0;
    const raw = fs.readFileSync(file, 'utf8');
    if (raw === '') return 0;
    return raw.split('\n').filter((line) => line.trim() !== '').length;
  }

  function fsyncDir(dir) {
    let dirFd = null;
    try {
      dirFd = fs.openSync(dir, 'r');
      fs.fsyncSync(dirFd);
    } catch {
      // 某些平台（Windows）目录 fsync 不可用；快照 rename 本身已是原子替换。
    } finally {
      if (dirFd !== null) fs.closeSync(dirFd);
    }
  }

  function describe() {
    const files = [];
    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else files.push(path.relative(stateDir, full).replace(/\\/g, '/'));
      }
    };
    walk(stateDir);
    return { stateDir, files };
  }

  return {
    readSnapshot,
    writeSnapshot,
    appendLine,
    replay,
    recoverAll,
    snapshotAll,
    describe,
    stateDir,
    now,
  };
}
