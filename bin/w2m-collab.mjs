#!/usr/bin/env node
/**
 * W4 协作服务端进程入口 `w2m-collab`（§3.1）。
 *
 * 职责：解析启动参数 → 校验配置组合 → 构造 `createCollabApp()` → 监听端口 →
 * 注册 SIGTERM/SIGINT 优雅关闭。本文件不写路由表、不持有域状态。
 *
 * 退出码：0 优雅关闭完成；1 运行期致命错误；2 启动参数 / 配置组合非法；
 * 3 状态目录恢复失败；4 端口 / 地址已被占用。
 */

import fs from 'node:fs';

import { validateEd25519PublicKey } from '../src/relay/auth/envelope.mjs';
import { createCollabApp } from '../src/collab/app.mjs';

const DEFAULTS = {
  host: '127.0.0.1',
  port: 8800,
  state: '/var/lib/w2m/collab',
  publicUrl: 'https://fleet.geefish.cn',
  shadow: false,
};

const FLAGS = new Set(['--shadow']);
const VALUE_ARGS = new Set([
  '--host',
  '--port',
  '--state',
  '--public-url',
  '--operator-pubkey',
  '--tls-cert',
  '--tls-key',
  '--metrics-listen',
]);

function parseArgs(argv) {
  const parsed = { errors: [], seen: new Set() };
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      parsed.errors.push({ code: 'R-BOOT-6', message: `unexpected argument: ${arg}` });
      continue;
    }
    const [key, inlineValue] = arg.split('=');
    if (parsed.seen.has(key)) {
      parsed.errors.push({ code: 'R-BOOT-6', message: `duplicate argument: ${key}` });
      continue;
    }
    parsed.seen.add(key);

    if (FLAGS.has(key)) {
      options[key.slice(2).replace(/-/g, '_')] = true;
      continue;
    }
    if (!VALUE_ARGS.has(key)) {
      parsed.errors.push({ code: 'R-BOOT-6', message: `unknown argument: ${key}` });
      continue;
    }
    let value = inlineValue;
    if (value === undefined) {
      i += 1;
      value = argv[i];
    }
    if (value === undefined || value.startsWith('--')) {
      parsed.errors.push({ code: 'R-BOOT-6', message: `missing value for ${key}` });
      continue;
    }
    options[key.slice(2).replace(/-/g, '_')] = value;
  }
  return { options, errors: parsed.errors };
}

function failBoot(message, code = 2) {
  process.stderr.write(`w2m-collab: ${message}\n`);
  process.exit(code);
}

function main() {
  const { options, errors } = parseArgs(process.argv.slice(2));
  if (errors.length > 0) {
    for (const err of errors) process.stderr.write(`w2m-collab [${err.code}]: ${err.message}\n`);
    process.exit(2);
  }

  const host = options.host ?? DEFAULTS.host;
  const portRaw = options.port ?? String(DEFAULTS.port);
  const stateDir = options.state ?? DEFAULTS.state;
  const publicUrl = options.public_url ?? DEFAULTS.publicUrl;
  const shadow = options.shadow === true;
  const tlsCert = options.tls_cert ?? null;
  const tlsKey = options.tls_key ?? null;

  // R-BOOT-2：TLS 证书与私钥必须成对出现。
  if ((tlsCert === null) !== (tlsKey === null)) {
    failBoot('--tls-cert and --tls-key must be provided together', 2);
  }
  const tlsEnabled = tlsCert !== null && tlsKey !== null;

  // R-BOOT-1：绑 0.0.0.0 必须同时提供 TLS，否则拒绝。
  if (host === '0.0.0.0' && !tlsEnabled) {
    failBoot('refusing to bind 0.0.0.0 without TLS (use --tls-cert/--tls-key or bind a loopback address)', 2);
  }

  // R-BOOT-3：端口必须是 1..65535 整数。
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    failBoot(`--port must be an integer in 1..65535, got: ${portRaw}`, 2);
  }

  // R-BOOT-4：状态目录必须可创建 / 可写。
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.accessSync(stateDir, fs.constants.W_OK);
  } catch {
    failBoot(`state directory is not writable: ${stateDir}`, 2);
  }

  // R-BOOT-5：操作员引导公钥必须可解析为 Ed25519 公钥。
  let operatorPubkeyPem = null;
  if (options.operator_pubkey) {
    let pem;
    try {
      pem = fs.readFileSync(options.operator_pubkey, 'utf8');
    } catch {
      failBoot(`cannot read operator pubkey file: ${options.operator_pubkey}`, 2);
    }
    const validated = validateEd25519PublicKey(pem);
    if (!validated.ok) {
      failBoot('operator pubkey is not a valid Ed25519 SPKI public key', 2);
    }
    operatorPubkeyPem = pem;
  }

  let app;
  try {
    app = createCollabApp({
      stateDir,
      host,
      port,
      publicUrl,
      operatorPubkeyPem,
      shadow,
    });
  } catch (err) {
    process.stderr.write(`w2m-collab: failed to assemble app: ${err?.message ?? err}\n`);
    process.exit(3);
  }

  let stopping = false;

  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    try {
      await app.stop();
      process.exit(0);
    } catch (err) {
      process.stderr.write(`w2m-collab: shutdown error: ${err?.message ?? err}\n`);
      process.exit(1);
    }
    void signal;
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  app.start()
    .then(({ listenInfo }) => {
      process.stdout.write(`w2m-collab listening on ${listenInfo.host}:${listenInfo.port} (state=${stateDir}, public_url=${publicUrl})\n`);
    })
    .catch((err) => {
      if (err?.code === 'EADDRINUSE') {
        process.stderr.write(`w2m-collab: port ${port} already in use\n`);
        process.exit(4);
      }
      if (err?.recoveryFailed === true) {
        process.stderr.write(`w2m-collab: state recovery failed: ${err?.message ?? err}\n`);
        process.exit(3);
      }
      process.stderr.write(`w2m-collab: fatal: ${err?.message ?? err}\n`);
      process.exit(1);
    });
}

main();
