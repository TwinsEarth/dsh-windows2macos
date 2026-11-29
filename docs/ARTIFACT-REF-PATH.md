# ArtifactRef 路径脱敏（v3.8.3）

状态：控制面 ref 不再携带任何 sink 路径；旧 ref 被 `verifyArtifactRef` 具名拒绝。

## 1. 改了什么

之前：

```json
{ "sink": { "kind": "dir", "rel_path": "objects/<object_id>.json" } }
```

现在：

```json
{ "sink": { "kind": "dir" } }
```

`object_id` 是随机 32 hex，且已经是所有 sink 的落盘文件名（`<object_id>.json`）。读方用本机 `sink.json` 的 root 加 `object_id` 解析，不需要从控制面拿路径。`sink.kind` 仍保留，因为它决定用哪个本地 sink 适配器，不是路径。

## 2. 拒绝规则

`verifyArtifactRef` 对以下字段返回 `ARTIFACT_PATH_EXPOSED`：

- 顶层：`rel_path`、`path`、`local_path`、`remote_path`、`root`、`dir`、`sink_path`
- `sink` 内：同名字段

这不是兼容性疏忽，而是刻意 fail-closed：如果接受一个旧 ref，路径就又回到了控制面。旧插件生成的 ref 需要重新生成，而不是放宽校验。

`createArtifactRef` 仍接受 `relPath` 作为 **本地写入后的校验输入**（拒绝 `..` 和空值），但不会把它写入 ref。`deliverArtifact` 的本地 sink 仍返回 `written.rel_path` 给自己用，ref 只带 `sink.kind`。

## 3. 读方怎么解析

```js
const objectId = ref.object_id;
const sink = loadArtifactSink(stateDir); // 本地配置，不在 ref 里
const read = await sink.readObject({ objectId, expectSha256: ref.cipher.sha256 });
```

`ref.cipher.sha256` 是密文哈希，读回时必须校验；`ref.plain.bytes` 只是大小，不含明文哈希。

## 4. 当前边界

- `scripts/webrtc-real-pair.mjs` 已改为用 `ref.object_id + '.json'` 在 teams sink root 下取回字节，不再读 `ref.sink.rel_path`。
- 传输对象存储（`src/agent/transfer/object-store.mjs`）的本地 `meta.json` 仍保留 `sink.rel_path` 作为本机续传元数据；它不是控制面 ref，也不进入 relay。若后续该 meta 要跨机传输，必须单独脱敏。
- HMAC 绑定的是新形状；旧 ref 即使 HMAC 正确也会先被路径检查拒绝。
