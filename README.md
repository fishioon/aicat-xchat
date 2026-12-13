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
- **X 账号 ID**：由渠道启动时调用 `/2/users/me` 自动校验并回填。

## 连接与重试

首次启用和重启时，即使 OAuth 令牌已过期，插件也只向宿主回填 `accountId`。轮换的令牌由插件按账号和原始凭据指纹保存。重启时复用已保存的令牌，避免重新绑定引起重复建连。

配套更新 aicat 宿主和 XChat 插件后，消息流接通才会显示“已连接”。正常重启会校验账号、公钥和订阅，然后打开一条消息流。订阅查询收到 HTTP 502、503 或 504 时，插件会在 1 秒、2 秒后分别重试这次查询，最多重试两次。

消息流返回 HTTP 429 时，查看 aicat 日志中的 `channel rate limit`。若响应明确指出连接数已满，日志会显示 `scope=connections`。`app` 和 `user` 分别表示应用和用户额度，`unknown` 表示无法确定。额度或剩余次数缺失时记作 `-1`。`retryAt` 是下次尝试时间，重启仍会沿用。没有有效的服务端等待时间时，插件默认等待 61 秒。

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
