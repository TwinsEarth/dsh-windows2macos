# W2M 舰队协作服务器部署记录（43.166.20.228）



* 记录时间：2026-12-04 20:47 CST（五机闭环收尾更新 21:05 CST）

* 目标主机：`43.166.20.228`（Debian 12 / VM-0-5-debian，2C2G，首尔）

* 域名：`https://fleet.geefish.cn`（Let's Encrypt，2026-12-04 → 2027-03-04）

* TURN/coturn：同机新增 UDP 中继（`3478/udp`，中继段 `49160–49200/udp`），**只准承载控制元数据**；配置、口径与证据见 `docs/TURN-SERVER.md`。

* 代码版本：工作树 `release/v3.9.2` @ `a8f8138` + 3.9.3 在途改动（`/status` 回报 `version=3.9.3`、`api_version=1`）

* 边界：本机只承担协作面（状态 / 锁 / 评审 / 合并队列 / 审批），不承载用户数据、不存私钥；TURN/Relay 仍在 `43.142.74.71`

## 1. 部署形态



| 组件       | 路径 / 参数                                                                                                                                             |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node 运行时 | `/usr/local/node-v22.14.0-linux-x64/bin/node`（软链 `/usr/local/bin/node`，v22.14.0）                                                                    |
| 程序目录     | `/opt/w2m-collab`（`bin/` + `src/` + `package.json`，属主 `w2m:w2m`）                                                                                    |
| 状态目录     | `/var/lib/w2m/collab`（权限 0750，`w2m:w2m`）                                                                                                            |
| 监听       | `127.0.0.1:8800`（仅回环，公网只经 nginx 443）                                                                                                                |
| systemd  | `/etc/systemd/system/w2m-collab.service`（`User=w2m`，`Restart=on-failure`，`ProtectSystem=strict`，`ReadWritePaths=/var/lib/w2m/collab`，`enabled`）     |
| 信任锚      | `/etc/w2m/operator-public.pem`（`root:w2m` 0640，目录 0750 且组为 `w2m`），经 `--operator-pubkey` 注入 bootstrap operator                                       |
| 反代       | `/etc/nginx/sites-available/collab`：443 上 `= /healthz`、`= /status`、`/v1/` 反代到 `127.0.0.1:8800`，不做路径前缀重写（保证签名 canonical pathname 与服务端一致）；`/` 仍是静态落地页 |

启动命令：



```
/usr/local/bin/node /opt/w2m-collab/bin/w2m-collab.mjs \
  --host 127.0.0.1 --port 8800 \
  --state /var/lib/w2m/collab \
  --public-url https://fleet.geefish.cn \
  --operator-pubkey /etc/w2m/operator-public.pem
```

## 2. 联网可达验证（5/5 台机器，全部走公网 HTTPS）



| 机器       | 出口特征                   | `GET /healthz`  | `GET /v1/meta`               |
| -------- | ---------------------- | --------------- | ---------------------------- |
| TOFUTURE | 上海 220.196.228.236     | 200 `{ok:true}` | 200                          |
| HSD      | 上海 220.196.228.236     | 200             | —                            |
| IM2A     | 上海 220.196.228.236     | 200             | —                            |
| Mac mini | 上海 180.165.20.252      | 200             | 200                          |
| 云主机 vm   | vefaas 沙箱（走 vortex 代理） | 200             | 200（`--noproxy '*'` 直连亦 200） |

结论：在 P2P 媒体面 9/9 对全部 `blocked` 的前提下，**协作面 HTTP (S) 全舰队 5/5 可达**，是唯一能 “打通所有机器” 的通路。

## 3. 签名鉴权实测（Ed25519 + 时钟窗口 + nonce）

客户端最小实现：`tmp/2026-12-04/collab-cli.mjs`（自包含，canonical 串与 `src/signing.mjs` 逐字节一致：`v1\nMETHOD\nPATH\nTS\nNONCE\nHMAC(空key,body)`；path 侧内置 `canonicalizePathname()`，query 按 key 排序后重新编码，与 `src/relay/auth/signature.mjs` 对齐）。



* TOFUTURE 以 `bootstrap-operator` 身份：`GET /v1/projects` → 200；`POST /v1/projects` → 200，建出 `prj-0001-mx8z8ayf`（`fleet-e2e-20261204`）

* 密钥未注册时：`401 UNAUTHORIZED`（`KEY_UNKNOWN` 映射），签名格式错误时 `401 SIGNATURE_INVALID` —— 两类失败可区分

## 4. 五机协作往返（5 个身份写入同一条 project room）

项目 `prj-0001-mx8z8ayf`（`fleet-e2e-20261204`）的完整事件线。每条 `fleet.*.hello` 都由该机**自己的私钥**签名写入，随后由该机 `GET .../events?since=` 读回校验：

| seq | 写入方 | 身份 | 事件 |
| --- | --- | --- | --- |
| 1 | TOFUTURE | operator `bootstrap-operator` | `project.created` |
| 2 | Mac mini | member `b1b19d49-…` | `roundtrip.mac` |
| 3 | TOFUTURE | operator `bootstrap-operator` | `roundtrip.tof` |
| 4–7 | TOFUTURE | 事件 actor 为被加入的成员机（kind=`machine`） | `member.added` × HSD / IM2A / 云主机 / Mac |
| 8 | **HSD** | member `f4ac44d1-…` | `fleet.hsd.hello` |
| 9 | **IM2A** | member `1d1c0cd2-…` | `fleet.im2a.hello` |
| 10 | **云主机** | member `cb8423db-…` | `fleet.vm.hello` |
| 11 | **Mac mini** | member `b1b19d49-…` | `fleet.mac.hello` |
| 12 | TOFUTURE | operator `bootstrap-operator` | `fleet.tof.final` |

读回结果（各机自测，均为 200）：

| 机器 | 写入 | 读回 |
| --- | --- | --- |
| HSD | seq8 200 | `?since=0` 读回 seq1–8（修复前为 403 `NOT_A_MEMBER`） |
| IM2A | seq9 200 | `?since=8` 增量读回 seq9，`latest_seq:9` |
| 云主机 | seq10 200 | `?since=9` 增量读回 seq10 |
| Mac mini | seq11 200 | `?since=0` 读全量后写入 |
| TOFUTURE（operator） | seq12 200 | `?since=10` 读回 seq11–12，`role:owner` |

`GET /v1/members` 返回 5 条成员记录，全部带 `public_key_fingerprint`（含 operator 自身）。服务端 `systemctl restart w2m-collab` 后重查：`latest_seq` 仍为 12、seq11–12 内容不变、5 条成员仍在，证明事件与成员表都已落盘而不是只在内存里。

服务器侧落盘与哈希链（`/var/lib/w2m/collab/projects/prj-0001-mx8z8ayf/room.jsonl` + `audit.jsonl`）：



```
seq2 actor_kind=member  machine_id=b1b19d49-...  prev_sha256=dae757be... record_sha256=be698b88...
seq3 actor_kind=operator machine_id=bootstrap-operator prev_sha256=be698b88... record_sha256=cdea9d7d...
```

即：两条来自不同机器、不同密钥的写入落在同一状态目录，审计链 `prev_sha256 → record_sha256` 连续，`actor_status=bound`。

## 5. 本轮实测发现的问题（已全部修复上线）

**已修（部署面）**



1. nginx 反代被插进 80 端口 server 块（`location / {` 首次匹配），443 仍回静态站 → 重写整份 `sites-available/collab`，把 API location 只放在 443 块。

2. systemd 启动失败 `cannot read operator pubkey file`：`/etc/w2m` 目录属主 `root:root 0750`，`w2m` 无执行位 → `chgrp w2m /etc/w2m` 后恢复。

3. 服务端 `--operator-pubkey` 注入后 R-BOOT-5 生效，`systemctl reset-failed` + restart 正常监听。

**已修（代码面，两次投递）**



1. **成员公钥没有注册入口** → 新增 `POST /v1/members`（operator-only，`role ∈ {observer,worker,maintainer,owner}`，只收 Ed25519 SPKI，同 id 同钥幂等、换钥 409、登记即落盘）与 `GET /v1/members`（只读、只回指纹）。HSD / IM2A / 云主机 / Mac 四台已用该端点自助入网，不再需要“停服改 `members.json`”。

2. **房间事件无读回端点** → 新增 `GET /v1/projects/:projectId/events?since=&limit=`（非成员 403 `NOT_A_MEMBER`、`since` 严格大于、`limit` 1–500 默认 200、返回 `events/next_seq/latest_seq/truncated/remaining/role`）。

3. **成员 kind 口径不一致导致 403**：operator 通过 `POST /v1/projects/:id/members` 加的成员 kind 为 `machine`，而请求主体解析出的 kind 为 `member`，`findMember` 严格比对 → 已登记机器读自己的房间也 403。修复为同族等价（`machine` 与 `member` 互认），历史数据零迁移。

4. **写面缺成员校验**：`appendEvent` 原先不校验成员身份，任何已登记机器都能往任意 room 灌事件（HSD 早期“写成功”正是踩了这个空子）。已在去重之后、域方法之前插入成员校验，写面与读面同一把尺子。

5. **老快照指纹为空**：`members.json` 里 `public_key_fingerprint` 为 null 时，`GET /v1/members` 对已登记机器回 null，运维无法核对身份。`recoverAll()` 启动时按 SPKI DER sha256 重算补齐。

6. **客户端 query 需自行规范化**：服务端按 key 排序后重算 canonical path，`?since=8&limit=50` 这类多参数请求若按原始顺序签名会判 `SIGNATURE_INVALID`。`collab-cli.mjs` 已内置 `canonicalizePathname()` 与之一致（5 台机器上的副本同为 `sha256 7382898…`）。这是客户端义务，不是服务端放宽签名的理由。

**仍未做（不影响本轮闭环）**



1. **handler 吞掉域错误码**：`createProject` 对 `origin` 非对象抛 `INVALID_ORIGIN`，到 HTTP 层退化成 `BAD_REQUEST`；应透传 `err.code`。

2. **版本门槛与服务端版本错位**：`/v1/meta` 报 `min_client_version=3.9.3`，线网最新已发布是 3.9.2。服务端目前未强制校验，但一旦启用，全舰队 3.9.2 客户端会被拒。需在“发 3.9.3”与“把门槛降到 3.9.2”之间二选一。

3. 证书自动续期已由 certbot timer 承担，但 fail2ban、unattended-upgrades、状态快照备份、压测与 `/metrics` 采集仍未纳入。

## 6. 复现命令



```
# 健康与版本
curl -sS https://fleet.geefish.cn/healthz
curl -sS https://fleet.geefish.cn/status
curl -sS https://fleet.geefish.cn/v1/meta

# 服务端状态
systemctl status w2m-collab --no-pager
journalctl -u w2m-collab -n 50 --no-pager
tail -f /var/lib/w2m/collab/audit.jsonl

# 签名调用（任一台机器，需对应私钥；?query 由客户端排序后签名）
node collab-cli.mjs --machine <machine_id> --key <private.pem> GET /v1/projects
node collab-cli.mjs --machine <machine_id> --key <private.pem> GET /v1/members
node collab-cli.mjs --machine <machine_id> --key <private.pem> GET "/v1/projects/<project_id>/events?since=0&limit=200"
node collab-cli.mjs --machine <machine_id> --key <private.pem> --body '{"client_seq":1,"type":"probe","payload":{"summary":"..."}}' POST /v1/projects/<project_id>/events
node collab-cli.mjs --machine bootstrap-operator --key <operator.pem> --body '{"machine_id":"<new-id>","public_key":"-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n","role":"worker"}' POST /v1/members
```

新机器入网三步：本机 `crypto.generateKeyPairSync('ed25519')` 生成 PEM → operator `POST /v1/members` 登记公钥 → operator `POST /v1/projects/<id>/members`（body `{"member":{"kind":"machine","id":"…"},"role":"worker"}`）。之后该机即可用自己的私钥读写该 room。

## 7. 结论

协作服务器已从“占位静态页”变为**可用服务**：单机回环监听 + 公网 TLS 反代 + systemd 托管 + Ed25519 签名鉴权 + 落盘状态与哈希审计链。

本轮把两处缺口补成真能力，并在真机上暴露出两个只有多机才会现形的 Bug（成员 kind 口径不一致、写面缺成员校验），修复后 **5 台机器（TOFUTURE / HSD / IM2A / Mac mini / 云主机）全部自助入网、各自签名写入、各自读回**，重启后事件与成员仍在。跨网络 P2P 直连矩阵已证明物理上打不通（1 direct / 9 blocked），因此“所有机器间联网协同”的落点就是这条协作面，而不是 WebRTC 媒体面。