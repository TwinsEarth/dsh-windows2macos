# 联合舰队默认 PTC（3.8.0）

## 行为

在 W2M 的“联合舰队（PlanB）”开关上勾选开启时，客户端向宿主发出
`POST /api/w2m/default-preset { "preset": "ptc" }`。宿主通过 DSH 设置服务写入
`agent-preset-registry` 命名空间的 `selectedDefault: "ptc"`，因此**之后新建的会话**默认使用
PTC preset。PTC 把工具调用组织在代码里，适合多步编排，Token 消耗通常更低。

关闭联合舰队时发送 `{ "preset": null }`，宿主执行 `unset`，删除用户覆盖值，让部署默认
（`agent-preset-registry.default`，通常是 `standard`）重新生效。

## 边界

- 写入只影响**之后创建**的会话；不切换、不改写当前会话。
- 当前会话内仍可通过 DSH 的 preset 选择器手动切回 Standard 或其他 preset。
- 路由只接受 `ptc`、`standard` 或 `null`，不接受任意 preset ID，也不暴露命名空间里的其他字段。
- 宿主没有 `settings` 服务时返回 `503 PRESET_SETTINGS_UNAVAILABLE`；设置服务拒绝写入时返回
  `409 PRESET_UPDATE_REFUSED`，不会伪装成功。
- 这不是 W2M 自己的配置副本；读取和写入都落在 DSH 的 settings provider 上。

## 验证

单元层：`test/default-preset-route.test.mjs` 覆盖读取、写入 PTC、unset 恢复、非法 preset、缺少
settings 服务、provider 拒绝六种路径。

真实 Loader 层：`test/loader-entry.test.mjs` 在一次性 DSH profile 中启动真实插件，通过
`connection.fetchRoutes` 直接调用该路由，确认 GET → POST PTC → GET（`selected_default=ptc`）→
POST null 恢复的完整闭环。

## 手动切回

1. 在会话内打开 DSH 的 preset 选择器，选择 Standard；这只影响当前/后续所选会话。
2. 若要让**新会话**也回到部署默认，关闭 W2M 的联合舰队开关；客户端会 unset 覆盖值。
