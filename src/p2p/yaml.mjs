/**
 * A small YAML subset reader used by `w2m p2p setup --from-backup` and `w2m p2p doctor`.
 *
 * The profile patch is hand-maintained YAML and the project ships no YAML dependency, so this
 * parser deliberately covers only the shapes `cordis.patch.yml` uses:
 *
 *   - block mappings and block sequences;
 *   - flow sequences/objects (`[a, b]`, `{k: v}`);
 *   - single/double quoted scalars, including a quoted scalar folded across lines;
 *   - booleans, numbers, null and bare strings.
 *
 * It is not a general YAML implementation. Anything it does not understand stays a string rather
 * than being guessed at, because this reader only ever feeds a config migration the operator can
 * inspect before it is written.
 */

function indentOf(line) {
  return line.length - line.trimStart().length;
}

function isBlank(line) {
  return line.trim() === '';
}

function isComment(line) {
  return line.trimStart().startsWith('#');
}

/** Strip a trailing comment without cutting a `#` inside quotes. */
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

/** True when a quoted scalar opened at the first character also closes on this line. */
function quoteClosed(text) {
  const quote = text[0];
  if (quote !== "'" && quote !== '"') return true;
  let closed = false;
  for (let index = 1; index < text.length; index += 1) {
    const ch = text[index];
    if (quote === "'" && ch === "'" && text[index + 1] === "'") {
      index += 1;
      continue;
    }
    if (quote === '"' && ch === '\\') {
      index += 1;
      continue;
    }
    if (ch === quote) {
      closed = true;
      // Keep scanning: `'a' # comment` closes once; `'a' + 'b'` is not YAML we emit.
      break;
    }
  }
  return closed;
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

function parseScalarToken(token) {
  const value = token.trim();
  if (value === '') return '';
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (/^-?\d+$/.test(value)) return Number(value);
  if (/^-?\d*\.\d+$/.test(value)) return Number(value);
  return unquote(value);
}

/** Parse a flow value (`[...]`, `{...}`, quoted or bare scalar). */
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
    if (quote === '"') {
      try {
        return JSON.parse(`"${out.replace(/"/g, '\\"')}"`);
      } catch {
        return out;
      }
    }
    return out;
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
    return parseScalarToken(text.slice(start, index));
  };
  try {
    return parseValue();
  } catch {
    return text;
  }
}

/** Parse a scalar or flow value; a leading quote may span lines (YAML folds it with spaces). */
function parseInline(lines, index, raw) {
  let text = stripComment(raw).trim();
  let cursor = index;
  if ((text.startsWith("'") || text.startsWith('"')) && !quoteClosed(text)) {
    while (cursor + 1 < lines.length && !quoteClosed(text)) {
      cursor += 1;
      const continuation = lines[cursor].trim();
      if (continuation === '') continue;
      text = `${text} ${continuation}`;
    }
    // A closing quote followed by a comment is harmless; trim after the quote.
    if (quoteClosed(text)) {
      const quote = text[0];
      let escaped = false;
      for (let at = 1; at < text.length; at += 1) {
        const ch = text[at];
        if (quote === '"' && ch === '\\' && !escaped) {
          escaped = true;
          continue;
        }
        if (ch === quote && (quote === '"' || text[at + 1] !== "'") && !escaped) {
          text = text.slice(0, at + 1);
          break;
        }
        escaped = false;
      }
    }
  }
  if (text.startsWith('[') || text.startsWith('{')) return { value: parseFlow(text), next: cursor + 1 };
  return { value: parseScalarToken(text), next: cursor + 1 };
}

function nextSignificant(lines, from) {
  for (let index = from; index < lines.length; index += 1) {
    if (!isBlank(lines[index]) && !isComment(lines[index])) return index;
  }
  return -1;
}

function splitKey(line) {
  const text = line.trim();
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
    if (ch === ':') {
      return { key: unquote(text.slice(0, index)), rest: text.slice(index + 1).trim() };
    }
  }
  return null;
}

function parseMapping(lines, start, indent) {
  const out = {};
  let index = start;
  while (index < lines.length) {
    if (isBlank(lines[index]) || isComment(lines[index])) {
      index += 1;
      continue;
    }
    const currentIndent = indentOf(lines[index]);
    if (currentIndent < indent) break;
    if (currentIndent > indent) break;
    const trimmed = lines[index].trim();
    if (trimmed.startsWith('- ')) break;
    const pair = splitKey(lines[index]);
    if (pair === null) break;
    if (pair.rest === '') {
      const next = nextSignificant(lines, index + 1);
      if (next !== -1 && indentOf(lines[next]) > indent) {
        const parsed = parseBlock(lines, next, indentOf(lines[next]));
        out[pair.key] = parsed.value;
        index = parsed.next;
      } else {
        out[pair.key] = null;
        index += 1;
      }
      continue;
    }
    const parsed = parseInline(lines, index, pair.rest);
    out[pair.key] = parsed.value;
    index = parsed.next;
  }
  return { value: out, next: index };
}

function parseSequence(lines, start, indent) {
  const out = [];
  let index = start;
  while (index < lines.length) {
    if (isBlank(lines[index]) || isComment(lines[index])) {
      index += 1;
      continue;
    }
    if (indentOf(lines[index]) !== indent) break;
    const trimmed = lines[index].trim();
    if (!trimmed.startsWith('-')) break;
    const rest = trimmed.slice(1).trim();
    if (rest === '') {
      const next = nextSignificant(lines, index + 1);
      if (next === -1 || indentOf(lines[next]) <= indent) {
        out.push(null);
        index += 1;
      } else {
        const parsed = parseBlock(lines, next, indentOf(lines[next]));
        out.push(parsed.value);
        index = parsed.next;
      }
      continue;
    }
    const pair = splitKey(rest);
    if (pair !== null) {
      // `- key: value` is a mapping whose first key sits at indent + 2. Rewriting that line lets
      // the ordinary mapping reader consume it together with its sibling keys.
      lines[index] = `${' '.repeat(indent + 2)}${rest}`;
      const parsed = parseMapping(lines, index, indent + 2);
      out.push(parsed.value);
      index = parsed.next;
      continue;
    }
    const parsed = parseInline(lines, index, rest);
    out.push(parsed.value);
    index = parsed.next;
  }
  return { value: out, next: index };
}

function parseBlock(lines, start, indent) {
  const first = lines[start].trim();
  if (first.startsWith('-')) return parseSequence(lines, start, indent);
  return parseMapping(lines, start, indent);
}

/** Parse a YAML document that is one mapping or sequence. */
export function parseYaml(text) {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const first = nextSignificant(lines, 0);
  if (first === -1) return {};
  return parseBlock(lines, first, indentOf(lines[first])).value;
}

/** Locate one `- id: <rowId>` row and return its `config:` block as a plain object. */
export function extractRowConfig(text, rowId) {
  const lines = String(text ?? '').split(/\r?\n/);
  const rows = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(\s*)- id:\s*(.*)$/.exec(lines[index]);
    if (!match) continue;
    rows.push({ id: unquote(stripComment(match[2])), indent: match[1].length, start: index });
  }
  const rowIndex = rows.findIndex((row) => row.id === rowId);
  if (rowIndex === -1) return { found: false, config: null };
  const row = rows[rowIndex];
  const end = rowIndex + 1 < rows.length ? rows[rowIndex + 1].start - 1 : lines.length - 1;

  let configLine = -1;
  for (let index = row.start + 1; index <= end; index += 1) {
    if (isBlank(lines[index]) || isComment(lines[index])) continue;
    if (indentOf(lines[index]) !== row.indent + 2) continue;
    if (/^\s*config:\s*(?:#.*)?$/.test(lines[index])) {
      configLine = index;
      break;
    }
  }
  if (configLine === -1) return { found: true, config: null, reason: 'config-missing' };

  let blockEnd = configLine + 1;
  while (blockEnd <= end) {
    const line = lines[blockEnd];
    if (!isBlank(line) && !isComment(line) && indentOf(line) <= row.indent + 2) break;
    blockEnd += 1;
  }
  const block = lines.slice(configLine + 1, blockEnd).filter((line) => !isBlank(line));
  if (block.length === 0) return { found: true, config: null, reason: 'config-empty' };
  const baseIndent = Math.min(...block.map((line) => indentOf(line)));
  const dedented = block.map((line) => line.slice(baseIndent));
  return { found: true, config: parseYaml(dedented.join('\n')), reason: null };
}
