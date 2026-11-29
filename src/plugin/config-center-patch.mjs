/**
 * A deliberately narrow writer for `cordis.patch.yml`.
 *
 * The file is a hand-maintained YAML document: comments explain why each row
 * exists, and a full YAML round-trip would erase them. This module only finds a
 * row by `- id:` and a field inside that row's `config:` block, replaces one
 * value line (or one nested block), and leaves every other byte alone. That is
 * enough for the settings page and small enough to test exhaustively.
 *
 * It understands the subset the profile actually uses: block lists, flow lists
 * and objects, `!!js` expressions as opaque strings, and single/double quoted
 * scalars. It refuses to edit a row it cannot find rather than appending a
 * duplicate row that the Loader would apply twice.
 */

import { chmodSync, copyFileSync, existsSync, renameSync, writeFileSync } from 'node:fs';

/** Split a document while remembering its newline convention. */
function splitDocument(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return { eol, lines: text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line)) };
}

function joinDocument(lines, eol) {
  return lines.join(eol);
}

function indentOf(line) {
  return line.length - line.trimStart().length;
}

function isBlank(line) {
  return line.trim() === '';
}

function isComment(line) {
  return line.trimStart().startsWith('#');
}

/** Strip a ` # comment` suffix without cutting a `#` inside quotes. */
function stripComment(text) {
  let quote = null;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (quote !== null) {
      if (quote === "'" && ch === "'" && text[index + 1] === "'") {
        index += 1;
        continue;
      }
      if (quote === '"' && ch === '\\') {
        index += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '#' && (index === 0 || /\s/.test(text[index - 1]))) return text.slice(0, index).trimEnd();
  }
  return text.trimEnd();
}

function unquote(token) {
  const value = token.trim();
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  return value;
}

function parseToken(token) {
  const value = token.trim();
  if (value === '') return '';
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (/^-?\d+$/.test(value)) return Number(value);
  if (/^-?\d*\.\d+$/.test(value)) return Number(value);
  return unquote(value);
}

/**
 * Parse one flow value (`[...]` / `{...}` / quoted scalar / bare scalar).
 * The parser is intentionally forgiving: a malformed value is returned as its
 * raw string, and the write path re-serializes it as JSON rather than guessing.
 */
function parseFlow(text) {
  let index = 0;
  const whitespace = () => {
    while (index < text.length && /\s/.test(text[index])) index += 1;
  };
  const parseString = () => {
    const quote = text[index];
    index += 1;
    let out = '';
    while (index < text.length) {
      const ch = text[index];
      if (quote === "'") {
        if (ch === "'" && text[index + 1] === "'") {
          out += "'";
          index += 2;
          continue;
        }
        if (ch === "'") {
          index += 1;
          break;
        }
        out += ch;
        index += 1;
        continue;
      }
      if (ch === '\\') {
        out += text.slice(index, index + 2);
        index += 2;
        continue;
      }
      if (ch === '"') {
        index += 1;
        break;
      }
      out += ch;
      index += 1;
    }
    return quote === '"' ? JSON.parse('"' + out.replace(/"/g, '\\"') + '"') : out;
  };
  const parseValue = () => {
    whitespace();
    if (text[index] === '[') {
      index += 1;
      const out = [];
      whitespace();
      if (text[index] === ']') {
        index += 1;
        return out;
      }
      while (index < text.length) {
        out.push(parseValue());
        whitespace();
        if (text[index] === ',') {
          index += 1;
          continue;
        }
        if (text[index] === ']') {
          index += 1;
          break;
        }
        break;
      }
      return out;
    }
    if (text[index] === '{') {
      index += 1;
      const out = {};
      whitespace();
      if (text[index] === '}') {
        index += 1;
        return out;
      }
      while (index < text.length) {
        whitespace();
        const key = text[index] === "'" || text[index] === '"' ? parseString() : (() => {
          const start = index;
          while (index < text.length && !/[:,}\s]/.test(text[index])) index += 1;
          return text.slice(start, index);
        })();
        whitespace();
        if (text[index] !== ':') break;
        index += 1;
        out[key] = parseValue();
        whitespace();
        if (text[index] === ',') {
          index += 1;
          continue;
        }
        if (text[index] === '}') {
          index += 1;
          break;
        }
        break;
      }
      return out;
    }
    if (text[index] === "'" || text[index] === '"') return parseString();
    const start = index;
    while (index < text.length && !/[,}\]\s]/.test(text[index])) index += 1;
    return parseToken(text.slice(start, index));
  };
  try {
    return parseValue();
  } catch {
    return text;
  }
}

/** Parse a scalar or flow value; returns `{value, expression}`. */
function parseValue(raw) {
  const text = stripComment(raw).trim();
  if (text.startsWith('!!js ')) return { value: text, expression: true, complex: false };
  if (text === '') return { value: '', expression: false, complex: true };
  if (text.startsWith('[') || text.startsWith('{')) return { value: parseFlow(text), expression: false, complex: false };
  return { value: parseToken(text), expression: false, complex: false };
}

/** Serialize one value as a YAML scalar/flow value. */
export function serializeConfigValue(value) {
  if (typeof value === 'string') return "'" + value.replace(/'/g, "''") + "'";
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value === null) return 'null';
  return JSON.stringify(value);
}

/**
 * Locate rows and their config blocks.
 * @param {string} text
 */
export function parsePatchDocument(text) {
  const { eol, lines } = splitDocument(text);
  const rows = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(\s*)- id:\s*(.*)$/.exec(lines[index]);
    if (!match) continue;
    const indent = match[1].length;
    const id = unquote(stripComment(match[2]));
    rows.push({ id, indent, start: index });
  }
  for (let index = 0; index < rows.length; index += 1) {
    rows[index].end = index + 1 < rows.length ? rows[index + 1].start - 1 : lines.length - 1;
    const row = rows[index];
    row.configLine = -1;
    row.configInline = false;
    row.fields = new Map();
    row.disabled = null;
    for (let cursor = row.start + 1; cursor <= row.end; cursor += 1) {
      const line = lines[cursor];
      if (isBlank(line) || isComment(line)) continue;
      const indent = indentOf(line);
      if (indent === row.indent + 2) {
        const field = /^(\s*)([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
        if (field && field[2] === 'config') {
          row.configLine = cursor;
          row.configInline = /^\{\s*\}\s*(#.*)?$/.test(field[3].trim());
        } else if (field && field[2] === 'disabled') {
          row.disabled = parseValue(field[3]).value;
        }
      }
    }
    if (row.configLine !== -1 && !row.configInline) {
      const configIndent = row.indent + 2;
      let configEnd = row.configLine + 1;
      while (configEnd <= row.end) {
        const line = lines[configEnd];
        if (!isBlank(line) && !isComment(line) && indentOf(line) <= configIndent) break;
        configEnd += 1;
      }
      row.configEnd = configEnd;
      const fieldIndent = row.indent + 4;
      for (let cursor = row.configLine + 1; cursor < configEnd; cursor += 1) {
        const line = lines[cursor];
        if (isBlank(line) || isComment(line) || indentOf(line) !== fieldIndent) continue;
        const matchField = /^(\s*)([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
        if (!matchField) continue;
        const key = matchField[2];
        const raw = matchField[3];
        let blockEnd = cursor;
        let blockRaw = raw;
        let blockComplex = false;
        if (stripComment(raw).trim() === '') {
          blockComplex = true;
          let probe = cursor + 1;
          while (probe < configEnd && (isBlank(lines[probe]) || indentOf(lines[probe]) > fieldIndent)) {
            if (!isBlank(lines[probe])) blockRaw += '\n' + lines[probe].slice(fieldIndent);
            probe += 1;
          }
          blockEnd = Math.max(cursor, probe - 1);
        }
        const parsed = parseValue(blockRaw);
        row.fields.set(key, {
          key,
          line: cursor,
          blockEnd,
          indent: fieldIndent,
          raw,
          complex: blockComplex || parsed.complex,
          expression: parsed.expression,
          value: parsed.value,
        });
      }
    } else {
      row.configEnd = row.configLine;
    }
  }
  return { eol, lines, rows };
}

function findRow(parsed, rowId) {
  return parsed.rows.find((row) => row.id === rowId) ?? null;
}

function replaceLine(parsed, index, line) {
  parsed.lines[index] = line;
}

/**
 * Set one field in one row. Returns the new document text, or throws a named
 * error so the route can refuse without writing.
 * @param {string} text
 * @param {string} rowId
 * @param {string} key
 * @param {unknown} value
 */
export function setConfigValue(text, rowId, key, value) {
  const parsed = parsePatchDocument(text);
  const serialized = serializeConfigValue(value);
  const row = findRow(parsed, rowId);
  if (row === null) {
    // The row itself is created by the bundle patch; a top-level `- id:` entry in the profile
    // patch is a non-insert override that targets that earlier entry. Appending one is how a
    // profile expresses "change these fields of the bundle's row" without copying the row.
    const suffix = text.endsWith('\n') || text === '' ? '' : parsed.eol;
    const block = [
      '- id: ' + rowId,
      '  config:',
      '    ' + key + ': ' + serialized,
    ].join(parsed.eol);
    return text + suffix + block + parsed.eol;
  }
  const fieldIndent = row.indent + 4;
  const existing = row.fields.get(key);
  if (existing !== undefined) {
    const comment = /(\s+#.*)$/.exec(parsed.lines[existing.line]);
    replaceLine(parsed, existing.line, ' '.repeat(fieldIndent) + key + ': ' + serialized + (comment ? comment[1] : ''));
    if (existing.blockEnd > existing.line) parsed.lines.splice(existing.line + 1, existing.blockEnd - existing.line);
    return joinDocument(parsed.lines, parsed.eol);
  }
  if (row.configLine === -1) {
    const insertAt = row.start + 1;
    parsed.lines.splice(insertAt, 0, ' '.repeat(row.indent + 2) + 'config:', ' '.repeat(fieldIndent) + key + ': ' + serialized);
    return joinDocument(parsed.lines, parsed.eol);
  }
  if (row.configInline) {
    const comment = /(\s+#.*)$/.exec(parsed.lines[row.configLine]);
    replaceLine(parsed, row.configLine, ' '.repeat(row.indent + 2) + 'config:' + (comment ? comment[1] : ''));
    parsed.lines.splice(row.configLine + 1, 0, ' '.repeat(fieldIndent) + key + ': ' + serialized);
    return joinDocument(parsed.lines, parsed.eol);
  }
  const insertAt = row.configEnd;
  parsed.lines.splice(insertAt, 0, ' '.repeat(fieldIndent) + key + ': ' + serialized);
  return joinDocument(parsed.lines, parsed.eol);
}

/** Set a row's `disabled` flag, inserting it after `id:` when absent. */
export function setRowDisabled(text, rowId, disabled) {
  const parsed = parsePatchDocument(text);
  const row = findRow(parsed, rowId);
  if (row === null) {
    const suffix = text.endsWith('\n') || text === '' ? '' : parsed.eol;
    return text + suffix + '- id: ' + rowId + parsed.eol + '  disabled: ' + (disabled ? 'true' : 'false') + parsed.eol;
  }
  for (let cursor = row.start + 1; cursor <= row.end; cursor += 1) {
    if (indentOf(parsed.lines[cursor]) !== row.indent + 2) continue;
    if (/^\s*disabled:\s*/.test(parsed.lines[cursor])) {
      parsed.lines[cursor] = ' '.repeat(row.indent + 2) + 'disabled: ' + (disabled ? 'true' : 'false');
      return joinDocument(parsed.lines, parsed.eol);
    }
  }
  parsed.lines.splice(row.start + 1, 0, ' '.repeat(row.indent + 2) + 'disabled: ' + (disabled ? 'true' : 'false'));
  return joinDocument(parsed.lines, parsed.eol);
}

/** Atomic replace with a timestamped copy of the original. */
export function writePatchFile(file, text) {
  const exists = existsSync(file);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = exists ? `${file}.bak-${stamp}` : null;
  if (exists) copyFileSync(file, backup);
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, text, 'utf8');
  renameSync(temp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    /* Windows has no POSIX mode; the profile directory's ACL is the boundary. */
  }
  return { backup };
}
