# P2P pool 配置与舰队验收（3.8.9）

3.8.9 把 WebRTC pool 的持久配置从 `cordis.patch.yml` 移到独立文件，避免 DSH 的 profile
收敛脚本把 `dsh-p2p-webrtc.config` 重写掉。独立文件不随 profile 收敛变化，也不进入
profile 备份/恢复链。

## 文件

`$DSH_HOME/w2m/webrtc-pool.json`，目录 `0700`、文件 `0600`，原子写入。格式：

```json
{
  "format": "w2m-webrtc-pool/1",
  "updated_at": "2026-12-02T00:00:00.000Z",
  "mode": "pool",
  "autoStart": true,
  "signalUrl": "ws://signal.example:8790/w2m/webrtc",
  "signalToken": "<token>",
  "providerCwd": "/path/to/w2m-webrtc-provider",
  "providerArgs": ["/path/to/w2m-webrtc-provider/node-datachannel-provider.mjs"],
  "turnServers": [{ "urls": ["turn:turn.example:3479"], "username": "...", "credential": "..." }]
}
```

`providerCommand` 可以省略；3.8.9 的启动器会自动探测能加载 `node-datachannel` 的 Node。
如果保留，必须是 Node 可执行文件；旧的 `/Users/.../bin/node` 固定路径会在迁移时被移除。

## 配置源顺序

按字段合并，高优先级已有值不被低优先级覆盖：

1. profile `dsh-p2p-webrtc.config`；
2. `$DSH_HOME/w2m/webrtc-pool.json`；
3. `W2M_WEBRTC_SIGNAL_URL` / `W2M_WEBRTC_SIGNAL_TOKEN`。

三层都没有 `signalUrl` 时 pool 构建返回 `WEBRTC_POOL_CONFIG_MISSING`，detail 指向
`w2m p2p setup`；不再返回泛化的 `WEBRTC_POOL_BAD_CONFIG`。`config_source` 记录
signalUrl 的实际来源（`profile` / `config_file` / `env` / `none`）。

`autoStart` 是启用开关而不是普通字段：任意来源为 `true` 即启用，避免旧的 profile
默认 `autoStart: false` 覆盖独立文件里的启用意图；要彻底关闭，移除所有来源的 `true`。
3.8.9 的包默认 patch 不再写 `autoStart: false`。

## 迁移

有 profile 备份的机器：

```bash
w2m p2p setup --from-backup
```

扫描 `profiles/*/cordis.patch.yml.bak-*`，选择 mtime 最新且包含完整
`dsh-p2p-webrtc` 段的备份，写入独立文件；备份中指向旧 Doubao Node 的
`providerCommand` 会被删除。

没有备份的机器，一次性注入 token：

```bash
w2m p2p setup --signal-url ws://43.142.74.71:8790/w2m/webrtc --token-stdin \
  --provider-cwd /path/to/w2m-webrtc-provider \
  --provider-arg /path/to/w2m-webrtc-provider/node-datachannel-provider.mjs
```

`--token-stdin` 从标准输入读取 token，避免进入 shell history；`--token` 仅用于测试或
非交互环境。`--dry-run` 只打印将写入的配置（token 已脱敏），不落盘。

## Provider Node 启动器

启动 provider 前按顺序探测：

1. `W2M_PROVIDER_NODE`；
2. profile 中显式的 Node 型 `providerCommand`；
3. 最新 Doubao runtime Node（macOS `sandbox_runtime/bases/*/bin/node`，
   Windows `bases/*/node/node.exe`）；
4. PATH 中的 `node`；
5. DSH runtime Node / 当前 `process.execPath`。

每个候选执行一次 `require('node-datachannel')` 子进程探针；第一个成功的用于启动。
全部失败返回 `WEBRTC_PROVIDER_NODE_INCOMPATIBLE`，`detail` 和 `candidates` 列出每个候选的
失败原因。原生 engine 二进制不会被当成 Node 探测或替换。

## 舰队验收

每台机器升级后执行：

```bash
w2m p2p doctor --json
```

关键字段：

| 字段 | 含义 |
| --- | --- |
| `signal_ws_join` | 信令 WebSocket 能否 join |
| `token_valid` | join 成功即视为 token 通过（失败时看 `signal_detail`） |
| `provider_addon` | 是否有 Node 能加载 `node-datachannel` |
| `provider_node` / `provider_node_source` | 选中的 Node 与来源 |
| `device_key` / `peer_key` | 公钥指纹，不是密钥本体 |
| `turn_allocation` | TURN Allocate 探针结果；未配置时为 `checked:false` |
| `pool_ready` | 配置 + machine_id + device key + 信令 join + provider addon 全过 |
| `peers` | `p2p-residency.json` 中登记的 peer |
| `backup_found` / `config_source` | 迁移来源证据 |

`pool_ready` 是单机就绪，不等于真实 peer 已打通。舰队验收还要求至少一对真实 peer
完成连接；矩阵中逐机记录 `pool_ready`，并单独记录真实 pair 的探测结果。

## 安全

- token 不写入日志、不打印在 `setup` 输出、不进入 `doctor` 输出；`signal_url` 查询参数
  会被脱敏。
- 独立文件权限必须为 `0600`；doctor 在 POSIX 上对 group/other 可读发出 warning。
- `setup` 不修改 `cordis.patch.yml`，也不触碰 DSH 客户端 profile。
