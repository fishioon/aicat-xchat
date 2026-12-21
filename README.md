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

- **Username** 是在渠道内唯一的固定逻辑账号。每个账号使用独立的凭据和运行目录。
- **App Bearer Token**：开发者 App 的 App-only Bearer Token（用于 Activity Stream 与订阅查询）。
- **OAuth Access Token**：用户 OAuth 2.0 Access Token（需包含 XChat 收发/公钥权限、`dm.read` 与 `offline.access`）。
- **OAuth Refresh Token / Client ID / Client Secret**：可选，用于 401 自动刷新用户令牌。
- **XChat 私钥 (Base64)**：粘贴官方 SDK `exportKeys` 导出的私钥 Base64，或直接导入原始二进制文件。启用时，插件用身份公钥和签名公钥匹配唯一的签名密钥版本。
- **X API 地址**：留空默认 `https://api.x.com`。

## 连接与重试

插件通过 Channel API v1 返回 username 和 X 的原始用户 ID。OAuth 令牌轮换后写入账号目录的私有文件，重启时按原始凭据指纹加载。平台 ID 变化会拒绝连接。

Activity Stream 收到的消息先持久化到本地队列。每次长轮询最多返回 200 条，收到宿主回传的游标后才删除已确认部分。队列损坏或游标不在可恢复范围内时，请停止渠道，从同一备份恢复宿主游标及队列。

## 检查与验收

```sh
npm run check
npm pack --ignore-scripts
npm run e2e -- --aicat ../aicat
```

### 账号展示资料

X API 返回的昵称、username 和头像写入 Room 展示资料的 `members[peer]`，其中 peer 是已校验私信的发送者账号。
`from` 始终是发送者 ID，`roomid` 是双方 ID 组成的会话 ID；绑定账号不能使用 `roomid`。
宿主按发送者取资料并传给私云，昵称仅用于展示，不作为身份依据。
E2E 产出 `identity-headers.json`，供 netcat Web 的账户绑定 E2E 继续验证完整链路。
