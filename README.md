# @aicat/xchat

`aicat` X 加密私信（XChat）渠道扩展，基于官方 `@xdevplatform/chat-xdk-server`（WASM）与 X Activity Stream 长连接。

## 能力范围

- 通过 X Activity Stream（`GET /2/activity/stream?start_time=...`）长连接接收一对一加密文字私信，自动检查并补齐 `chat.received` / `chat.sent` 持久订阅。
- 严格验签与端到端加解密：双方公钥均参与验签，失败刷新公钥重试一次，仍失败则记录至 `stateDirectory/quarantine/<event_uuid>.json` 并跳过。
- OAuth 2.0 401 自动刷新并将轮换后的令牌原子持久化在 `stateDirectory`（`0600`），按端点隔离 429 冷却，网络结果未知时不自动重发。
- 支持 `STOP`/`停止` 与 `START`/`恢复` 会话自动回复暂停命令，状态跨重启保留。
- 支持通过 MCP `messages_send` 加密外发文字回复。

## 配置项

在 `aicat` 扩展详情页填写并保存后点击启用：

- **App Bearer Token**：开发者 App 的 App-only Bearer Token（用于 Activity Stream 与订阅查询）。
- **OAuth Access Token**：用户 OAuth 2.0 Access Token（需包含 XChat 收发/公钥权限、`dm.read` 与 `offline.access`）。
- **OAuth Refresh Token / Client ID / Client Secret**：可选，用于 401 自动刷新用户令牌。
- **XChat 私钥 (Base64)**：官方 SDK `exportKeys` 导出的私钥 Base64。
- **签名密钥版本**：对应账号已注册的 `public_key_version`。
- **X API 地址**：留空默认 `https://api.x.com`。
- **X 账号 ID**：由启用前准备脚本调用 `/2/users/me` 自动校验并回填。

## 检查与验收

```sh
npm run check
npm pack --ignore-scripts
npm run e2e -- --aicat ../aicat
```
