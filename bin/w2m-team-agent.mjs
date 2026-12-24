#!/usr/bin/env node
/**
 * w2m-team-agent — LoopForge Local equivalent, plus a thin CLI over the TeamAgent service.
 *
 *   w2m-team-agent quickstart [--repo <path>] [--state-dir <dir>] [--sop <id>] [--executor <id>] [--title <t>]
 *   w2m-team-agent status [--state-dir <dir>] [--repo <path>]
 *   w2m-team-agent local install [--target <dir>] [--hosts claude,codex,cursor,codebuddy,pi,dsh,hermes]
 *   w2m-team-agent run start <sopId> <prompt> [--repo <path>] [--state-dir <dir>] [--title <t>]
 *   w2m-team-agent run list|show|advance|pause|resume|takeover|cancel [runId]
 *   w2m-team-agent gate inbox | gate approve|rework|reject <gateId> [--comment <c>] [--by <who>]
 *   w2m-team-agent chat create|list|send <sessionId> <text>
 *   w2m-team-agent inbox | insights
 *
 * `local install` writes `/start-devflow` host files for the selected coding CLIs plus
 * `.team-agent/team-agent.json`, so the delivery flow can be triggered with
 * `/start-devflow "requirement"` without running any server.
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createTeamAgentService } from '../src/plugin/team-agent/service.mjs';

const HOSTS = ['claude', 'codex', 'cursor', 'codebuddy', 'pi', 'dsh', 'hermes'];

function hostFile(host) {
  const body = [
    '---',
    'description: Start a TeamAgent delivery flow (LoopForge Local style)',
    '---',
    '',
    '# /start-devflow',
    '',
    'Usage: `/start-devflow "<requirement>"`',
    '',
    'Steps:',
    '1. Read `.team-agent/team-agent.json` for the local TeamAgent state dir and repo path.',
    '2. Run `w2m-team-agent run start backend "<requirement>" --repo <repoPath>` (or choose the SOP named in the config).',
    '3. If the run stops at a human gate, show the gate prompt and run `w2m-team-agent gate approve <gateId> --comment "<note>"` once the human approves.',
    '4. Report the run id, node statuses, artifacts under `<stateDir>/team-agent/runs/<runId>/artifacts/` and the final status.',
    '',
  ].join('\n');
  if (host === 'claude') return { path: '.claude/commands/start-devflow.md', body };
  if (host === 'codex') return { path: '.codex/prompts/start-devflow.md', body };
  if (host === 'cursor') return { path: '.cursor/commands/start-devflow.md', body };
  if (host === 'codebuddy') return { path: '.codebuddy/commands/start-devflow.md', body };
  if (host === 'pi') return { path: '.pi/commands/start-devflow.md', body };
  if (host === 'dsh') return { path: '.dsh/skills/start-devflow/SKILL.md', body };
  return { path: '.hermes/skills/start-devflow/SKILL.md', body };
}

function cmdLocalInstall(options, _positionals) {
  const target = resolve(options.target ?? process.cwd());
  const hosts = String(options.hosts ?? HOSTS.join(','))
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const unknown = hosts.filter((host) => !HOSTS.includes(host));
  if (unknown.length > 0) {
    return { ok: false, code: 'TEAM_AGENT_INPUT_INVALID', detail: `unknown host(s): ${unknown.join(', ')}; choose from ${HOSTS.join(', ')}` };
  }
  const written = [];
  for (const host of hosts) {
    const file = hostFile(host);
    const full = join(target, file.path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, file.body, 'utf8');
    written.push(file.path);
  }
  const config = {
    schema: 'w2m.team-agent/1',
    stateDir: options['state-dir'] ?? join(target, '.team-agent', 'state'),
    repoPath: options.repo ?? target,
    defaultSop: options.sop ?? 'backend',
    mode: options.mode ?? 'novice',
    trigger: '/start-devflow',
    hosts,
  };
  const configPath = join(target, '.team-agent', 'team-agent.json');
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  written.push('.team-agent/team-agent.json');
  return { ok: true, target, hosts, written, config };
}

async function main() {
  const { values: options, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'state-dir': { type: 'string' },
      repo: { type: 'string' },
      target: { type: 'string' },
      hosts: { type: 'string' },
      sop: { type: 'string' },
      executor: { type: 'string' },
      mode: { type: 'string' },
      title: { type: 'string' },
      comment: { type: 'string' },
      by: { type: 'string' },
      status: { type: 'string' },
      sandbox: { type: 'string' },
      'sandbox-mode': { type: 'string' },
      json: { type: 'boolean' },
    },
  });
  const [command, sub, ...rest] = positionals;
  if (!command || command === 'help' || command === '--help') {
    process.stdout.write(
      [
        'w2m-team-agent — TeamAgent CLI (LoopForge Local style)',
        '',
        '  quickstart [--repo <path>] [--state-dir <dir>] [--sop <id>] [--executor <id>] [--title <t>]',
        '  status [--state-dir <dir>] [--repo <path>]',
        '  local install [--target <dir>] [--hosts claude,codex,cursor,codebuddy,pi,dsh,hermes]',
        '  run start <sopId> <prompt> [--repo <path>] [--title <t>]',
        '  run list | run show <runId> | run advance <runId> | run pause|resume|takeover|cancel <runId>',
        '  gate inbox | gate approve|rework|reject <gateId> [--comment <c>] [--by <who>]',
        '  chat create | chat list | chat send <sessionId> <text>',
        '  inbox | insights',
        '',
      ].join('\n'),
    );
    return 0;
  }
  if (command === 'local' && sub === 'install') {
    const result = cmdLocalInstall(options, rest);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : 1;
  }
  if (command === 'quickstart') {
    const repo = resolve(options.repo ?? process.cwd());
    if (!existsSync(repo)) {
      const missing = { ok: false, code: 'TEAM_AGENT_INPUT_INVALID', detail: `repo path not found: ${repo}` };
      process.stdout.write(`${JSON.stringify(missing, null, 2)}\n`);
      return 1;
    }
    const quick = createTeamAgentService({
      mode: 'novice',
      stateDir: options['state-dir'],
      repoPath: repo,
      sandboxMode: options.sandbox ?? options['sandbox-mode'] ?? 'local',
      permissionMode: 'confirm',
    });
    const quickResult = await quick.dispatch('chat.quickstart', {
      repoPath: repo,
      title: options.title,
      executor: options.executor,
      sopId: options.sop ?? 'backend',
      actor: options.by ?? 'cli',
    });
    process.stdout.write(`${JSON.stringify(quickResult, null, 2)}\n`);
    return quickResult?.ok === false ? 1 : 0;
  }
  const service = createTeamAgentService({
    mode: options.mode ?? 'novice',
    stateDir: options['state-dir'],
    repoPath: options.repo ?? '',
    sandboxMode: options.sandbox ?? options['sandbox-mode'] ?? 'auto',
  });
  let result;
  if (command === 'status') result = await service.status();
  else if (command === 'inbox') result = await service.inbox();
  else if (command === 'insights') result = await service.cost.insights();
  else if (command === 'run') {
    const [arg1, ...tail] = rest;
    if (sub === 'start') {
      const prompt = tail.join(' ').trim();
      const started = await service.dispatch('run.start', { sopId: arg1, prompt, title: options.title, repoPath: options.repo, actor: options.by ?? 'cli' });
      result = started;
    } else if (sub === 'list') result = await service.engine.listRuns({ status: options.status });
    else if (sub === 'show') result = await service.engine.loadRun(arg1);
    else if (sub === 'advance') result = await service.engine.advance(arg1);
    else if (sub === 'pause') result = await service.engine.pauseRun(arg1, { by: options.by ?? 'cli' });
    else if (sub === 'resume') result = await service.engine.resumeRun(arg1, { by: options.by ?? 'cli' });
    else if (sub === 'takeover') result = await service.engine.takeoverRun(arg1, { by: options.by ?? 'cli' });
    else if (sub === 'cancel') result = await service.engine.cancelRun(arg1, { by: options.by ?? 'cli', reason: options.comment ?? '' });
    else result = { ok: false, code: 'TEAM_AGENT_INPUT_INVALID', detail: `unknown run subcommand ${sub}` };
  } else if (command === 'gate') {
    const [gateId] = rest;
    if (sub === 'inbox' || sub === undefined) result = await service.engine.listGates({ status: options.status ?? 'pending' });
    else if (['approve', 'approved', 'rework', 'reject', 'rejected'].includes(sub)) {
      const decision = sub === 'approve' ? 'approved' : sub === 'reject' ? 'rejected' : sub === 'approved' ? 'approved' : sub === 'rejected' ? 'rejected' : sub;
      result = await service.engine.decideGate(gateId, { decision, by: options.by ?? 'cli', comment: options.comment ?? '' });
    } else result = { ok: false, code: 'TEAM_AGENT_INPUT_INVALID', detail: `unknown gate subcommand ${sub}` };
  } else if (command === 'chat') {
    if (sub === 'create') result = service.chat.createSession({ title: options.title, repoPath: options.repo });
    else if (sub === 'list') result = service.chat.listSessions();
    else if (sub === 'send') {
      const [sessionId, ...textParts] = rest;
      result = await service.chat.sendMessage(sessionId, { text: textParts.join(' '), author: options.by ?? 'cli' });
    } else result = { ok: false, code: 'TEAM_AGENT_INPUT_INVALID', detail: `unknown chat subcommand ${sub}` };
  } else {
    result = { ok: false, code: 'TEAM_AGENT_INPUT_INVALID', detail: `unknown command ${command}` };
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result?.ok === false ? 1 : 0;
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
      process.exitCode = 1;
    });
}

export { cmdLocalInstall, hostFile, HOSTS };
void existsSync;