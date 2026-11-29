#!/usr/bin/env node
/**
 * Verify that the sessions restored into a workspace are structurally openable, without opening DSH.
 *
 *   node tools/session/verify-restore.mjs --workspace E:\DSH\DS\W2M
 *
 * A restored session is "there" only when **four** facts hold at once, and each of them has failed in practice:
 *
 *   1. the log sits under the project directory the header's `cwd` derives (`projectKey`), because DSH refuses a log
 *      whose directory does not match its cwd ("corrupt session log");
 *   2. the header decodes as a v4 session header whose `id` is the directory name;
 *   3. every sub-agent log's `parentSession` names a log that is also on disk (a missing parent renders as an
 *      unavailable sub-agent);
 *   4. the root ids appear in `storages/workspace.json` under a workspace whose `path` is this workspace, and no id is
 *      recorded in two project directories (the registry's uniqueness rule).
 *
 * Read-only: it opens files and parses JSON, and writes nothing. Exit code 0 when every check passes, 1 otherwise.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { decodeStoredLog, projectKey } from './format.mjs'
import { resolveDshHome } from './store.mjs'

const out = (value) => process.stdout.write(`${String(value)}\n`)

function parseArgs(argv) {
  const args = {}
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]
    if (token === '--workspace') args.workspace = argv[++index]
    else if (token === '--dsh-home') args.dshHome = argv[++index]
    else if (token === '--json') args.json = true
    else if (token === '--help') args.help = true
    else throw new Error(`unknown option: ${token}`)
  }
  return args
}

function canonical(target) {
  const absolute = resolve(target)
  try {
    return realpathSync.native(absolute)
  } catch {
    return absolute
  }
}

const args = parseArgs(process.argv.slice(2))
if (args.help || args.workspace === undefined) {
  out('usage: node tools/session/verify-restore.mjs --workspace <path> [--dsh-home <dir>] [--json]')
  process.exit(args.help ? 0 : 2)
}

const dshHome = canonical(args.dshHome ?? resolveDshHome())
const workspace = canonical(args.workspace)
const projectDir = join(dshHome, 'sessions', projectKey(workspace))
const problems = []
const logs = []

if (!existsSync(workspace)) problems.push(`workspace directory does not exist: ${workspace}`)
if (!existsSync(projectDir)) problems.push(`no session directory for this workspace: ${projectDir} (expected projectKey ${projectKey(workspace)})`)

if (existsSync(projectDir)) {
  for (const entry of readdirSync(projectDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const file = join(projectDir, entry.name, 'session.v4.jsonl.zstd')
    if (!existsSync(file)) {
      problems.push(`session directory without a log: ${entry.name}`)
      continue
    }
    let decoded
    try {
      decoded = decodeStoredLog(readFileSync(file))
    } catch (error) {
      problems.push(`${entry.name}: the log does not decode: ${error.message}`)
      continue
    }
    const header = decoded.header
    if (header.type !== 'session' || header.version !== 4) problems.push(`${entry.name}: header is not v4`)
    if (header.id !== entry.name) problems.push(`${entry.name}: header id ${header.id} does not match the directory name`)
    if (canonical(header.cwd ?? '') !== workspace) problems.push(`${entry.name}: header cwd ${header.cwd} is not this workspace`)
    logs.push({ id: entry.name, file, header, events: decoded.events.length, role: header.parentSession ? 'subagent' : 'root' })
  }
}

const ids = new Set(logs.map((log) => log.id))
for (const log of logs) {
  const parent = log.header.parentSession
  if (parent && !ids.has(parent)) problems.push(`${log.id}: parentSession ${parent} is not on disk`)
}

// The registry: membership is authoritative, and an id may not be recorded under two project directories.
const registryFile = join(dshHome, 'storages', 'workspace.json')
let registryIds = []
let workspaceId = null
if (!existsSync(registryFile)) {
  problems.push(`workspace registry not found: ${registryFile}`)
} else {
  let state
  try {
    state = JSON.parse(readFileSync(registryFile, 'utf8'))
  } catch (error) {
    problems.push(`workspace registry does not parse: ${error.message}`)
  }
  if (state) {
    for (const [id, record] of Object.entries(state.tables?.workspaces ?? {})) {
      if (canonical(record.path ?? '') === workspace) {
        workspaceId = id
        registryIds = record.sessionIds ?? []
      }
    }
    if (workspaceId === null) problems.push(`the registry has no workspace record for ${workspace}`)
    const roots = logs.filter((log) => log.role === 'root').map((log) => log.id)
    for (const id of roots) {
      if (!registryIds.includes(id)) problems.push(`${id}: a restored root that the workspace record does not list`)
    }
    const elsewhere = new Set()
    for (const [id, record] of Object.entries(state.tables?.workspaces ?? {})) {
      if (id === workspaceId) continue
      for (const sessionId of record.sessionIds ?? []) elsewhere.add(sessionId)
    }
    for (const id of registryIds) {
      if (elsewhere.has(id)) problems.push(`${id}: recorded in this workspace AND in another one`)
    }
  }
}

const report = {
  ok: problems.length === 0,
  workspace,
  projectDir,
  dshHome,
  workspaceId,
  roots: logs.filter((log) => log.role === 'root').length,
  subagents: logs.filter((log) => log.role === 'subagent').length,
  registryEntries: registryIds.length,
  logs: logs.map((log) => ({ id: log.id, role: log.role, events: log.events, parent: log.header.parentSession ?? null })),
  problems,
}

if (args.json) {
  out(JSON.stringify(report, null, 2))
} else {
  out(`workspace      : ${report.workspace}`)
  out(`project dir    : ${report.projectDir}`)
  out(`workspace id   : ${report.workspaceId ?? '(not registered)'}`)
  out(`sessions       : ${report.logs.length} (${report.roots} root, ${report.subagents} sub-agent)`)
  out(`registry       : ${report.registryEntries} root id(s) listed`)
  for (const log of report.logs) out(`  ${log.role.padEnd(8)} ${log.id}  events=${log.events}${log.parent ? `  parent=${log.parent}` : ''}`)
  if (report.ok) out('verdict        : OK — every restored log decodes, its directory matches its cwd, and membership agrees with the registry')
  else {
    out(`verdict        : ${report.problems.length} problem(s)`)
    for (const problem of report.problems) out(`  - ${problem}`)
  }
}
process.exit(report.ok ? 0 : 1)
