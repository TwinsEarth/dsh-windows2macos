# W1 服务端身份链（公钥 only）实现规格

> 基线：仓库 `E:\DB\W2M`，分支 `release/v3.9.2`，HEAD `a8f8138`（读取时刻工作树含 3.9.3 未提交改动，只读引用）。
> 本包只做：只读分析 + 本份 Markdown。**不实现代码、不改任何现存文件、不新建代码文件。**
> 节号 / 节名 / 表头逐节对应 `docs/design/collab-spec-template.md`，未改动。

## 0. 全局写法约束

| 项 | 约束 |
| --- | --- |
| 粒度 | 给到"能直接照着写代码"：每个新增/改动符号有完整签名、参数类型、返回形状、抛错条件 |
| 证据 | 每个结论带 `path:line`；未核实的写 `未核实：<原因>`，不猜行号 |
| 现状 | 引用 `release/v3.9.2` @ `a8f8138` 工作树现状；行号以本次实际读到的为准 |
| 不确定性 | 老 relay 三台线上配置、目标机 43.166.20.228 上的实际文件不在本包核实范围，标注 `未核实` |
| 禁止 | 不写原则性口号、不写"建议考虑"、不写边界外改造；文档内不出现任何私钥 / token 明文内容 |
| 秘密边界 | 服务端持有的秘密数量必须为 0；服务端只持有公钥与 `fleet_id`（`docs/FLEET-SERVER-PLAN.md:164`） |

## 1. 目标与不变量

### 一句话目标

本包落地后，协作/relay 控制面的身份从"配对颁发对称 bearer、握有即全舰队控制权"变为"配对只登记 Ed25519 公钥、每请求公钥签名验签、撤销 = 删公钥、服务端零秘密"。

### 不变量清单（本包绝不能破坏的既有行为）

| # | 不变量 | 守护位置 / 测试 |
| --- | --- | --- |
| I1 | 既有一次性挑战的三属性：一次性、5 min TTL、按指纹限流、绑 `machine_id`，W1 直接复用不重写 | `src/relay/join-challenge.mjs:26,40,56-57,79,83`；既有 `test/` 挑战套件 |
| I2 | 时钟判定只信服务端时钟，不读客户端时钟 | `src/relay/admission.mjs:19-25`；验签一律注入 `nowMs`（`src/relay/server.mjs:2550`） |
| I3 | 签名基准串与既有 relay / 设备签名两端逐字节一致，不出现第二套格式 | `src/signing.mjs:124-137`；`src/chatops/device-signing.mjs:60-76`；`test/chatops-device-signing.test.mjs:40-50` 的字节对比 |
| I4 | 验签路径上任何异常（坏 key、坏 hex）降级为失败决策，不抛 500 | `src/chatops/device-signing.mjs:203-209` |
| I5 | 既有 relay 三台的线上配置、拓扑、`--cluster-peers`、`rabbitUrl` 不在本包改动范围 | `docs/FLEET-SERVER-PLAN.md:31,35`；`docs/COLLAB-DEV-PLAN.md:19` |
| I6 | 私钥永不出本机；服务端磁盘不出现 `BEGIN PRIVATE KEY` | 现状审计 `docs/AUDIT-3.9.3-FLEET-ARCHITECTURE.md:279`；本包负向断言 §5 |

### 明确不做

- 不做 HMAC 共享秘密签名链路的拆除（`src/signing.mjs` 保留给既有 relay 兼容；collab 入口不启用）。
- 不做客户端私钥生成 / 落盘的迁移实现（属块 C 客户端侧；本包只规定服务端登记与校验契约）。
- 不改三台既有 relay 的线上配置、不碰 DSH 客户端 profile、不跑 `w2m-localside`（`docs/COLLAB-DEV-PLAN.md:19`）。
- 不做多舰队 `fleet_id` 分区实现（D5 待决，`docs/FLEET-SERVER-PLAN.md:207,301`）；字段预留，默认单舰队。
- 不做 operator 公钥的轮换多 key 槽位设计；v1 单 operator 公钥，轮换走重新登记。

## 2. 现状证据

| # | 位置 | 现状 | 与目标的差距 |
| --- | --- | --- | --- |
| E1 | `src/relay/state/members.mjs:243` | `pair()` 内 `const token = state.newToken();` 颁发长期 bearer | 目标：配对不颁发任何对称令牌 |
| E2 | `src/relay/state/members.mjs:285` | 设备记录写入 `device_token: token` | 目标：设备记录只留公钥，无 token 字段 |
| E3 | `src/relay/state/members.mjs:298` | `state.tokens.set(token, machineId)` 建 bearer → machine 反查索引 | 目标：删除该索引；身份反查走 `machine_id` + 公钥 |
| E4 | `src/relay/state/members.mjs:360-365` | 配对响应体回传 `device_token: token` | 目标：响应体不再回传任何令牌 |
| E5 | `src/relay/state/members.mjs:279-284` | `public_key` 可选提供，配对时刻意不校验格式；缺省为 `null` | 目标：公钥必填、可解析、算法为 Ed25519，否则配对拒绝 |
| E6 | `src/relay/persistence.mjs:252` | `saveDevices` 快照落盘 `device_token` | 目标：快照字段全集不含任何 ≥32 字节令牌字段（§4） |
| E7 | `src/relay/state.mjs:642,664` | 启动恢复读回 `device_token` 并重建 `tokens` 索引 | 目标：恢复路径不读、不建令牌索引 |
| E8 | `src/relay/state.mjs:864,890-892` | 集群同步合并设备记录时恢复 `device_token` 并重建索引 | 目标：跨 relay 同步体不再携带令牌 |
| E9 | `src/relay/cluster-sync.mjs:296-308` | `serializeDeviceRecord` 跨节点序列化 `device_token`（`:303`） | 目标：同步体删除该字段 |
| E10 | `src/relay/persistence.mjs:22,130,326-344` | `operator-token.txt`：单文件、0600；`readOperatorToken()` 读、`writeOperatorToken()` 写（`:341` 写 `${token}\n`） | 目标：collab 代码路径不再读 / 写该文件；操作员动作只认签名 |
| E11 | `src/relay/server.mjs:801-841` | operator token 三来源：显式 option（`:822-824` 落盘）/ 持久化恢复（`:828-829`）/ 启动生成 32 字节随机 hex（`:831-833` 落盘） | 目标：collab 启动不生成、不恢复该共享秘密 |
| E12 | `src/relay/server.mjs:2653-2691` | `authorizeTaskDispatch` 比对 `token === this.operatorToken`；设备令牌冒充 operator 报 `OPERATOR_REQUIRED`（`:2665-2678`） | 目标：operator 判定改为 operator 公钥签名验签 |
| E13 | `src/relay/server.mjs:1725-1730` | 设备 bearer 网关：无有效 `device_token` 即 `UNAUTHORIZED` | 目标：collab 入口以签名中间件替换该 bearer 网关 |
| E14 | `src/relay/server.mjs:2597-2602` | `machineIdForRequest` 从 bearer 反查身份；operator token 解析为 `null` | 目标：身份从 `x-w2m-machine` 标识头 + 公钥表解析 |
| E15 | `src/relay/join-challenge.mjs:26,40,50,57,79,83,87` | 一次性挑战：TTL 5 min（`:26`）、内存 `open` Map（`:40`）、按指纹 1 分钟 5 次限流（`:56-57`）、任意尝试即消费（`:79`）、绑 `machine_id`（`:83`）、`verifyChallenge` 验签（`:87`）；基准串 `challenge_id|nonce|fingerprint|machine_id`（`:50`） | W1 直接复用该挑战做公钥登记；需扩展：登记请求绑定设备公钥（§3.7） |
| E16 | `src/relay/admission.mjs:19-25` | 注释明确"**No client clock is ever trusted**"；`now()` 由调用方注入（`:61`） | W1 时钟偏移判据沿用同一口径：服务端时钟唯一权威 |
| E17 | `src/signing.mjs:72,124-137,194-245,321-329` | 既有 v1 签名串、`NonceCache`（内存 Map、max 20 000、按年龄 + 最旧淘汰）、120 s 偏移判据（`skew > skewSeconds`） | W1 复用同一基准串与滑窗结构；偏移边界结论见 §3.2 / §4 |
| E18 | `src/chatops/device-signing.mjs:60-76,158-218` | 设备侧 Ed25519 签名 / 验签；body 摘要用零密钥 HMAC-SHA256（`:74`）；验签失败码 `SIGNATURE_INCOMPLETE / MALFORMED / VERSION / BAD_TIMESTAMP / BAD_NONCE / SKEW / BAD / REPLAY`（`:179-216`） | W1 验签中间件的判定顺序与失败码对齐此实现 |
| E19 | `src/relay/state.mjs:1216-1248` | 结果信封签名状态机：无签名 `unsigned`；带签名但无登记公钥 → `unbound`（`:1233`）；公钥不符 `bad_signature` | W1 迁移语义：`unbound` 从"投影降级放行"变为"必须重配对"（§4 迁移） |
| E20 | `src/relay/report.mjs:120-126,252-260` | 外部面把 `unbound` 投影为 `unverifiable`、`verified:false`，raw 留在 `signature_raw` | 历史记录投影语义保留；新链路不再产生新的 `unbound` |
| E21 | `src/relay/persistence.mjs:247-267` 对照 `src/relay/state.mjs:636-662` | **新发现差距**：`saveDevices` 序列化字段不含 `public_key`；`restore` 也不读 `public_key`。即当前公钥只活在内存，relay 重启即丢失，设备回落 `unbound` | W1 必须把 `public_key` 纳入快照往返（§4 字段级定义） |
| E22 | `src/plugin/operator-token.mjs:21-25,48-73` | 客户端插件侧另有一份 token 文件：`~/.w2m/operator-token`（或 `W2M_OPERATOR_TOKEN_FILE`），0600；`readOperatorToken / writeOperatorToken / clearOperatorToken` | 与 E10 的 relay 侧 `<state>/operator-token.txt` 是**两份不同文件**；判废路径分别说明（§3.9、§7） |
| E23 | `src/plugin/tools/shared.mjs:774-787` 对照 `src/plugin/tools/dispatch.mjs:820-831` | 派发工具取 operator token 的来源链：profile config → 插件文件 → `W2M_OPERATOR_TOKEN` 环境变量；缺失抛 `OPERATOR_TOKEN_MISSING` | 目标：派发身份改 operator 签名；该来源链在 collab 链路停用 |
| E24 | `src/relay/state.mjs:139,383` | `newToken()` = `randomBytes(24).toString('hex')`（48 hex 字符） | 属被废除的对称令牌工厂；collab 侧不再调用 |
| E25 | `src/relay/state/tasks.mjs:436-447` | 既有 `operator_key` 登记雏形：`{key_id, public_key_pem, created_at}` 入 `operatorKeys` Map 并写 ledger `operator.key.registered`；`src/relay/state.mjs:214` 初始化、`:684-685` 回放 | W1 operator 公钥注册表复用此结构（§3.6） |
| E26 | `src/relay/server.mjs:1106` | `signedPath = stripped + url.search`：路由后路径 + 原始 query 串 | W1 中间件重建 canonical path 时对齐此口径，并补 query 规范化（§3.2） |
| E27 | 全仓 `grep client_version|min_client_version|api_version|x-w2m-machine` | 0 命中：当前协议没有客户端版本头，也没有版本门禁实现 | D4 版本门禁由后续包落地；W1 只规定版本头进入签名外围（§3.5、§7） |

## 3. 符号与签名

### 3.1 `createSignatureAuth(deps)`（新增 `src/relay/auth/signature.mjs`）

签名：

```ts
type Headers = Record<string, string|string[]|undefined> | { get(name: string): string|null };

interface MemberLookup {
  /** 返回登记的 SPKI PEM 公钥；未登记 / 已撤销返回 null。 */
  getPublicKey(machineId: string): string | null;
  /** 公钥是否已被撤销（删表即撤销）。 */
  isRevoked(machineId: string): boolean;
}

interface OperatorLookup {
  /** 按 operator 标识返回其登记 SPKI PEM 公钥；无则 null。 */
  getOperatorPublicKey(operatorId: string): string | null;
}

interface SignatureAuthDeps {
  members: MemberLookup;
  operatorKeys: OperatorLookup;
  nonces: NonceCache;                 // 复用 src/signing.mjs NonceCache，见 3.4
  fleetId: string | null;
  now?: () => number;                 // 毫秒时钟，默认 Date.now()；测试注入可控时钟
  skewSeconds?: number;                // 默认 120
  requireSignature?: boolean;         // collab 硬模式默认 true
}

interface Actor {
  actor_id: string;                   // member: machine_id；operator: operator 标识
  actor_kind: 'member' | 'operator';
  fleet_id: string | null;
  machine_id: string | null;          // operator 为 null
  public_key_fingerprint: string;     // sha256(SPKI DER) hex 前 12 位，见 3.6
}

type VerifyResult =
  | { ok: true; actor: Actor; nonce: string }
  | { ok: false; status: 401; code: string; error: string; actor?: undefined };

function createSignatureAuth(deps: SignatureAuthDeps): {
  verifyRequest(input: { headers: Headers; method: string; path: string; body: string|Buffer }): VerifyResult;
};
```

输入：
- `headers`：入站请求头，大小写不敏感读取（沿用 `src/relay/server.mjs:215-219` 的 `readHeader` 口径）。
- `method`：HTTP 方法，原始大小写均可，内部归一（见 3.2）。
- `path`：**公网路径**（见 §3.2 与 §2 约束），不含主机名、不含 nginx 前缀。
- `body`：收到的原始字节（`Buffer` 或字符串）；无 body 传 `''`。必须是路由前一次性读取的原始字节（参照 `src/relay/server.mjs:1108-1115`），不得使用重新序列化后的 JSON。

输出 / 抛错：
- 成功：`{ ok: true, actor, nonce }`；不抛异常。
- 失败：统一 `status: 401`，`code` 完整枚举见 §3.8。验签路径内所有异常（坏 PEM、坏 hex）被捕获为 `SIGNATURE_BAD`，不得冒到 500（对齐 `src/chatops/device-signing.mjs:203-209`）。

副作用：
- 仅在验签**通过**后向 `nonces` 登记 nonce（对齐 `src/chatops/device-signing.mjs:212-216`、`src/signing.mjs:335-357`）；失败请求不污染重放表。
- 不写盘、不发网络、不改成员表；登记 / 撤销由 3.6 与接缝模块负责。

调用方：
- collab 入口（W4，`src/collab/**`，阶段 B 后接线）；relay 入口的等价挂载点见 §3.10（被 3.9.3 占用，本轮不改）。

### 3.2 `canonicalRequestString(input)`（新增，`src/relay/auth/signature.mjs`；纯函数）

签名：

```ts
interface CanonicalInput {
  method: string;
  path: string;            // canonicalizePathname 的产物，见 3.3
  timestamp: number;        // Unix 整秒
  nonce: string;
  body: string | Buffer;
}
function canonicalRequestString(input: CanonicalInput): string;
```

**签名基准串确定性结论**（与 `src/signing.mjs:124-137`、`src/chatops/device-signing.mjs:60-76` 逐字节一致；不另起 `|` 分隔的新格式）：

1. **分段与分隔符**：六段，段间用 `\n`（U+000A）连接，顺序固定为
   `v1` · `METHOD` · `path` · `timestamp` · `nonce` · `bodyHash`。
   首段固定版本号 `v1`（`SIGNATURE_VERSION`，`src/signing.mjs:61`）。计划文档里的 `method|path|ts|nonce|sha256(body)` 是示意，线格式以本函数与既有两端实现为准。
2. **method 归一**：`String(method ?? '').toUpperCase()`（`src/signing.mjs:131`）；`get` → `GET`。
3. **path**：含 query（见 3.3）；path 本身**不做大小写归一**，保留签名时的原始大小写；不做尾斜杠改写（签名串覆盖字面路径，口径同 `src/relay/server.mjs:1077-1078,1106`）。
4. **timestamp**：Unix **整秒**，不是毫秒（`src/chatops/device-signing.mjs:121-123`）；转字符串入串。
5. **nonce**：原始字符串，≥8 字符（`src/signing.mjs:331-333`）。
6. **body 摘要**：`createHmac('sha256', Buffer.alloc(0)).update(bodyBytes).digest('hex')`（`src/signing.mjs:128`；`src/chatops/device-signing.mjs:74`）。
   - 空 body：输入等价 `Buffer.alloc(0)`，摘要为零密钥 HMAC 对空输入的固定值；**禁止**换成 `createHash('sha256')`——两者构造不同，空串摘要分别为 `b613679a…` 与 `e3b0c442…`，混用会导致全部签名永久失败（坑记录于 `src/chatops/device-signing.mjs:62-73`、`test/chatops-device-signing.test.mjs:8-12`）。
7. **body 字节**：以收到的原始字节为准；JSON 重排键序、转义差异都算 body 被改。

### 3.3 `canonicalizePathname(pathname: string, searchParams: URLSearchParams): string`（新增）

确定性结论：
- 输出 = 公网 pathname（无 nginx 前缀、无主机名）+ 规范化 query。
- query 规范化：解析 `searchParams` 后，按键的码元字典序升序排序；同名多值保留相对顺序；按 `k=v` 以 `application/x-www-form-urlencoded` 编码，`&` 连接；无参数时 query 段为空串，输出 pathname 末尾不带 `?`。
- 服务端只依据自己从 `new URL(req.url)` 解析出的路径重建 canonical path（参照 `src/relay/server.mjs:1068,1106`）；**不读取任何客户端自报的路径头**（如 `X-Forwarded-Path`），防伪造。
- **nginx 配置约束（只描述，不改配置文件）**：collab 经 nginx 443 → `127.0.0.1:8800`（`docs/FLEET-SERVER-PLAN.md:146-147`）。要求：`location /` 的 `proxy_pass` 不得携带会剥离 location 前缀的路径后缀；不得有 `rewrite` 改写 `/v1` 前缀；原始 URI 完整透传；`proxy_set_header Host $host;`。若 nginx 改写了前缀，客户端签名路径与服务端重建路径不一致，验签落 `SIGNATURE_BAD`（§3.8），这是预期失败形态而非中间件兜底。
- 代码侧一致性校验：中间件把重建出的 canonical path 传入 `canonicalRequestString`；客户端必须对同一公网路径签名。路径被代理改写 / 前缀剥离时，不存在"服务端帮忙对齐"的分支。

### 3.4 `createNonceCache(options)`（新增，包装既有 `NonceCache`）

签名：

```ts
interface NonceCacheOptions {
  max?: number;             // 默认 20_000，沿用 src/signing.mjs:200
  retentionMs?: number;     // 默认 240_000（2 × 120 s 偏移窗）
  now?: () => number;
}
function createNonceCache(options?: NonceCacheOptions): NonceCache;
```

复用 `src/signing.mjs:194-245` 的 `NonceCache`（Map、按年龄先淘汰、超容量最旧优先淘汰）。确定性结论：
- **存储结构**：进程内内存 `Map<nonce, acceptedAtMs>`；不落盘、不写 ledger。
- **容量上限**：`max = 20_000`；`retentionMs = 240_000`。
- **淘汰策略**：先删年龄超窗条目（插入序遍历，`src/signing.mjs:234-239`），再超容量删最旧（`:220-224`）。
- **重启后保留**：不保留。可接受：重放硬边界是 120 s 时钟窗；重启后旧请求的 `ts` 早已出偏移窗。
- **多进程共享**：不共享。collab 为单进程单二进制（`docs/FLEET-SERVER-PLAN.md:135-140`）；将来若多进程，必须换集中式 nonce 存储，属后续包，本包不做。

### 3.5 `parseIdentityHeaders(headers)`（新增，`src/relay/auth/envelope.mjs`）

签名：

```ts
interface IdentityHeaders {
  machineId: string | null;       // x-w2m-machine
  timestampSec: number | null;     // x-w2m-timestamp（整秒）
  nonce: string | null;           // x-w2m-nonce
  signature: string | null;        // x-w2m-signature，v1=<hex>
  clientVersion: string | null;    // x-w2m-client-version，D4 用，不进签名串
}
function parseIdentityHeaders(headers: Headers): IdentityHeaders;
```

- 头名：`x-w2m-machine`、`x-w2m-timestamp`、`x-w2m-nonce`、`x-w2m-signature`、`x-w2m-client-version`；既有签名头名沿用 `src/signing.mjs:52-58`。
- **`client_version` 结论（D4）**：版本走独立头 `x-w2m-client-version`，在签名验过之后由版本门禁层读取比对 `min_client_version`；**不进入 v1 签名基准串**。理由：v1 基准串已冻结（`src/signing.mjs:61`），加入新字段会使既有签名全部失效；将来若需把版本纳入签名承诺，升 `SIGNATURE_VERSION` 到 v2 另起格式。当前仓库尚无版本门禁实现（E27，未核实既有门禁代码）。
- 解析不抛错：类型不符对应字段留 `null`，由 `verifyRequest` 归一到失败码。

### 3.6 `buildActor(...)` 与 operator 公钥登记（新增，`src/relay/auth/envelope.mjs`）

签名：

```ts
function publicKeyFingerprint(publicKeyPem: string): string;
// sha256(SPKI DER).hex，取前 12 位；口径参照 src/plugin/operator-token.mjs:28-31、
// src/util/account-identity.mjs:57。坏 PEM 返回 null。

function buildActor(input: {
  actorId: string;
  actorKind: 'member' | 'operator';
  fleetId: string | null;
  machineId: string | null;
  publicKeyPem: string;
}): Actor;

function registerOperatorKey(state: { operatorKeys: Map<string, object>; _ledger?: (e: object) => boolean },
  input: { keyId: string; publicKeyPem: string; createdAt?: string }):
  { ok: true; keyId: string } | { ok: false; code: string };
```

- operator 身份：持有 operator Ed25519 私钥的人 / 机；公钥在 bootstrap 时经启动参数 `--operator-pubkey <pem>` 写入（`docs/FLEET-SERVER-PLAN.md:139`），运行期登记进 `operatorKeys` 注册表。
- 注册表结构复用既有雏形：`{ key_id, public_key_pem, created_at }`，写 ledger `operator.key.registered`（`src/relay/state/tasks.mjs:436-447`；Map 初始化 `src/relay/state.mjs:214`；ledger 回放 `:684-685`）。operator key 不跨 relay 同步（`src/relay/state.mjs:906-907` 既有口径）。
- 撤销 operator 公钥 = 从注册表删除该 `key_id`；删除后其签名落 `KEY_REVOKED`。

### 3.7 `bindMemberPublicKey(state, request)`（新增，`src/relay/auth/envelope.mjs`；复用挑战）

签名：

```ts
interface BindRequest {
  machine_id: string;
  public_key: string;            // SPKI PEM, Ed25519
  challenge_id: string;
  signature: string;             // 对挑战基准串的签名
}
function bindMemberPublicKey(state, challenges: ReturnType<typeof createJoinChallenges>, req: BindRequest):
  { ok: true; machine_id: string; public_key: string }
  | { ok: false; code: string };
```

复用点（不重写挑战）：
- 挑战发放 / 消费 / 一次性 / 5 min TTL / 按指纹限流 / 绑 `machine_id` 全部沿用 `src/relay/join-challenge.mjs:33-91`。
- 需要扩展的字段：登记请求在既有挑战验收通过后，把 `public_key` 写入成员表；挑战基准串 `challenge_id|nonce|fingerprint|machine_id`（`join-challenge.mjs:50`）本期不改；设备公钥与 `machine_id` 的绑定在 `bindMemberPublicKey` 内落表。
- 公钥校验：`createPublicKey(public_key)` 可解析且 `asymmetricKeyType === 'ed25519'`（口径同 `src/chatops/device-signing.mjs:107-109`）；不可解析 → `BAD_PUBLIC_KEY`。
- 同一 `machine_id` 重登记：公钥变更需走 operator 签名的变更动作；旧公钥即作废（对齐 `src/relay/state/members.mjs:176-177` 既有"同指纹不同 key 不静默接受"口径）。

### 3.8 失败码枚举（完整，下游测试直接断言字符串）

| 场景 | HTTP | `code` 字面量 | 判定顺序与口径 |
| --- | --- | --- | --- |
| 三个签名头全缺（无签名请求） | 401 | `SIGNATURE_REQUIRED` | 对齐 `src/signing.mjs:299-305`；collab 硬模式下不接受无签名 |
| 只带了部分签名头 | 401 | `SIGNATURE_INCOMPLETE` | 对齐 `src/chatops/device-signing.mjs:178-180`、`src/signing.mjs:307-315` |
| 签名串不是 `v1=<hex>` 形态 | 401 | `SIGNATURE_MALFORMED` | 对齐 `device-signing.mjs:181-182`；解析正则 `^([a-z0-9]+)=([0-9a-f]+)$`（`:86`） |
| 签名版本号不是 `v1` | 401 | `SIGNATURE_VERSION_UNSUPPORTED` | 对齐 `device-signing.mjs:183-185`；code 名在 W1 定型 |
| `ts` 非整秒 / 非数字 | 401 | `SIGNATURE_BAD_TIMESTAMP` | 对齐 `device-signing.mjs:187-190` |
| `nonce` 长度 < 8 | 401 | `SIGNATURE_BAD_NONCE` | 对齐 `device-signing.mjs:191-193`、`src/signing.mjs:331-333` |
| 时钟偏移越界（含 121 s） | 401 | `SIGNATURE_SKEW` | 先于验签判定（`device-signing.mjs:194-199`）；判据见 §3 时钟结论 |
| 标识的机器未登记 / 无公钥（含老 `unbound` 设备） | 401 | `KEY_UNKNOWN` | 查表无 `public_key`；对应既有 raw 状态 `unbound`（`src/relay/state.mjs:1233`） |
| 公钥已被撤销（成员 / operator） | 401 | `KEY_REVOKED` | 表内已删或标 revoked |
| 验签失败：body 被改 / path 被改 / method 被改 / 公钥不符 / 坏 hex | 401 | `SIGNATURE_BAD` | 对齐 `device-signing.mjs:203-210`；不区分具体篡改面，审计日志可记细节 |
| nonce 重放 | 401 | `SIGNATURE_REPLAY` | 对齐 `device-signing.mjs:214-216`、`src/signing.mjs:355-357`；验签通过后才登记 |
| 成员签名发起 operator 动作 | 401 | `OPERATOR_REQUIRED` | 角色判定在验签通过后；对齐既有 `src/relay/server.mjs:2657-2679` 的语义，凭据换成签名 |
| 携带老 bearer（`Authorization: Bearer …`） | 401 | `BEARER_TOKEN_RETIRED` | collab 入口收到 bearer 即此码；不再反查 `tokens` 表 |

> 说明：403 不在 W1 使用；域内越权（成员访问他人资源）归 W2 红线执行层。`SIGNING_NOT_CONFIGURED`（`src/signing.mjs:284`）是 relay 配置错误形态，collab 中间件不出现该码。

### 3.9 operator token 替换路径（结论）

- **谁是 operator**：`actor_kind = 'operator'`，`actor_id` 为登记的 `key_id`；operator 动作（派发、改角色、撤销成员、登记 / 更换 operator 公钥）必须持 operator 私钥签名。
- **公钥如何登记**：bootstrap 一次性 `--operator-pubkey <pem>`（`docs/FLEET-SERVER-PLAN.md:139`）→ `registerOperatorKey`（§3.6）落 `operatorKeys`；后续更换走 operator 签名信封 + 新公钥登记。
- **老 token 文件如何判废**：
  - relay 侧 `<state>/operator-token.txt`（`src/relay/persistence.mjs:22,130,326-344`）：collab 进程**不调用** `readOperatorToken / writeOperatorToken`；启动不生成、不恢复、不落盘；老文件残留在既有 relay 状态目录属历史遗留，本包不删除、不读取。
  - 客户端插件侧 `~/.w2m/operator-token`（`src/plugin/operator-token.mjs:21-25`）：派发工具不再读取该文件构造 bearer（停用点 `src/plugin/tools/shared.mjs:774-787`）；文件本身的本地遗留清理不在本包。
- **判废后老工具报什么错**：
  - `bin/w2m-operator.mjs set/status/clear`（`bin/w2m-operator.mjs:40-70`）本身是本地文件读写工具，保留不删；`status` 输出应标注 `legacy_token_unused: true`（本包不实现该工具，仅规定 collab 侧口径）。
  - 老工具 / 老客户端若仍带老 bearer 请求 collab：中间件返回 401 `BEARER_TOKEN_RETIRED`（§3.8），不回退到任何共享秘密校验。
  - 既有 relay 三台不在本包改造范围；其上的 operator token 行为保持现状（边界外，未核实线上状态）。

### 3.10 接缝改动描述（被占用文件，本轮只写 diff 形状，不改文件）

> 以下文件属 3.9.3 在途改动集或其紧邻接缝，阶段 C 门禁放行后按最小增量 diff 修改；本包不写代码。

**`src/relay/state/members.mjs` — `pair(state, request)`（`:202-366`）**

改前 → 改后：
- 删除 `:243` `const token = state.newToken();`、`:245` 旧令牌清理、`:285` `device_token: token`、`:298` `state.tokens.set(...)`、`:361` 响应体 `device_token`。
- `:284` 公钥从可选改为必填：缺公钥 / 坏 PEM / 非 ed25519 → 抛 `ProtocolError('BAD_PUBLIC_KEY', …)`；写入 `public_key`（SPKI PEM）。
- 设备记录字段全集按 §4；`account_key` 字段（`:319`）在 collab 链路不写入令牌类材料。
- 配对成功后经 `bindMemberPublicKey` 口径登记公钥；不再 `_saveDevices()` 任何令牌。

**`src/relay/state.mjs`**

- `restore`（`:636-662`）：去掉 `device_token` 读取与 `:664` 索引重建；补读 `public_key`、`fleet_id`、`fleet_source` 往返。
- `:371` `tokens` Map、`:383` `newToken()` 在 collab 链路停用；既有 relay 兼容期是否保留由阶段 C 决定，本包不裁。
- 集群合并段（`:858-892`）去掉 `device_token` 同步与索引重建。

**`src/relay/persistence.mjs` — `saveDevices`（`:241-279`）**

- 序列化字段去掉 `device_token`（`:252`）；补 `public_key`；原子快照 tmp + fsync + rename（`:270-278`）形态不变。
- `readOperatorToken / writeOperatorToken`（`:326-344`）在 collab 入口不被调用；函数本身是否从 relay 保留属阶段 C 决策。

**`src/relay/cluster-sync.mjs` — `serializeDeviceRecord`（`:296-308`）**

- 删除 `:303` `device_token`；补 `public_key`。

**`src/relay/server.mjs`（3.9.3 占用，禁止本轮触碰）**

- 挂载位置：在原始 body 读取之后（现状 `:1115` `readRawBody` 之后）、路由分发之前，插入签名中间件调用；现有 `enforceSignature` 调用点（`:1162,:1179,:1220,:1849`）逐个替换为新中间件结果。
- diff 形状（伪代码，不落盘）：
  ```
  - const decision = this.verifySignature(req, { method, signedPath, body });
  + const auth = this.collabAuth.verifyRequest({ headers: req.headers, method, signedPath, body: rawBody });
  + if (!auth.ok) throw signatureFailure(auth);
  + req.actor = auth.actor;
  ```
- 删除 / 替换：`:1725-1730` bearer 网关、`:2597-2602` bearer 反查、`:2653-2691` operator token 比对，在 collab 入口由新中间件取代；relay 兼容路径保留与否阶段 C 定。
- 放行判据（机械门禁，沿用 `docs/COLLAB-DEV-PLAN.md:145-150`）：`git status --porcelain -- src/relay/server.mjs src/relay/state.mjs src/relay/report.mjs` 输出为空，且存在 3.9.3 提交。

## 4. 数据结构与持久化

| 项 | 内容 |
| --- | --- |
| 新增磁盘文件 | collab 状态目录下 `members.json`（对应 `docs/FLEET-SERVER-PLAN.md:172` 的 `members.json`）；原子快照：tmp 文件 + fsync + rename，0600（口径 `src/relay/persistence.mjs:270-278`）；谁写：成员登记 / 撤销 / 角色变更时；何时写：变更后立即快照（口径 `src/relay/state/members.mjs:351-352`）；保留策略：单舰队快照，每日快照备份由 W6 部署包负责 |
| 不新增的文件 | 不新增任何 token / 口令 / 私钥文件；`operator-token.txt` 不再被写；服务端磁盘不出现 `BEGIN PRIVATE KEY` |
| 服务端持有的秘密 | 数量 0。持有物：公钥（SPKI PEM）、`fleet_id`（派生哈希，非秘密）、`key_id`、角色、时间戳（`docs/FLEET-SERVER-PLAN.md:164`） |

### `members.json` 字段级定义

| 字段 | 类型 | 必填 | 上限 / 约束 | 说明 |
| --- | --- | --- | --- | --- |
| `machine_id` | string | 是 | UUID v4 形态（正则口径 `src/agent/identity.mjs:33`）；≤64 B | 成员稳定标识；同时是 Map 键 |
| `public_key` | string | 是 | SPKI PEM，ed25519；PEM 文本 ≤ 2 KiB | 公钥，非秘密；不可为空串 |
| `fleet_id` | string \| null | 是 | ≤64 B | 派生哈希；默认单舰队可 null |
| `role` | string | 是 | 闭集 `owner` / `worker` / `observer`（`MEMBER_ROLES` 冻结于 `src/relay/fleet-members.mjs:15`；校验 `:24-25`；默认 `worker` `:39`） | operator 动作要求 `owner` 或独立 operator 标识 |
| `added_at_ms` | number | 是 | Unix 毫秒 | 登记时刻，服务端时钟 |
| `last_seen_at_ms` | number \| null | 是 | Unix 毫秒 | 心跳更新的易失诊断；重启可置 null（易失口径参照 RTT 注释 `src/relay/state/members.mjs:423-430`） |
| `public_key_fingerprint` | string | 是 | 12 hex 字符 | 由 `public_key` 派生，不落独立秘密 |

**改后设备表字段全集（相对现状删除项）**：删除 `device_token`、`account_key` 中的任何秘密材料、以及任何长度 ≥32 字节的令牌类字段；现存快照里的 `user_id`、`machine_name`、`platform`、`caps`、`paired_at`、`re_paired`、`streams`、`rtt_*` 等诊断 / 描述字段是否保留，阶段 C 按既有 `publicDevice` 白名单（`src/relay/state/members.mjs:650-699`）收敛；本包硬性要求是**不得存在 ≥32 字节的 token 字段**。

**磁盘上会出现的明文清单**：公钥 PEM、`fleet_id`、`machine_id`、角色名、时间戳、指纹。**不会出现**：私钥、bearer token、共享秘密、`fleet_key` 原值、签名原文之外的口令。

### 迁移

- **老 `devices.json` 读入**：一次性读兼容。`device_token` 字段读入后**不回写**新快照；无 `public_key` 的记录以 `public_key: null` 载入并标记待重配对；不删除历史记录。
- **判废选择**：老对称令牌不做轮换保留——读入即弃用，不颁发替代令牌；这类机器下一次请求按 §3.8 落 `KEY_UNKNOWN`，必须重走挑战 / 配对登记公钥。
- **历史结果记录**：既有 `validation.signature_status: unbound` raw 值保留不改写（`src/relay/state.mjs:1273`、`src/relay/report.mjs:120-126`）；新链路不再产生新的 `unbound`。

### 回滚

- 撤销本包后，新格式 `members.json` 不含 `device_token`；老版本 relay 读不到 bearer 将无法 bearer 认证——回滚仅限测试环境演练，正式链路不回退到对称令牌形态。
- 磁盘残留：老 `<state>/operator-token.txt` 与老插件 token 文件不被新链路读取；如需清除由运维动作完成，本包不主动删除用户文件。

## 5. 负向断言（缺一条不算完成）

> 命令在仓库根 `E:\DB\W2M` 下粘贴运行；`$node` 与临时目录按 `docs/COLLAB-DEV-PLAN.md:161-166` 预置。服务端状态目录在本机测试时指向临时目录，命令内 `$StateDir` 可改。

| # | 断言 | 检查方式（可执行 PowerShell / node 片段） | 通过判据 |
| --- | --- | --- | --- |
| N1 | `devices.json` / `members.json` 里搜不到 ≥32 字节的 token 类字段 | ```powershell
$StateDir = 'E:\DB\W2M\tmp\2026-12-04\state'
$hits = New-Object System.Collections.Generic.List[string]
$secretKey = 'token|secret|password|credential|private_key'
function Walk($node, $path, $underSecretKey) {
  if ($null -eq $node) { return }
  if ($node -is [string]) {
    if ($underSecretKey -and $node.Length -ge 32) { $hits.Add("HIT $path len=$($node.Length)") }
    return
  }
  foreach ($p in $node.PSObject.Properties) {
    $isSecret = $p.Name -match $secretKey
    Walk $p.Value "$path.$($p.Name)" ($underSecretKey -or $isSecret)
  }
}
Get-ChildItem $StateDir -Filter '*.json' -ErrorAction SilentlyContinue | ForEach-Object {
  Walk (Get-Content $_.FullName -Raw | ConvertFrom-Json) $_.Name $false
}
$hits
``` | 无 `HIT` 行；退出码 0（公钥 PEM 字段名 `public_key` 不在匹配集，不计入） |
| N2 | 新身份链代码路径不读取 / 不写 `operator-token.txt` | ```powershell
Get-ChildItem -Path 'src\relay\auth','src\collab' -Recurse -Filter '*.mjs' -ErrorAction SilentlyContinue |
  Select-String -Pattern 'readOperatorToken|writeOperatorToken|operator-token\.txt|operatorToken|operator_token'
``` | 无命中（新文件内不出现 relay 侧令牌读写） |
| N3 | 无签名请求被 401 拒绝 | ```powershell
$env:TMP = $env:TEMP = 'E:\DB\W2M\tmp\2026-12-04'
$node = 'D:\DSH\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
& $node --test --test-force-exit --test-concurrency=1 test\relay-auth-signature.test.mjs
``` | 套件 0 fail；其中"无签名 → 401 `SIGNATURE_REQUIRED`"用例通过（§6 T2） |
| N4 | 服务端状态目录无私钥材料 | ```powershell
$StateDir = 'E:\DB\W2M\tmp\2026-12-04\state'
Select-String -Path (Join-Path $StateDir '*') -Recurse -Pattern 'BEGIN PRIVATE KEY|BEGIN ENCRYPTED PRIVATE KEY'
``` | 无命中 |
| N5 | 代码中不存在把 bearer 反查成身份的新路径 | ```powershell
Get-ChildItem -Path 'src\relay\auth' -Recurse -Filter '*.mjs' -ErrorAction SilentlyContinue |
  Select-String -Pattern 'tokens\.get|authenticate\(|Bearer'
``` | 无命中（身份只从 `x-w2m-machine` + 公钥表解析） |
| N6 | 监听地址：8800 / 8790 / 8787 不对公网暴露 | 本包不适用（端口绑定属 W4/W6 部署包）；W1 中间件不监听端口、不绑定地址 | 写"本包不适用 + 原因"：W1 只导出可复用校验单元，不建 HTTP 服务 |
| N7 | 并发唯一性：同一份挑战 / 配对码只能登记一端 | 由 §6 T13 用例守护；脚本断言见该用例 | 恰好一端成功，另一端 `CHALLENGE_INVALID` / `KEY_UNKNOWN` |

## 6. 测试用例表

> 每行可落成一个 `node --test` 用例；时钟与 nonce 源全部注入，不依赖真实时间。夹具：`generateKeyPairSync('ed25519')` 生成成员 / operator 密钥对（口径 `src/chatops/device-signing.mjs:104`）。

| # | 用例名 | 前置状态 | 动作 | 期望（精确到 code / 状态码 / 文件是否存在） | 守护的断言# |
| --- | --- | --- | --- | --- | --- |
| T1 | 合法成员签名往返通过 | 成员公钥已登记；nonce 表空；注入固定时钟 | 用成员私钥对 `POST /v1/projects` 签名并验签 | `ok: true`；`actor.actor_kind='member'`；`actor.machine_id` 匹配；nonce 已入表 | N5 |
| T2 | 无签名请求被拒 | 同上 | 不带任何签名头发起写请求 | 401，`code='SIGNATURE_REQUIRED'` | N3 |
| T3 | 部分签名头被拒 | 同上 | 只带 `x-w2m-signature`，缺 ts / nonce | 401，`code='SIGNATURE_INCOMPLETE'` | N3 |
| T4 | 偏移恰好 120 s 通过 | 注入时钟；签名 ts = now − 120 s | 验签 | `ok: true`（边界闭区间，`skew > 120` 才拒） | — |
| T5 | 偏移 121 s 被拒（拒绝用例） | 同上；签名 ts = now − 121 s | 验签 | 401，`code='SIGNATURE_SKEW'` | — |
| T6 | body 被篡改被拒 | 合法签名后，验签侧 body 换成 `{"a":2}` | 验签 | 401，`code='SIGNATURE_BAD'` | — |
| T7 | path 被篡改被拒 | 签名 path `/v1/projects`，验签 path `/v1/task` | 验签 | 401，`code='SIGNATURE_BAD'` | — |
| T8 | method 被篡改被拒 | 签名 `POST`，验签按 `GET` | 验签 | 401，`code='SIGNATURE_BAD'` | — |
| T9 | nonce 重放被拒 | 同一 nonce 第一次验签通过 | 同一 nonce 第二次验签 | 第二次 401，`code='SIGNATURE_REPLAY'`；表内 nonce 数不增 | N7 |
| T10 | 未知机器 / 无公钥被拒 | `machine_id` 不在成员表 | 带签名验签 | 401，`code='KEY_UNKNOWN'` | — |
| T11 | 已撤销公钥被拒 | 公钥先登记后删除（撤销） | 用对应私钥签名验签 | 401，`code='KEY_REVOKED'` | — |
| T12 | 重启后公钥仍在、nonce 表清空（重启用例） | 登记成员并快照落盘；新建 auth 实例从快照恢复 | 恢复后验签旧签名（带旧 ts）；检查 nonce 表 | 公钥往返存在，`getPublicKey` 命中；旧 nonce 不被当作重放（内存表已清空）；旧 ts 出窗则按 `SIGNATURE_SKEW` 拒，记录该行为 | N1 |
| T13 | 并发：两份并发登记只用同一挑战码成一端（并发用例） | 同一 `challenge_id` 两台机同时提交登记 | 两路并发 `bindMemberPublicKey` | 恰好一路 `ok: true`；另一路 `code='CHALLENGE_INVALID'`（挑战一次性消费，`join-challenge.mjs:79`）；成员表只一条记录 | N7 |
| T14 | 空 body 签名往返 | body 为 `''` | 签名 + 验签 | `ok: true`；空 body 摘要与 3.2 固定口径一致 | — |
| T15 | query 重排序后验签通过 | 签名时 query `b=2&a=1`；验签侧按规范化顺序 `a=1&b=2` 重建 | 验签 | `ok: true`（规范化消除顺序差异） | — |
| T16 | 成员签名做 operator 动作被拒 | 成员身份通过验签；请求落到 operator 动作 | 角色判定 | 401，`code='OPERATOR_REQUIRED'` | — |
| T17 | 老 `unbound` 设备迁移请求被拒（迁移语义） | 载入老快照记录：无 `public_key` | 带信封签名请求 | 401，`code='KEY_UNKNOWN'`；不回退 bearer；投影面仍记 `unbound` raw（不改历史记录） | N1 |
| T18 | 老 bearer 被拒 | 请求带 `Authorization: Bearer <旧令牌>` | 中间件判定 | 401，`code='BEARER_TOKEN_RETIRED'`；不查 `tokens` 表 | N5 |
| T19 | operator 签名往返通过 | operator 公钥登记在 `operatorKeys` | operator 私钥签名验签 | `ok: true`；`actor.actor_kind='operator'`；`actor.machine_id=null` | — |
| T20 | 坏 PEM 公钥登记被拒 | 登记请求 `public_key` 非 PEM / 非 ed25519 | `bindMemberPublicKey` | `ok: false`，`code='BAD_PUBLIC_KEY'`；不落表 | N1 |

## 7. 与其它包的接口

| 对端包 | 我依赖它什么 | 它依赖我什么 | 谁先落地 | 未落地时的降级行为 |
| --- | --- | --- | --- | --- |
| W2 红线执行层 | W2 不需要 W1 的内部状态；只消费 W1 给出的 `Actor` 稳定形状（§3.1） | W2 需要"签名后可判定 actor"：`actor_id / actor_kind / fleet_id / machine_id / public_key_fingerprint`；字段缺失不得落控面写入 | W1 先落地 | W1 未落地时，W2 以 `actor='anonymous'` 运行并在审计里标记；写操作默认拒绝（不静默放行） |
| W4 协作服务端 | W4 复用 W1 的认证中间件单元（`createSignatureAuth` + `envelope.mjs`），不引用 `server.mjs` 路由表 | W4 装配自己的路由表、限流、状态目录；把每路由是否需签名、哪些是 operator 动作传给中间件 | W1 先落地 | W1 未落地时，W4 写路由全部 401；`/healthz`、`/v1/meta` 等公开端点不经过签名中间件 |
| W5 合并执行分离 | W5 记录 `submitter / executor` 标识，沿用 W1 的 `actor_id` 形状 | W5 不需要重新定义身份；队列项只存 actor 标识与公钥指纹，不存任何令牌 | W1 先；W5 后于 W4 | W1 未落地时 W5 不入队写操作；不发 derive token |
| W6 部署验收 | W6 按 §3.3 落 nginx 约束：443 → `127.0.0.1:8800`，不剥前缀；8800 仅回环 | W1 提供中间件对路径口径的契约（canonical path 定义） | W1 契约先于 W6 配置 | 未对齐 nginx 时全部写请求 `SIGNATURE_BAD`；验收以 §6 T7/T15 为判据 |
| 块 C 客户端身份迁移 | 客户端签名 / 私钥落盘实现不在本包；本包规定头名、基准串、失败码 | 客户端按 §3.2 基准串与 §3.5 头名签名；私钥存本机 0600 文件（既有身份目录口径 `src/agent/identity.mjs:43-54,168`；设备密钥文件 `src/agent/crypto.mjs:67,405-422`） | 服务端契约（本包）先冻结 | 旧客户端未迁移：collab 入口按 T2/T17 拒绝；不提供 bearer 过渡模式 |

## 8. 风险与停止条件

| 风险 | 触发信号（可观测） | 处置 |
| --- | --- | --- |
| 与 3.9.3 改动集碰撞 | `git status --porcelain -- src/relay/server.mjs src/relay/state.mjs src/relay/report.mjs` 出现非本包改动；或阶段 C 前需要改这些文件 | 立即停手，不重试；阶段 B 只做 `src/relay/auth/**` 新文件；阶段 C 必须等放行判据满足（`docs/COLLAB-DEV-PLAN.md:145-150`：上述路径干净 + 存在 3.9.3 提交） |
| 基准串两端漂移（HMAC-zero-key vs 裸 sha256、分隔符、版本段） | 合法签名全部 `SIGNATURE_BAD`；字节对比测试失败（参照 `test/chatops-device-signing.test.mjs:40-50`） | 冻结 v1 格式；新增基准串必须先过两端字节对比用例，不允许服务端单方面改格式 |
| nginx 改写前缀 / 剥离 `/v1` | 经 443 进来的请求集中 `SIGNATURE_BAD`，直连 8800 回环正常 | 核对 `proxy_pass` 与 `rewrite`（§3.3）；代码侧不做路径猜测对齐 |
| 老设备批量 `KEY_UNKNOWN` 锁死 | 上线后 401 `KEY_UNKNOWN` 占比异常；花名册大量 `unbound` | 灰度期先观测后强制；被锁设备走挑战重配对；不恢复 bearer 兜底 |
| nonce 表内存膨胀 | `nonceCache.size` 持续顶到 `max`；RSS 异常增长 | 既有淘汰已限界（§3.4）；若仍膨胀先查失败请求是否违规登记 nonce（必须验签通过才登记） |
| 公钥快照未往返导致重启掉线 | 重启后已登记设备全部 `KEY_UNKNOWN` | T12 守护；`saveDevices` / `restore` 字段往返同增同删（§3.10） |
| operator 公钥引导丢失 | 启动无 operator 公钥且无 bootstrap 通道 | 首启拒绝 operator 动作并显式报 `OPERATOR_KEY_NOT_CONFIGURED`（配置错误，非客户端失败）；不生成对称令牌兜底 |

## 9. 工作量与拆分建议

- **人日**：3（与 `docs/COLLAB-DEV-PLAN.md:44` 定稿一致）。拆分：签名中间件 1.5、信封 / 身份链 / 挑战绑定 1、接缝与迁移收尾 0.5。

### 建议提交切分（按依赖排序）

1. `feat(auth): Ed25519 请求签名校验中间件` —— `src/relay/auth/signature.mjs` + 单测（T1–T11、T14–T16、T18–T19）。
2. `feat(auth): 身份信封、actor 形状与 operator 公钥注册表` —— `src/relay/auth/envelope.mjs` + 单测（T17、T20）。
3. `feat(relay): 配对只登记公钥，移除 device_token 颁发` —— `members.mjs` / `state.mjs` / `persistence.mjs` / `cluster-sync.mjs` 接缝（阶段 C）。
4. `feat(relay): 签名中间件接入服务入口，退役 operator bearer` —— `server.mjs` 挂载与鉴权替换（阶段 C）。
5. `feat(relay): 一次性挑战扩展绑定设备公钥` —— `join-challenge.mjs` 增量扩展（阶段 C 前若该文件干净可提前）。

### 新增文件（阶段 B 可立即做，不碰冲突面）

| 文件 | 内容 |
| --- | --- |
| `src/relay/auth/signature.mjs` | §3.1、§3.2、§3.3、§3.4、§3.8 全部导出 |
| `src/relay/auth/envelope.mjs` | §3.5、§3.6、§3.7 导出 |
| `test/relay-auth-signature.test.mjs` | T1–T16、T18–T19 对应套件 |
| `test/relay-auth-envelope.test.mjs` | T17、T20 及 actor / 指纹用例 |

### 改动被占用 / 需等门禁的文件（阶段 C，3.9.3 提交后）

| 文件 | 改动 | 占用依据 |
| --- | --- | --- |
| `src/relay/state/members.mjs` | `pair()` 去令牌、公钥必填与落表（§3.10） | W1 落点（`docs/COLLAB-DEV-PLAN.md:40`）；状态层接缝 |
| `src/relay/server.mjs` | 中间件挂载点、bearer 网关与 operator token 比对替换（§3.10） | 3.9.3 在途改动集（`docs/COLLAB-DEV-PLAN.md:115`） |
| `src/relay/state.mjs` | 快照往返去 `device_token`、补 `public_key`；tokens 索引停用 | 3.9.3 在途改动集（`docs/COLLAB-DEV-PLAN.md:115`） |
| `src/relay/persistence.mjs` | `saveDevices` 字段全集；operator token 读写在 collab 链路停用 | 紧邻接缝，随状态层一起改 |
| `src/relay/cluster-sync.mjs` | 同步体去 `device_token`、补 `public_key` | 紧邻接缝 |
| `src/relay/join-challenge.mjs` | 挑战复用 + 公钥绑定扩展（§3.7） | 不在 §3 禁写清单，但属 relay 接缝；确认干净后再改 |
