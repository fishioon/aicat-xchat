import { XChatCrypto } from "./crypto";
import { XApiClient, XApiError, type XConfig } from "./x-api";

const errorMessages: Record<string, string> = {
  X_CONFIG_INVALID: "请先填写并保存 App Bearer Token、OAuth Access Token、XChat 私钥和签名密钥版本",
  X_AUTH_EXPIRED: "X 授权已过期，请检查 OAuth Token 或配置刷新凭据",
  X_TOKEN_REFRESH_FAILED: "X 令牌刷新失败，请检查 Client ID、Client Secret 和 Refresh Token",
  X_SUBSCRIPTION_FAILED: "无法检查或创建 X Activity Stream 私信订阅，请检查 dm.read 权限与额度",
  X_STREAM_UNAUTHORIZED: "App Bearer Token 无效或无权访问 Activity Stream",
  X_CRYPTO_INIT_FAILED: "XChat 私钥或签名密钥版本无效，请检查 Base64 编码与版本号",
};

try {
  const input = (await Bun.stdin.json()) as Partial<XConfig> | null;
  const config: XConfig = {
    appBearerToken: typeof input?.appBearerToken === "string" ? input.appBearerToken.trim() : "",
    accessToken: typeof input?.accessToken === "string" ? input.accessToken.trim() : "",
    refreshToken: typeof input?.refreshToken === "string" ? input.refreshToken.trim() : "",
    clientId: typeof input?.clientId === "string" ? input.clientId.trim() : "",
    clientSecret: typeof input?.clientSecret === "string" ? input.clientSecret.trim() : "",
    privateKeyB64: typeof input?.privateKeyB64 === "string" ? input.privateKeyB64.trim() : "",
    signingKeyVersion: typeof input?.signingKeyVersion === "string" ? input.signingKeyVersion.trim() : "",
    apiUrl: typeof input?.apiUrl === "string" ? input.apiUrl.trim() : "",
  };
  if (!config.appBearerToken || !config.accessToken || !config.privateKeyB64 || !config.signingKeyVersion) {
    throw new XApiError("X_CONFIG_INVALID");
  }

  const signal = AbortSignal.timeout(30_000);
  const client = new XApiClient(config);
  const me = await client.getMe(signal);
  const accountId = me.id;

  const crypto = new XChatCrypto(accountId, config.privateKeyB64, config.signingKeyVersion, client);
  try {
    await crypto.init();
    await crypto.ensureSigningKeys([accountId], true, signal);
  } finally {
    crypto.close();
  }

  await client.ensureSubscriptions(accountId, signal);

  const values: Record<string, string> = { accountId };
  if (client.rotatedTokens) {
    values.accessToken = client.rotatedTokens.accessToken;
    if (client.rotatedTokens.refreshToken) values.refreshToken = client.rotatedTokens.refreshToken;
  }
  process.stdout.write(JSON.stringify({ values }) + "\n");
} catch (error) {
  const code = error instanceof XApiError ? error.code : "";
  const fallback = error instanceof Error ? error.message : "X 渠道准备失败";
  process.stdout.write(JSON.stringify({ error: errorMessages[code] || fallback }) + "\n");
  process.exitCode = 1;
}
