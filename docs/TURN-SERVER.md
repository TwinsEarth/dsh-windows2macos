# TURN（coturn）部署与使用口径

> 目标：让配对矩阵里的 `degraded` 档不再永远为空 —— 跨网络直连已实测全灭，要更快只能走 TURN。
> 红线：**TURN 只承载指令、API、SDK 元数据**（指令、状态、计数、哈希、错误码、机器标识）；
> 代码、patch、产物、截图、日志、会话正文一律不得过 TURN。

## 1. 落点

| 项 | 值 |
|---|---|
| 主机 | `43.166.20.228`（腾讯云 Debian 12，hostname `VM-0-5-debian`） |
| 角色边界 | 该机只作协作服务器 + TURN；信令/Relay 仍在 `43.142.74.71` |
| 内网地址 | `eth0 10.8.0.5/22`（NAT 后，公网为 `43.166.20.228`） |
| coturn | 4.6.1 'Gorst'，`systemctl is-active coturn` |
| 监听 | `10.8.0.5:3478/udp` |
| 中继段 | `49160–49200/udp`（`ufw` 已放行 v4+v6） |
| 配置 | `/etc/turnserver.conf`（root:turnserver 0640），改动前备份 `/root/turnserver.conf.bak-20261204` |
| 认证 | `lt-cred-mech`，`realm=w2m.fleet`，按机静态用户 `w2m-tof/hsd/im2a/mac/vm` |

## 2. 关键参数与理由

```ini
listening-port=3478
listening-ip=10.8.0.5
external-ip=43.166.20.228/10.8.0.5
relay-ip=10.8.0.5
min-port=49160
max-port=49200
fingerprint
lt-cred-mech
realm=w2m.fleet

max-bps=16384
max-allocate-lifetime=300
channel-lifetime=600
permission-lifetime=300
stale-nonce=600
user-quota=2
total-quota=12

no-tcp
no-tls
no-dtls
no-cli
no-multicast-peers
syslog
```

- `external-ip=公网/内网`：云主机 NAT，缺这一行 relay 候选会填内网地址，对端不可达。
- `no-udp-relay` 必须删除（原配置是纯 STUN 的根因之一）。
- `max-bps=16384`（16 KiB/s/会话）× `max-allocate-lifetime=300` ⇒ 单次分配每方向约 ≤4.9 MB 硬顶。
  coturn 没有“每会话总字节数”参数，总量只能靠这两项相乘约束；这是当前唯一的字节闸。
- `user-quota=2`：同一账号允许两次分配；对测时两端同账号会占满，排障时注意残留分配。
- 保留 `no-tcp/no-tls/no-dtls`：当前只开 UDP + 长期凭据，减少暴露面；要上 TLS 需另配证书与 5349。

## 3. 客户端怎么用（不改 DSH profile）

`resolvePoolConfig()` 的分层是 profile → `~/.dsh/w2m/webrtc-pool.json` → env，profile 优先级最高。
桌面端 profile 由 DSH 托管（红线：不直接编辑），因此新增**环境变量覆盖**：

```bash
export W2M_TURN_URL='turn:43.166.20.228:3478?transport=udp'
export W2M_TURN_USER='w2m-<机器>'      # tof / hsd / im2a / mac / vm
export W2M_TURN_PASS='<该机口令>'       # 见运维留存，不入库、不外传
export W2M_WEBRTC_SIGNAL_TOKEN='<信令 token>'
```

- `W2M_TURN_URL` 支持逗号分隔多个 `turn:`/`turns:` URL；只写 `stun:` 视为未设置。
- 覆盖发生在 profile/file 之后，`turn_source` 会变成 `env`；`allowRelay` 未显式关闭时置 true。
- `w2m p2p doctor --json` 的 `turn_allocation` 会按覆盖后的服务器探测。

验证：

```bash
node bin/w2m.mjs p2p doctor --json          # turn_allocation.ok = true 且 relay_candidates 有 typ relay
```

## 4. 内容闸（D14）

`src/agent/webrtc/turn-content-guard.mjs`：

- `TURN_MAX_FRAME_BYTES = 16 KiB`（复用 `redline-core.MAX_CONTROL_BYTES`）。
- 必须能解析为 JSON **对象**；数组、二进制、纯文本一律拒。
- 递归拒 `FORBIDDEN_DATA_KEYS`（`data/file/content/patch/diff/blob/artifact/stdout/stderr/token/secret/password/...`），
  `bytes` 仅在数值时放行。
- base64 长块（≥256）、hex 长块（≥512，先于 base64 判定）、控制字符一律拒。
- 触发点在 `pool.send()`：`path_class === 'turn'` 时先过闸，拒绝返回
  `{ok:false, code:'TURN_METADATA_ONLY'|'TURN_FRAME_TOO_LARGE', path_kind:'turn'}`，
  `stats.turn_policy_refusals` 累加，**不关 peer、不切 plan**。

## 5. 已验证 / 未验证

已验证：

- STUN Binding 外部可用（TOF 出口 `220.196.228.236`）。
- 匿名 Allocate → `401 Unauthorized`（不做匿名中继）。
- 按机用户认证 Allocate 成功，relay 候选 `43.166.20.228:49175/49196 typ relay`。
- **真机 TOF ↔ MAC 经 TURN 打通**：两端 `path_class: turn`、`path_verdict: relay`、`secure` 建立；
  服务端 `tcpdump` 在 `49171` 抓到双向 UDP（含 DTLS 握手与应用数据，持续约 55 s）。
- 矩阵 P3（TOF ↔ MAC）由 `blocked` 改为 `degraded`；总数 `direct 1 / degraded 1 / blocked 8`。

未验证 / 待办：

- 其余 8 对尚未配 TURN 重测（P2、P4–P10 仍是 `blocked`，属“未配 TURN”的旧结论）。
- `degraded` 只表示“能连但走中继”，按协议仍需操作员确认，不可当 `direct` 用。
- 客户端全舰队分发口令与 env（或由 `w2m setup` 写入独立配置文件）尚未执行 —— 目前只有探针进程带 env。

## 6. 排障

```bash
systemctl status coturn --no-pager
ss -lunp | grep -E '3478|49[0-9]{3}'          # 有 relay 端口绑定 = 有活跃分配
ufw status | grep -E '3478|49160'
journalctl -u coturn -n 80 --no-pager
tcpdump -ni eth0 'udp and (port 3478 or portrange 49160-49200)'
```

常见错因：

- relay 候选出现内网 IP → 缺 `external-ip`。
- 分配成功但 ICE 不过 → 云安全组未放行中继段（`ufw` 放行不等于安全组放行）。
- 第二台机器分配被拒 → `user-quota` 被残留分配占满（`max-allocate-lifetime` 到期或重启 coturn 清空）。
- Windows 上 `turn-allocate-probe` 退出码 `-1073741819` → `ndc.cleanup()` 崩溃，已在 probe 内跳过 win32。
