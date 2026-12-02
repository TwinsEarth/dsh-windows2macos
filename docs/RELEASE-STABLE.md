# 稳定版发布流程（Stable Release Runbook）

> 适用：本项目（`@twinsearth/w2m-dsh-plugin`）从版本决定到发布后核验完成的全过程。
> 角色边界：**版本号与发布时间由用户决定**；执行者负责门禁、打包、推送、核验；**Stable 批准只能由用户操作**。
> 原则：本地快检一次、CI 全量门禁一次；门禁红绝不打 tag；先发布、后部署 relay；每个版本留证据。

最短路径：

```powershell
npm run release:check                 # 内容门禁，秒级
node --test ...                       # 只跑改动相关套件
git commit ...
npm run release:prepare               # 提交后 pack + tarball/验收记录检查
git push origin <branch>
git tag -a vX.Y.Z -m "..." && git push origin refs/tags/vX.Y.Z
# Stable 审批后：npm run release:verify -- X.Y.Z
```

---

## 0. 发布前条件（缺一不可）

```
[ ] 用户已明确版本号（稳定版 X.Y.Z；预发布必须 X.Y.Z-beta.N）
[ ] 工作区没有未完成的半成品改动（未发布的功能不能混进稳定版）
[ ] 本机 PATH 包含打包的 node 目录（否则 agent 测试会误报
    COMMAND_EXECUTABLE_PATH_MISMATCH）
[ ] 已阅读本次要发布的 CHANGELOG 条目（next section 写什么）
```

PATH 准备（Windows）：

```powershell
$node = 'E:\DS\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
$env:PATH = (Split-Path $node) + ';' + $env:PATH
```

---

## 1. 版本 bump（5 个文件）

```
package.json
plugin.json
.claude-plugin/plugin.json
.claude-plugin/marketplace.json   （version + metadata.version + plugins[].version）
codex/mcp-servers.toml            （@X.Y.Z）
```

注意：用 Node 写 JSON，**不要用 PowerShell `ConvertTo-Json` 回写**（会带 BOM，pack 直接崩）。

---

## 2. CHANGELOG

- 新条目放在**最上面**（newest-first）。
- 标题格式：`## [X.Y.Z] — YYYY-MM-DD`。
- 必须写：改了什么、没有改什么（明确不包含项）、已知限制、验证数字。
- 排序规则由 `claims` 检查：**prerelease 按 semver 比较**（`X.Y.Z-beta.2 > X.Y.Z-beta.1`）。
- `package.json` 版本必须等于最新条目版本（claims 断言）。

---

## 3. 本地快检与打包（一次，不再本地跑全量）

本地只做能提前发现“发布输入错误”的检查，不再复制 CI 的全量套件：

```powershell
# 1) 内容门禁：6 处版本、CHANGELOG 最新条目、验收 JSON 的 schema 与 version
npm run release:check

# 2) 与改动相关的定向套件（示例；按本次改动替换/增补）
node --test --test-force-exit --test-concurrency=1 `
  test/relay.test.mjs test/broadcast.test.mjs test/tools.test.mjs `
  test/fleet-target.test.mjs test/schema-spec.test.mjs
```

`release:check` 不跑测试、不打包，几秒内结束。它失败时不要 commit，先修输入。

**提交之后**，再运行：

```powershell
npm run release:prepare
```

`release:prepare` 做四件事：

1. 要求工作区没有未提交的 tracked 改动（`??` 临时文件允许）；
2. 要求 `docs/acceptance/<version>/*.json` 已被 git 跟踪——否则 tag 里没有验收记录；
3. 要求本地没有同名 tag；
4. 重新跑 `scripts/pack.mjs`，并检查 tarball 内确实包含本版本的验收记录和正确的 `package/package.json` 版本；输出 bytes 与 sha256。

**全量 5,225 个测试和 `scripts/preflight.mjs` 只在 CI 跑一次。** 3.8.7 在 Windows 上把全量套件跑了两遍，第二遍因为加载真实 Harness 后 12 个断言使 suite 超过 preflight 的 30 分钟上限而被杀，这一小时没有产生任何额外证据。本地不再跑第二遍，也不把“本地 preflight 红”当成阻塞条件；Release workflow 的 preflight 才是发布门禁。

验收记录的硬约束：`docs/acceptance/<version>/*.json` 必须在 tag 指向的提交里，并且必须在最后一次 pack 之前存在。3.8.7 的第一版 tarball 就是先 pack、后加记录，`claims` 报 `missing 1 document`，只能重打重跑。

红灯常见原因与修法：

| 失败项          | 原因                                                            | 修法                                                                               |
| --------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| lint            | 未使用 import、Promise executor 返回、未定义变量                | 修代码；不得用 eslint-disable 绕过                                                 |
| declared suite  | 测试失败                                                        | 先跑单个文件定位；PATH 问题看 `COMMAND_EXECUTABLE_PATH_MISMATCH`                   |
| claims          | 版本顺序 / package 与最新条目不一致 / 文档未声明 / 未注册工具名 | 按断言修；新文档要么登记 shipped 要么排除并写理由                                  |
| layer-model     | 新模块/新跨层 import 未声明                                     | 在 `scripts/layer-model.mjs` 声明层与允许边（不要放宽成环形）                      |
| packed tarball  | dist 陈旧 / 文档缺失 / 工具数不符                               | `npm run release:prepare` 重新 pack；同步 verify-installed/README/preflight 的计数 |
| CHANGELOG shape | 非降序 / 格式不符                                               | 调整条目位置与标题                                                                 |

**输入门禁不绿：停止，不 commit，不打 tag。CI 全量门禁红：停止，不发布。**

---

## 4. 提交、打包与打 tag

```powershell
# 1. 提交代码 + 版本 + CHANGELOG + 验收记录
git add <files>
git commit -m "release: vX.Y.Z — <一句话主题>"

# 2. 提交后重新 pack，并做 committed + tarball 检查（顺序不能反）
npm run release:prepare

# 3. 推送分支，再推 annotated tag
git push origin <branch>
git tag -a vX.Y.Z -m "vX.Y.Z: <一句话主题>" <COMMIT_SHA>
git push origin refs/tags/vX.Y.Z
```

若 `release:prepare` 之后还有任何 tracked 改动，必须重新 commit 并重跑 `release:prepare`；否则 tag 里的树与 tarball 不一致。

tag 推送后 Release workflow 自动执行：checkout tag → 全量测试 → pack → preflight → GitHub Release → npm。Stable 环境会停在 `waiting`。

---

## 5. Stable 审批（只能用户做）

```
GitHub → Actions → release run → Review deployments → Stable → Approve
```

审批后 workflow 继续：verify → pack → publish（GitHub release + npm）。

---

## 6. 发布后核验（全部通过才算发布完成）

```
1. npm：latest 变为 X.Y.Z；传播延迟可达约 10 分钟，404 不等于 publish 失败
   （本机默认 registry 可能是 npmmirror，核验时显式加 `--registry=https://registry.npmjs.org`；镜像滞后不等于发布失败）
2. GitHub release：prerelease=false；资产包含 tgz + SHA256SUMS
3. 字节核验：npm run release:verify -- X.Y.Z
   （下载 Release tgz、Download SHA256SUMS、下载 npm tgz，三方 sha256 必须逐字节一致）
4. Packages：`gh workflow run packages.yml --ref vX.Y.Z -f version=X.Y.Z` 的 run success（不要等 `release: published`，它不会触发）
5. CI：该 commit 的 ci.yml run success
6. Compat：该 commit 的 compat.yml run success（红则视为不可发布，见下）
```

Packages 在 Release 成功后显式补一次，不依赖事件触发。v3.8.7 已按这条路径成功镜像。

```powershell
gh workflow run packages.yml --ref vX.Y.Z -f version=X.Y.Z
```

`release.yml` 暂不内联 packages job：当前用于推送的 GitHub 凭据没有 `workflow` scope，带 workflow 文件的提交会被服务端拒绝。等该权限具备后可以把 `packages.yml` 的步骤内联进 release job；在那之前，上面这条命令就是固定步骤，不要省略。

Compat 红的高频原因：打包产物与 loader gate 的 `EXPECTED_TOOLS` 不一致
（v1.3.0 实例）。定位方法：看 Compat 日志的 “registers every w2m_* tool” 子测试，
它会打印 live tools 与 expected 的差异。

---

## 7. relay 部署（发布包含 relay 变更时）

用**官方 release 资产**（sha 与五方核验一致），不要用本地 pack 产物。

```bash
# SSH（或 fleet 通道以 w2m 用户执行）
cd /opt/w2m && rm -rf app.bak && cp -a app app.bak
# 上传官方 tgz 到 /tmp
bash /opt/w2m/app.bak/deploy/server/deploy-w2m.sh /tmp/<tgz> <sha256>
# 若 systemd 拒绝重启（非 root）：kill -TERM <MainPID> 触发 Restart=always
systemctl status w2m-rabbit w2m-stun w2m-localside --no-pager
```

线上复核（必须做）：

```
/healthz 200；relay_id 变化、uptime 归零（证明是新进程）
/v1/fleet/members 200；未认证 /v1/fleet/messages 401
任务派发 → 目标机执行成功（plain task）
新版本特性路径生效（如 reduce 取件失败码、maintenance 字段透传）
磁盘占用正常；app.old 保留（回滚材料）
```

回滚：

```bash
systemctl stop w2m-rabbit w2m-stun w2m-localside
mv /opt/w2m/app /opt/w2m/app.1 && mv /opt/w2m/app.old /opt/w2m/app
systemctl start w2m-rabbit w2m-stun w2m-localside
```

---

## 8. 收尾

```
[ ] 证据入库：docs/acceptance/<version>/<case>.json（真实任务 task_id + 断言结果）
[ ] CHANGELOG 的验证数字与实际门禁输出一致
[ ] 需要时更新各机器插件（TwinsEarth / macmini / ToFuture），并在发布说明中标注 relay 版本
[ ] 若本版本被后续版本纠正，写明代替关系（如 v1.3.0 → v1.3.1）
```

---

## 9. 本会话踩过的坑（已修复，写下来防止复发）

1. **PATH 缺 node 目录** → agent 测试 18 个 `COMMAND_EXECUTABLE_PATH_MISMATCH`。跑门禁前先 prepend。
2. **PowerShell 回写 JSON 带 BOM** → pack 报 `Unexpected token '﻿'`。用 Node 写 JSON。
3. **CHANGELOG 比较器忽略 prerelease** → beta.1/beta.2 相等、顺序断言互相矛盾。已改成 semver 比较。
4. **陈旧 dist** → “packed package.json 与 tree 不一致”。发布前删除 dist 重 pack。
5. **工具数变化（16 tools）** 需要同步：README、verify-installed、preflight packed-tarball 计数、tool-cards、claims、update-wiring、p2p-plugin、marketplace 清单。
6. **Compat 只在打包产物+真实 profile 暴露**：本地 loader 检查可能跳过，必须看 Compat 的 capture 输出。
7. **npm 传播延迟**：dist-tag 未更新不等于发布失败，重试读取；3.8.7 从 publish 到 registry 返回 200 约 10 分钟。
8. **relay 上的 systemd 权限**：w2m 用户不可 systemctl；要么 root（SSH/控制台），要么 kill 触发 Restart=always（并确认 localside 也会回来）。
9. **先 pack 后加验收记录**：3.8.7 第一版 tarball 缺 `docs/acceptance/3.8.7/*.json`，`claims` 直接失败。现在由 `release:prepare` 强制 pack 后检查。
10. **本地跑两遍全量**：第二遍在 Windows 上因 12 个 Harness 断言超过 preflight 的 30 分钟 suite 上限，被终止后只能重来。全量只交给 CI 一次。
11. **Packages 不自动触发**：release 由 workflow 的 `GITHUB_TOKEN` 创建时，`release: published` 不会启动 `packages.yml`；3.8.7 是手工 dispatch 的。发布流程因此把 `gh workflow run packages.yml` 写成固定步骤，不依赖事件触发。

---

## 10. 角色与红线（再次强调）

```
用户：决定版本号、批准 Stable、决定是否把 beta 部署到生产 relay
执行者：门禁、打包、推送、五方核验、部署与线上复核
红线：门禁红不打 tag；不用 beta 冒充稳定版；不未经用户同意部署生产；不自行决定版本号
```
