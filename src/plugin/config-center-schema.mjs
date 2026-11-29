/**
 * The operator-facing parameter catalogue behind the settings page.
 *
 * One declaration per row field, so the page, the write validator and the
 * "which knobs exist" answer cannot drift apart. The previous inventory was a
 * hand-written Markdown table: accurate on the day it was written and invisible
 * to the UI. This file is the same information in the form the route and the
 * page actually consume.
 *
 * `writable: false` is deliberate, not an oversight: credentials that have a
 * dedicated write path (`fleetKey`), values whose YAML shape is a nested block
 * we cannot safely rewrite, and protocol constants are shown read-only with the
 * reason attached. Everything else is editable through the page.
 */

/** @typedef {'string'|'secret'|'boolean'|'int'|'number'|'enum'|'stringArray'|'json'} FieldType */

const f = (key, label, type, def, extra = {}) => ({ key, label, type, default: def, ...extra });
const s = (key, label, def = '', extra = {}) => f(key, label, 'string', def, extra);
const sec = (key, label, def = '', extra = {}) => f(key, label, 'secret', def, extra);
const b = (key, label, def, extra = {}) => f(key, label, 'boolean', def, extra);
const i = (key, label, def, min, max, extra = {}) => f(key, label, 'int', def, { min, max, ...extra });
const n = (key, label, def, min, max, extra = {}) => f(key, label, 'number', def, { min, max, ...extra });
const e = (key, label, def, values, extra = {}) => f(key, label, 'enum', def, { values, ...extra });
const a = (key, label, def = [], extra = {}) => f(key, label, 'stringArray', def, extra);
const j = (key, label, def, extra = {}) => f(key, label, 'json', def, extra);

/** The rows a settings page may edit. Each id is the `id:` in cordis.patch.yml. */
export const CONFIG_GROUPS = Object.freeze([
  {
    id: 'w2m',
    title: '主插件 w2m',
    note: '编队、身份与主传输。`fleetKey` 由「编队绑定」页写入独立文件；这里只读。',
    fields: [
      s('rabbitUrl', 'Relay 地址', '', { note: '空 = 按设备身份解析，再退到 W2M_RABBIT_URL。' }),
      sec('operatorToken', 'Operator Token', '', { note: '只写不读；保存后页面只显示「已配置」。' }),
      b('autoStartAgent', '随行启动 Agent', true),
      s('machineName', '机器名', '', { note: '空 = 设备名。' }),
      a('allowedCommands', '允许代执行命令', []),
      e('p2pMode', 'P2P 模式', 'auto', ['auto', 'direct', 'relay']),
      a('stunServers', 'STUN 服务器', []),
      s('stateDir', '状态目录', '', { note: '空 = <DSH_HOME>/xclient。' }),
      s('projectDir', '项目目录', '', { note: '空 = 宿主进程 cwd。' }),
      j('showMe', 'ShowMe 结果可视化', { enabled: true, html: true, maxMarkdownChars: 20000, maxHtmlBytes: 262144, artifactDir: '' }, { note: 'JSON 对象；enabled=false 关闭自动可视化，html=false 不写 artifact，artifactDir 空 = <stateDir>/show-me。' }),
      sec('fleetKey', '编队 Key', '', { writable: false, note: '由「编队绑定」页写入独立 fleet-config.json，避免两处真源。' }),
      e('fleetKeyPolicy', '编队 Key 策略', 'home', ['home', 'account', 'config']),
    ],
  },
  {
    id: 'dsh-desktop',
    title: '远程桌面 dsh-desktop',
    defaultDisabled: true,
    note: 'row 是默认值；面板写入 remote-view.json 后以面板为准。',
    fields: [
      e('transport', '传输方式', 'webrtc', ['webrtc', 'auto', 'relay'], { note: '非法值会回退 webrtc 并显示 warning。' }),
      b('allowLegacyP2P', '允许旧 UDP 直连', false, { note: '仅 auto 模式使用。' }),
      i('prepareTimeoutMs', '准备超时 (ms)', 15000, 1, 600000),
      i('handshakeTimeoutMs', '握手超时 (ms)', 10000, 1, 600000),
      i('ackPollMs', 'Ack 轮询间隔 (ms)', 300, 1, 60000),
      i('punchAttempts', 'P2P 打通重试次数', 3, 1, 10),
      i('punchBackoffMs', 'P2P 退避基数 (ms)', 700, 100, 10000),
    ],
  },
  {
    id: 'dsh-p2p-webrtc',
    title: 'WebRTC 共享池 dsh-p2p-webrtc',
    defaultDisabled: true,
    note: '外部 provider 需要独立进程；`providerCommand` 属于高权限字段。',
    fields: [
      e('mode', '池模式', 'pool', ['pool', 'single']),
      b('autoStart', '挂载时自动启动', false),
      s('rabbitUrl', 'Relay 地址', '', { note: '空 = device.json 的 rabbit_url。' }),
      s('signalUrl', '信令 URL', '', { note: 'ws:// 或 wss://。' }),
      sec('signalToken', '信令 Token', '', { note: '只写不读。' }),
      s('room', '房间名前缀', 'w2m'),
      e('role', '角色', '', ['', 'host', 'client'], { note: '空 = 启动时按 pair 角色解析。' }),
      s('peerId', 'Peer ID', ''),
      s('peerMachineId', 'Peer Machine ID', ''),
      s('machineId', '本机 Machine ID', '', { note: '空 = 设备身份。' }),
      s('peerPublicKey', 'Peer 公钥', ''),
      j('peerKeys', 'Peer 公钥表', {}, { note: 'JSON 对象；只接受字符串值。' }),
      s('deviceKeyDir', '设备密钥目录', ''),
      s('deviceKeyFile', '设备密钥文件', ''),
      b('allowCreateDeviceKey', '允许创建设备密钥', false, { note: '默认不允许；无 key 时返回明确缺失码。' }),
      s('providerCommand', 'Provider 命令', '', { danger: true, note: '会启动外部进程；只填写可信可执行文件。' }),
      a('providerArgs', 'Provider 参数', []),
      s('providerCwd', 'Provider 工作目录', ''),
      j('providerEnv', 'Provider 环境变量', {}, { note: 'JSON 对象。' }),
      j('iceServers', 'ICE 服务器', [], { note: 'JSON 数组，元素形状 {urls, username?, credential?}。' }),
      j('turnServers', 'TURN 服务器', [], { note: 'JSON 数组，元素形状 {urls, username?, credential?}。' }),
      e('turnPolicy', 'TURN 策略', 'balanced', ['balanced', 'primary']),
      b('preferP2p', '优先 P2P', true),
      b('allowRelay', '允许 Relay', true),
      i('maxRttMs', '最大 RTT (ms)', 350, 1, 60000),
      i('connectTimeoutMs', '连接超时 (ms)', 30000, 1, 600000),
      i('handshakeTimeoutMs', '握手超时 (ms)', 15000, 1, 600000),
      i('peerTimeoutMs', 'Peer 等待超时 (ms)', 20000, 1, 600000),
      i('statsPollMs', '统计轮询 (ms)', 2000, 0, 600000),
      i('maxFragmentBytes', '最大分片字节', 16384, 64, 1048576, { note: '仍受通道 tier 上限约束，只能在上限内调。' }),
    ],
  },
  {
    id: 'dsh-p2p-v2',
    title: 'P2P V2 文件面 dsh-p2p-v2',
    defaultDisabled: true,
    note: 'WebTorrent 引擎需显式提供；默认关闭 tracker/DHT/LSD。',
    fields: [
      s('webTorrentModule', 'WebTorrent 模块', 'webtorrent'),
      s('stateDir', '状态目录', '', { note: '空 = <DSH_HOME>/p2p-v2。' }),
      s('downloadRoot', '下载根', '', { note: '空 = <stateDir>/downloads。' }),
      s('projectDir', '项目目录', '', { note: '空 = 宿主 cwd。' }),
      e('allowedRootsMode', '允许根模式', 'default', ['default', 'strict', 'explicit']),
      a('allowedRoots', '允许根列表', []),
      a('trackers', 'Tracker 列表', []),
      b('allowNativeTrackers', '允许原生 Tracker/DHT', false, { danger: true }),
      i('maxShares', '最大共享数', 8, 1, 1024),
      i('maxPeersPerShare', '每共享最大 Peer', 16, 1, 1024),
      i('maxConns', '最大连接数', 32, 1, 4096),
      i('maxFileBytes', '单文件上限 (B)', 10737418240, 1, Number.MAX_SAFE_INTEGER),
      i('maxDownloadBytes', '单下载上限 (B)', 10737418240, 1, Number.MAX_SAFE_INTEGER),
      i('maxFramesPerSecond', '最大帧率', 2048, 0, 100000),
      i('maxBufferedBytes', '最大缓冲 (B)', 4194304, 0, Number.MAX_SAFE_INTEGER),
      i('readyTimeoutMs', '就绪超时 (ms)', 30000, 1000, 600000),
      i('metadataTimeoutMs', '元数据超时 (ms)', 10000, 1000, 600000),
      i('writeTimeoutMs', '写入超时 (ms)', 15000, 1000, 600000),
    ],
  },
  {
    id: 'dsh-teams',
    title: '编队协同 dsh-teams',
    defaultDisabled: true,
    note: '控制面走 Relay；大数据走 WebRTC，33 次是硬上限。',
    fields: [
      s('rabbitUrl', 'Relay 地址', ''),
      s('stateDir', '状态目录', ''),
      s('deviceFile', '设备文件', '', { note: '空 = <DSH_HOME>/xclient/device.json。' }),
      s('projectId', '项目 ID', 'default'),
      i('staleAfterMs', '过期阈值 (ms)', 90000, 1000, 86400000),
      i('dataMaxAttempts', '数据面最大尝试', 33, 1, 33, { note: '硬上限 33，只能调低。' }),
      i('dataRetryDelayMs', '数据面重试延迟 (ms)', 1000, 0, 5000),
      b('autoStart', '挂载时自动启动', false),
    ],
  },
  {
    id: 'dsh-fix',
    title: '自修复 dsh-fix',
    fields: [
      i('maxRepairsPerTurn', '每轮最大修复', 3, 1, 100),
      s('objectsRoot', '对象根目录', '', { note: '空 = <DSH_HOME>/xclient/image-objects。' }),
      s('statePath', '状态文件', '', { note: '空 = <DSH_HOME>/xclient/dsh-fix-state.json。' }),
    ],
  },
  {
    id: 'dsh-backup',
    title: '备份&还原 dsh-backup',
    defaultDisabled: true,
    note: '定时、内容寻址的备份仓库。row 默认停用；启用后才会按计划写盘。',
    fields: [
      s('backupDir', '备份目录', 'D:\\DeepSeekHarness\\BackUP', { note: '空 = 平台默认备份目录。' }),
      a('backupTimes', '备份时间', ['22:00:00'], { note: '每项 HH:mm:ss；按 backupTimeZone 解释。' }),
      s('backupTimeZone', '备份时区', 'Asia/Shanghai', { note: 'IANA 时区名。' }),
      e('backupScope', '备份会话范围', 'all', ['all', 'active', 'archived', 'selected']),
      i('keepOldPerSession', '每会话保留旧版本', 10, 0, 1000, { note: '0 = 不按数量保留。' }),
      i('backupOldVersionDays', '旧版本保留天数', 0, 0, 3650, { note: '0 = 只按数量规则，不按天数清理。' }),
      i('backupFullCopyMaxMb', '整文件副本上限 (MB)', 300, 0, 1000000, { note: '0 = 不设上限；仅 backupOldFormat=full 时使用。' }),
      n('backupOldUsageReminderGb', 'old/ 增长提醒 (GB)', 10, 0, 1024, { note: '0 = 关闭提醒；不是容量上限。' }),
      b('backupCatchUpOnStart', '挂载时补跑漏槽', false, { note: '默认 false：只记录 pending_catch_up，排下一槽。' }),
      i('backupCatchUpMs', '漏槽补跑窗口 (ms)', 5400000, 0, 86400000, { note: '默认 90 分钟；只影响漏槽判定。' }),
      i('backupMaxHeapMb', '备份堆上限 (MB)', 1536, 0, 32768, { note: '0 = 关闭内存护栏。' }),
      i('backupWorkerTimeoutMs', '备份 worker 超时 (ms)', 1800000, 1, 86400000, { note: '超过即 BACKUP_WORKER_TIMEOUT，不会无限占用线程。' }),
      e('backupRuntimeVerify', '运行时终审', 'nightly', ['off', 'nightly']),
      a('backupScopes', '备份范围', ['sessions', 'attachments', 'registry', 'config', 'state', 'restore_copies'], { values: ['sessions', 'attachments', 'registry', 'config', 'state', 'restore_copies'], note: '只能是这些 scope；默认全部。' }),
      b('backupIncludeSecrets', '包含凭据', false, { danger: true, note: 'P1 默认关闭；只在备份仓库可信时开启。' }),
      e('backupOldFormat', '旧版本形态', 'full', ['records', 'full'], { note: 'records 只留去重记录；full 额外写整文件副本。' }),
      e('backupEncryption', '仓库加密', 'none', ['none', 'sealed'], { note: '只影响新建仓库；sealed 需要账户/机器/PIN 信封。' }),
      b('backupAccountBinding', '账户绑定解锁', true, { note: '只对 sealed 仓库生效。' }),
      s('backupMirrorDir', '镜像目录', '', { note: '空 = 不做异地镜像；非空路径由引擎做包含性检查。' }),
      b('backupMachineKey', '机器密钥绑定', true, { danger: true, note: '关闭会降低 sealed 仓库的机器绑定保护。' }),
      b('backupFutureAppend', '未来追加模拟', true, { note: '关闭可换取速度，但少一项兼容性信号。' }),
    ],
  },
  {
    id: 'dsh-backup-plugin',
    title: '备份工具 dsh-backup-plugin',
    defaultDisabled: true,
    note: '无定时器的独立 ZIP 归档工具面；与 dsh-backup 仓库可以共存。',
    fields: [
      s('backupRoot', '归档根目录', '', { note: '空 = <DSH_HOME>/backups/w2m-dsh-backup-plugin。' }),
      b('includeProject', '包含项目', true),
      b('includeSessions', '包含会话', true),
      b('includeProfile', '包含 profile', false, { note: 'profile 含凭据风险；默认关闭。' }),
      i('keepBackups', '保留归档数', 0, 0, 10000, { note: '0 = 保留全部；正整数才按数量清理。' }),
      i('maxFileBytes', '单文件上限 (B)', 67108864, 1, Number.MAX_SAFE_INTEGER, { note: '超限文件跳过，不截断。' }),
    ],
  },
  {
    id: 'dsh-gpw-v2',
    title: 'GPW V2 dsh-gpw-v2',
    defaultDisabled: true,
    note: '五级权限梯；与 dsh-gpw 只应启用一个。',
    fields: [
      b('requireFullAccess', '仅完全权限生效', true),
      i('blueDelayMs', '蓝级延迟 (ms)', 60000, 1, 86400000),
      i('grayDelayMs', '灰级延迟 (ms)', 600000, 1, 86400000),
      i('yellowTimeoutMs', '黄级等待 (ms)', 0, 0, 86400000, { note: '0 = 永久等待操作员。' }),
      a('whitelist', '白名单', []),
      a('blacklist', '黑名单', []),
    ],
  },
  {
    id: 'dsh-gpw',
    title: 'GPW V1 dsh-gpw',
    defaultDisabled: true,
    note: 'v1 兼容行；与 dsh-gpw-v2 只应启用一个。',
    fields: [
      i('maxPerWindow', '窗口内最大次数', 10, 1, 1000),
      i('windowMs', '窗口长度 (ms)', 60000, 1, 86400000),
      i('minGapMs', '最小间隔 (ms)', 3000, 0, 86400000),
      i('pendingTimeoutMs', '待审批超时 (ms)', 120000, 0, 86400000),
      b('requireFullAccess', '仅完全权限生效', true),
      a('whitelist', '白名单', []),
      a('blacklist', '黑名单', []),
    ],
  },
]);

/** Flat lookup keyed by `row.key`, used by the write path. */
export const CONFIG_FIELDS = new Map();
for (const group of CONFIG_GROUPS) {
  for (const field of group.fields) CONFIG_FIELDS.set(group.id + '.' + field.key, { group, field });
}

/** A summary the page can show without walking the groups itself. */
export function summarizeConfigGroups() {
  let fields = 0;
  let writable = 0;
  let readOnly = 0;
  for (const group of CONFIG_GROUPS) {
    for (const field of group.fields) {
      fields += 1;
      if (field.writable === false) readOnly += 1;
      else writable += 1;
    }
  }
  return { groups: CONFIG_GROUPS.length, fields, writable, read_only: readOnly };
}

/**
 * Validate one value against its declaration. Returns null or a human reason.
 * Bounds are enforced here, not clamped: a settings page that silently turns
 * 999 into 10 teaches the operator that the value they typed is in effect.
 */
export function validateConfigValue(field, value) {
  if (field === null || typeof field !== 'object') return 'unknown field';
  switch (field.type) {
    case 'secret':
    case 'string':
      if (typeof value !== 'string') return 'must be a string';
      if (/[\r\n]/.test(value)) return 'must not contain a newline';
      if (value.length > 8192) return 'must be at most 8192 characters';
      return null;
    case 'boolean':
      return typeof value === 'boolean' ? null : 'must be true or false';
    case 'int':
      if (!Number.isInteger(value)) return 'must be an integer';
      if (typeof field.min === 'number' && value < field.min) return `must be >= ${field.min}`;
      if (typeof field.max === 'number' && value > field.max) return `must be <= ${field.max}`;
      return null;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return 'must be a finite number';
      if (typeof field.min === 'number' && value < field.min) return `must be >= ${field.min}`;
      if (typeof field.max === 'number' && value > field.max) return `must be <= ${field.max}`;
      return null;
    case 'enum':
      return Array.isArray(field.values) && field.values.includes(value)
        ? null
        : `must be one of ${(field.values ?? []).map((v) => JSON.stringify(v)).join(', ')}`;
    case 'stringArray':
      if (!Array.isArray(value)) return 'must be an array of strings';
      if (value.length > 200) return 'must contain at most 200 entries';
      if (value.some((entry) => typeof entry !== 'string' || /[\r\n]/.test(entry) || entry.length > 2048)) {
        return 'every entry must be a single-line string of at most 2048 characters';
      }
      if (Array.isArray(field.values) && value.some((entry) => !field.values.includes(entry))) {
        return `every entry must be one of ${field.values.join(', ')}`;
      }
      return null;
    case 'json':
      if (value === undefined) return 'must be JSON-serializable';
      try {
        JSON.stringify(value);
      } catch {
        return 'must be JSON-serializable';
      }
      return null;
    default:
      return 'unknown field type';
  }
}

