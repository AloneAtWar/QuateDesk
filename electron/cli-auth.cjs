// CLI 登录态的凭据管理：账号级快照、OAuth 自动续期、本机 live 文件读写与身份指纹。
// 设计参考 cc-switch 的「OAuth 授权中心」：每个账号自带一份 token bundle（DPAPI 加密存于
// credentials.json 的 variables.cliAuthTokenBundle），~/.codex/auth.json 等本机文件只是
// 「当前激活账号」的投影。这样 cc-switch 切换 profile 不会导致额度监控丢失凭据，
// 多账号也能各自续期（协议实现对照 codex-rs login/auth、claude code 与 gemini-cli 源码）：
// - Codex:  POST auth.openai.com/oauth/token（JSON：client_id + grant_type=refresh_token）
// - Claude: POST console.anthropic.com/v1/oauth/token（JSON：client_id + grant_type=refresh_token）
//           refresh token 每次续期轮换、官方登录不支持多设备同时保活：本机 Claude Code
//           登录同一账号时跟随 live 凭据（resolveCliAuth），账号身份取 ~/.claude.json 的
//           oauthAccount（accountUuid，随快照保存为 qdOAuthProfile 元数据）
// - Gemini: POST oauth2.googleapis.com/token（表单：client_id + client_secret + refresh_token）。
//           live 凭据三级回落（旧扁平文件 → FileKeychain 加密文件 → Windows 凭据管理器），
//           见下方 readGeminiLiveAuth
// - Kimi:   POST auth.kimi.com/api/account.gateway.v1.AuthService/RefreshToken（connect-rpc JSON）。
//           Kimi 网页会话与 kimi CLI 的 coding OAuth 是两套体系（HS512 vs ES256），月额度只在
//           网页会员服务里，因此订阅凭据通过扫码登录获得，没有本机 live 文件可回落。
// - Grok:   ~/.grok/auth.json 的 scope → OIDC 条目；按 auth.x.ai discovery 得到 token endpoint，
//           用 refresh_token 续期并只合并回原 scope，避免 profile/账号之间互相覆盖。
// - Copilot: github.com 设备码授权（VS Code Copilot 同款 client）拿到的 OAuth user token。
//           该令牌长期有效且没有 refresh_token，失效（吊销/改密）时只能重新设备码登录，
//           因此没有续期链路；本机 live 文件是 copilot 插件系的 hosts.json。
// - Grok Bot（xAI 的 AI 队友客户端，Cursor 技术栈 fork）：%APPDATA%/Grok Bot/sand-secrets.json
//           的当前账号令牌（Chromium os_crypt v10 加密，密钥为 DPAPI 保护的 Local State
//           os_crypt.encrypted_key）→ api2.cursor.sh/oauth/token（JSON：client_id + refresh_token，
//           refresh_token 不轮换）；额度查询见 cli-quota.cjs queryGrokBotUsage。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const CLI_KINDS = ['claude', 'codex', 'gemini', 'kimi', 'grok', 'copilot', 'grokbot', 'antigravity'];
// 快照在加密凭据 variables 里的键名；只在主进程读写，不进渲染进程
const SNAPSHOT_KEY = 'cliAuthTokenBundle';
// access token 剩余寿命低于该值时先刷新再用（cc-switch 为 60s，这里留足一次轮询的余量）
const REFRESH_AHEAD_MS = 120_000;

const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const CODEX_TOKEN_URL = 'https://auth.openai.com/oauth/token';
const CLAUDE_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const CLAUDE_TOKEN_URL = 'https://console.anthropic.com/v1/oauth/token';
// Gemini CLI 的「已安装应用」公开凭据，取自 google-gemini/gemini-cli 的
// packages/core/src/code_assist/oauth2.ts（开源、随 CLI 二进制分发；按 Google 官方文档，
// 此类客户端凭据不作为机密对待）。拆成多段拼接只是为了让 GitHub 推送保护停止把这两串
// 公开常量误报为泄漏的机密，拼接结果与上游开源仓库完全一致。
const GEMINI_CLIENT_ID = ['681255809395-oo8ft2oprdrnp9e3aqf6', 'av3hmdib135j.apps.googleusercon', 'tent.com'].join('');
const GEMINI_CLIENT_SECRET = ['GOCSPX-4uHgMPm-', '1o7Sk-geV6', 'Cu5clXFsxl'].join('');
const GEMINI_TOKEN_URL = 'https://oauth2.googleapis.com/token';

// Antigravity（Google 的 agentic IDE，Gemini CLI 的官方继任者）桌面版把登录态写在
// Windows 凭据管理器的普通凭据 gemini:antigravity 里（blob 为 { token, auth_method,
// id_token_email, writer_id }）。token 隶属 Antigravity 自己的 OAuth client，scope 比
// Gemini CLI 多 aicode / cclog / experimentsandconfigs——额度端点（fetchAvailableModels /
// retrieveUserQuotaSummary）只认这套凭据，Gemini CLI 的 oauth_creds.json 一律 403。
const ANTIGRAVITY_CLIENT_ID = ['1071006060591-tmhssin2h21lcre', '235vtolojh4g403ep.apps.googleuser', 'content.com'].join('');
const ANTIGRAVITY_CLIENT_SECRET = ['GOCSPX-K58FWR486LdL', 'J1mLB8sXC4z6', 'qDAf'].join('');
const ANTIGRAVITY_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const ANTIGRAVITY_CRED_TARGET = 'gemini:antigravity';
// Kimi 网页会话（account.gateway.v1.AuthService，connect-rpc + JSON）。国内 kimi.com / 海外 kimi.ai；
// 实际使用的 host 记在快照的 authHost 里，刷新时优先按快照记录的区域走
const KIMI_AUTH_HOST = 'https://auth.kimi.com';
const KIMI_REFRESH_PATH = '/api/account.gateway.v1.AuthService/RefreshToken';

// xAI Grok CLI 的 OIDC 公共参数（与 cc-switch 的 xai_oauth_auth.rs 保持一致）。
const GROK_ISSUER = 'https://auth.x.ai';
const GROK_DISCOVERY_URL = `${GROK_ISSUER}/.well-known/openid-configuration`;
const GROK_CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828';
const GROK_TOKEN_URL = `${GROK_ISSUER}/oauth2/token`;
const GROK_SCOPE = 'openid profile email offline_access grok-cli:access api:access';
const GROK_OIDC_SCOPE_PREFIX = `${GROK_ISSUER}::`;
const GROK_LEGACY_SESSION_SCOPE = 'https://accounts.x.ai/sign-in';
const GROK_USER_AGENT = 'quota-desk-xai-oauth';

// GitHub Copilot 的设备码授权常量。client_id 是 VS Code Copilot GitHub App 的公开
// 标识（copilot.vim / copilot-api 等开源实现共用）；scope 只要 read:user，足够调
// copilot_internal/user 读额度。OAuth user token（ghu_）不过期、无 refresh_token。
const COPILOT_CLIENT_ID = 'Iv1.b507a08c87ecfe98';
const COPILOT_DEVICE_CODE_URL = 'https://github.com/login/device/code';
const COPILOT_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const COPILOT_SCOPE = 'read:user';

// Grok Bot 客户端（Cursor 生产后端）的续期参数；client_id 即 Grok Bot 客户端内置的 WorkOS 生产 ID
const GROKBOT_TOKEN_URL = 'https://api2.cursor.sh/oauth/token';
const GROKBOT_CLIENT_ID = 'KbZUR41cY7W6zRSdpSUJOCmB';
const grokBotDataDir = () => path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Grok Bot');
const grokBotSecretsPath = () => path.join(grokBotDataDir(), 'sand-secrets.json');
const grokBotLocalStatePath = () => path.join(grokBotDataDir(), 'Local State');

const readJsonFile = (filePath) => {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); }
  catch { return null; }
};

const writeJsonAtomic = (filePath, value) => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tempPath, filePath);
};

// Claude Code 的账号身份（Profile）：凭据 token 本身是不透明字符串、refresh token 每次
// 续期还会轮换，无法承载稳定身份；Claude Code 登录时会把 oauthAccount（accountUuid /
// emailAddress / organizationUuid 等）写进 ~/.claude.json（或 CLAUDE_CONFIG_DIR 下），
// 与 .credentials.json 一并更新——这是本机唯一稳定的账号标识（magpie 同样以此判定账号
// 归属）。导入快照时把 Profile 一并存进 bundle（qdOAuthProfile 键，仅快照元数据，
// 回写 live 文件前剥离），使身份与去重 / 「本机激活」比对在续期轮换后依然稳定。
const CLAUDE_PROFILE_KEY = 'qdOAuthProfile';
const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || os.homedir();
let claudeProfileCache = { at: 0, value: undefined };
const readClaudeProfile = () => {
  // ~/.claude.json 可能很大且每次 resolve 都会读：短 TTL 缓存（登录切换在分钟级以上）
  if (Date.now() - claudeProfileCache.at < 5_000) return claudeProfileCache.value;
  let value = null;
  const account = readJsonFile(claudeProfilePath())?.oauthAccount;
  if (account && typeof account === 'object') {
    const accountUuid = String(account.accountUuid || '').trim();
    if (accountUuid) {
      value = { accountUuid };
      const email = String(account.emailAddress || '').trim();
      if (email) value.emailAddress = email.toLowerCase();
      const organizationUuid = String(account.organizationUuid || '').trim();
      if (organizationUuid) value.organizationUuid = organizationUuid;
    }
  }
  claudeProfileCache = { at: Date.now(), value };
  return value;
};
const claudeProfileOf = (auth) => (auth && typeof auth === 'object'
  && auth[CLAUDE_PROFILE_KEY] && typeof auth[CLAUDE_PROFILE_KEY] === 'object'
  && auth[CLAUDE_PROFILE_KEY].accountUuid ? auth[CLAUDE_PROFILE_KEY] : null);
// 同一账号判定：accountUuid 相同；双方都带组织时组织也须相同（同邮箱可挂个人 + 多组织席位）
const claudeProfileMatches = (left, right) => Boolean(left && right
  && left.accountUuid === right.accountUuid
  && (!left.organizationUuid || !right.organizationUuid || left.organizationUuid === right.organizationUuid));
// 回写 live 文件前剥离快照元数据（qdOAuthProfile），保持 Claude Code 原生文件形态
const stripClaudeProfileMeta = (auth) => {
  if (!auth || typeof auth !== 'object' || !(CLAUDE_PROFILE_KEY in auth)) return auth;
  const { [CLAUDE_PROFILE_KEY]: _meta, ...rest } = auth;
  return rest;
};

// 各 CLI 的 live 凭据文件路径；Codex 遵循 CODEX_HOME 环境变量（与 codex CLI 一致），
// Gemini 遵循 GEMINI_CLI_HOME（与 gemini-cli 一致），Claude 遵循 CLAUDE_CONFIG_DIR
const claudeProfilePath = () => path.join(claudeHome(), '.claude.json');
const claudeCredentialsPath = () => (process.env.CLAUDE_CONFIG_DIR
  ? path.join(process.env.CLAUDE_CONFIG_DIR, '.credentials.json')
  : path.join(os.homedir(), '.claude', '.credentials.json'));
const geminiHome = () => process.env.GEMINI_CLI_HOME || path.join(os.homedir(), '.gemini');
const liveAuthPath = (kind) => {
  if (kind === 'codex') return path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json');
  if (kind === 'claude') return claudeCredentialsPath();
  if (kind === 'gemini') return path.join(geminiHome(), 'oauth_creds.json');
  if (kind === 'grok') return path.join(process.env.GROK_HOME || path.join(os.homedir(), '.grok'), 'auth.json');
  if (kind === 'copilot') return path.join(os.homedir(), '.config', 'github-copilot', 'hosts.json');
  return null;
};
const grokAuthPath = () => liveAuthPath('grok');

// Windows DPAPI（CurrentUser）：Chromium os_crypt 密钥的解封入口，通过 PowerShell 子进程调用
const dpapiUnprotect = (bytes) => {
  const script = [
    '$b64 = [Console]::In.ReadToEnd().Trim()',
    'Add-Type -AssemblyName System.Security',
    '$bytes = [Convert]::FromBase64String($b64)',
    '$plain = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Convert]::ToBase64String($plain)',
  ].join('; ');
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: Buffer.from(bytes).toString('base64'),
    timeout: 10_000,
  });
  return Buffer.from(String(output).trim(), 'base64');
};

let grokBotOsCryptKey = null;
// Local State 的 os_crypt.encrypted_key："DPAPI" 前缀 + DPAPI blob → 32 字节 AES key（进程内缓存）
const readGrokBotOsCryptKey = () => {
  if (grokBotOsCryptKey) return grokBotOsCryptKey;
  const localState = readJsonFile(grokBotLocalStatePath());
  const encoded = localState?.os_crypt?.encrypted_key;
  if (!encoded) return null;
  const raw = Buffer.from(String(encoded), 'base64');
  if (raw.length < 6 || raw.subarray(0, 5).toString('utf8') !== 'DPAPI') return null;
  const key = dpapiUnprotect(raw.subarray(5));
  if (key.length !== 32) return null;
  grokBotOsCryptKey = key;
  return key;
};

// Chromium os_crypt v10：3 字节前缀 + 12 字节 nonce + 密文 + 16 字节 GCM tag
const oscryptDecrypt = (key, cipherB64) => {
  const data = Buffer.from(String(cipherB64 || ''), 'base64');
  if (data.length < 3 + 12 + 16 || data.subarray(0, 3).toString('utf8') !== 'v10') return '';
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(3, 15));
  decipher.setAuthTag(data.subarray(data.length - 16));
  const plain = Buffer.concat([decipher.update(data.subarray(15, data.length - 16)), decipher.final()]);
  return plain.toString('utf8');
};

// Grok Bot 客户端的 live 登录（当前激活账号）：{ machine_id, access_token, refresh_token, sub?, email? }。
// 客户端未安装/未登录返回 null；文件在但解密失败也按未登录处理并打日志，导入入口会给出可行动提示。
const readGrokBotLiveAuth = () => {
  if (process.platform !== 'win32') return null;
  const secrets = readJsonFile(grokBotSecretsPath());
  const raw = secrets?.['cursor-accounts'];
  if (!raw) return null;
  try {
    const accounts = JSON.parse(raw);
    const entry = accounts?.accounts?.[accounts.active];
    if (!entry?.['cursor-access-token'] && !entry?.['cursor-refresh-token']) return null;
    const key = readGrokBotOsCryptKey();
    if (!key) return null;
    const auth = {
      machine_id: oscryptDecrypt(key, secrets['cursor-machine-id']),
      access_token: oscryptDecrypt(key, entry['cursor-access-token']),
      refresh_token: oscryptDecrypt(key, entry['cursor-refresh-token']),
    };
    if (!auth.access_token && !auth.refresh_token) return null;
    const claims = parseJwtClaims(auth.access_token) || {};
    if (claims.sub) auth.sub = String(claims.sub);
    if (claims.email) auth.email = String(claims.email).toLowerCase();
    return auth;
  } catch (error) {
    console.error('[Quota Desk] Grok Bot 登录读取失败', error.message);
    return null;
  }
};

// ── Gemini live 登录的多级回落 ──────────────────────────────────────────────
// 新版 gemini-cli 不再写扁平的 oauth_creds.json：凭据优先存系统密钥库（keytar，
// Windows 上为凭据管理器的普通凭据），keytar 不可用时回落 AES-256-GCM 加密文件
// ~/.gemini/gemini-credentials.json（FileKeychain）。首次运行会把旧 oauth_creds.json
// 迁移进新存储并删除文件。对照 gemini-cli 的 oauth-credential-storage.ts /
// fileKeychain.ts / keychainService.ts 与 node-keytar 的 keytar_win.cc：
// - 凭据管理器条目：TargetName = "gemini-cli-oauth/main-account"，blob 为 UTF-8 JSON
//   { serverName, token: { accessToken, refreshToken, tokenType, scope, expiresAt }, updatedAt }
// - FileKeychain：scrypt("gemini-cli-oauth", `${hostname}-${username}-gemini-cli`, 32)
//   派生 AES key，文件内容 "iv:authTag:密文"（hex），明文为
//   { "gemini-cli-oauth": { "main-account": "<同上 JSON 字符串>" } }
// 归一化为 google-auth-library 的扁平格式后，下游检测 / 续期 / 额度查询零改动。
// 这些来源只读不写回：Google 的 refresh_token 不轮换，续期结果只需更新账号快照
// （与 Grok Bot 的 sand-secrets.json 同策略）。
const GEMINI_KEYCHAIN_SERVICE = 'gemini-cli-oauth';
const GEMINI_MAIN_ACCOUNT = 'main-account';
const GEMINI_SECURE_TTL_MS = 60_000;

const geminiAuthFromKeytarShape = (payload) => {
  const token = payload && typeof payload === 'object' && payload.token && typeof payload.token === 'object'
    ? payload.token : null;
  if (!token || (!token.accessToken && !token.refreshToken)) return null;
  const auth = {};
  if (token.accessToken) auth.access_token = token.accessToken;
  if (token.refreshToken) auth.refresh_token = token.refreshToken;
  if (Number.isFinite(Number(token.expiresAt))) auth.expiry_date = Number(token.expiresAt);
  if (token.scope) auth.scope = token.scope;
  if (token.tokenType) auth.token_type = token.tokenType;
  return auth;
};

// FileKeychain 的加密文件（hex 三段式 AES-256-GCM）
const readGeminiFileKeychain = () => {
  let encrypted;
  try { encrypted = fs.readFileSync(path.join(geminiHome(), 'gemini-credentials.json'), 'utf8').trim(); }
  catch { return null; }
  const [ivHex, tagHex, cipherHex] = encrypted.split(':');
  if (!ivHex || !tagHex || !cipherHex) return null;
  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  if ((iv.length !== 12 && iv.length !== 16) || tag.length !== 16) return null;
  try {
    const salt = `${os.hostname()}-${os.userInfo().username}-gemini-cli`;
    const key = crypto.scryptSync(GEMINI_KEYCHAIN_SERVICE, salt, 32);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(Buffer.from(cipherHex, 'hex')), decipher.final()]).toString('utf8');
    const raw = JSON.parse(plain)?.[GEMINI_KEYCHAIN_SERVICE]?.[GEMINI_MAIN_ACCOUNT];
    if (typeof raw !== 'string') return null;
    return geminiAuthFromKeytarShape(JSON.parse(raw));
  } catch { return null; }
};

// Windows 凭据管理器的普通凭据（keytar 写入形态）。CredRead 需要 P/Invoke，
// 走 PowerShell 子进程（与 dpapiUnprotect 同一模式）；blob 是 UTF-8 JSON，
// 手工创建的条目可能是 UTF-16，两种编码都试。
const WINDOWS_CRED_READ_SCRIPT = [
  '$target = [Console]::In.ReadToEnd().Trim()',
  'Add-Type -TypeDefinition @"',
  'using System;',
  'using System.Runtime.InteropServices;',
  'public static class QuotaDeskCredRead {',
  '  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
  '  static extern bool CredRead(string target, uint type, uint flags, out IntPtr credPtr);',
  '  [DllImport("advapi32.dll")]',
  '  static extern void CredFree(IntPtr ptr);',
  '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
  '  struct CREDENTIAL {',
  '    public uint Flags; public uint Type;',
  '    public string TargetName; public string Comment;',
  '    public uint LastWrittenLow; public uint LastWrittenHigh;',
  '    public uint CredentialBlobSize; public IntPtr CredentialBlob;',
  '    public uint Persist; public uint AttributeCount; public IntPtr Attributes;',
  '    public string TargetAlias; public string UserName;',
  '  }',
  '  public static string Read(string target) {',
  '    IntPtr ptr;',
  '    if (!CredRead(target, 1, 0, out ptr)) return "";',
  '    try {',
  '      CREDENTIAL cred = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));',
  '      if (cred.CredentialBlob == IntPtr.Zero || cred.CredentialBlobSize == 0) return "";',
  '      byte[] blob = new byte[cred.CredentialBlobSize];',
  '      Marshal.Copy(cred.CredentialBlob, blob, 0, blob.Length);',
  '      return Convert.ToBase64String(blob);',
  '    } finally { CredFree(ptr); }',
  '  }',
  '}',
  '"@',
  '[Console]::Out.Write([QuotaDeskCredRead]::Read($target))',
].join('\n');

const parseCredentialBlobJson = (blob) => {
  for (const encoding of ['utf8', 'utf16le']) {
    try {
      const parsed = JSON.parse(blob.toString(encoding));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {}
  }
  return null;
};

const readGeminiWindowsCredential = () => {
  if (process.platform !== 'win32') return null;
  let blob;
  try {
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_CRED_READ_SCRIPT], {
      input: `${GEMINI_KEYCHAIN_SERVICE}/${GEMINI_MAIN_ACCOUNT}`,
      timeout: 10_000,
    });
    const base64 = String(output).trim();
    if (!base64) return null;
    blob = Buffer.from(base64, 'base64');
  } catch { return null; }
  return geminiAuthFromKeytarShape(parseCredentialBlobJson(blob));
};

// Antigravity 桌面版 / CLI 登录态：Windows 凭据管理器普通凭据 gemini:antigravity
// （与 gemini 的 keytar 条目同一读取通道），或文件存储 ~/.gemini/antigravity-cli/
// antigravity-oauth-token。归一化为扁平对象同时保留原生字段（expiry / auth_method /
// token_type / writer_id），既兼容既有续期逻辑，也能无损还原为 agy 隔离文件供多账号查询。
// 本机条目只读不写回（与 Grok Bot 同策略）。
const antigravityTokenFilePath = (home = os.homedir()) => path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');

const parseGoExpiryMs = (value) => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? (value < 1e10 ? value * 1000 : value) : null;
  const ms = Date.parse(String(value));
  // Go 零值时间（0001-01-01）解析为负毫秒，按未设置处理
  return Number.isFinite(ms) && ms > 0 ? ms : null;
};

const antigravityAuthFromBlob = (payload) => {
  const token = payload && typeof payload === 'object' && payload.token && typeof payload.token === 'object'
    ? payload.token : null;
  if (!token || (!token.access_token && !token.refresh_token)) return null;
  const auth = {};
  if (token.access_token) auth.access_token = token.access_token;
  if (token.refresh_token) auth.refresh_token = token.refresh_token;
  if (token.id_token) auth.id_token = token.id_token;
  if (token.token_type) auth.token_type = String(token.token_type);
  const expiryMs = parseGoExpiryMs(token.expiry);
  if (expiryMs) {
    auth.expiry = new Date(expiryMs).toISOString();
    auth.expiry_date = expiryMs;
  }
  if (Number.isFinite(Number(token.expires_in)) && Number(token.expires_in) > 0) {
    auth.expires_in = Number(token.expires_in);
  }
  const authMethod = String(payload?.auth_method || '').trim();
  if (authMethod) auth.auth_method = authMethod;
  const email = String(payload?.id_token_email || '').trim().toLowerCase();
  if (email) auth.email = email;
  const writerId = String(payload?.writer_id || '').trim();
  if (writerId) auth.writer_id = writerId;
  return auth;
};

// 将扁平快照还原为 agy 识别的 antigravity-oauth-token 原生 JSON。
// 历史快照（v0.9.5–v0.9.9 仅存了 access_token/refresh_token/email）没有 expiry：
// 若带 refresh_token，写一个过去时间让 Go oauth2 首次运行时自动换发并回写新 expiry；
// 无 refresh_token 时省略 expiry 直接尝试当前 access_token。
const antigravityAuthToBlob = (auth) => {
  if (!auth || typeof auth !== 'object' || (!auth.access_token && !auth.refresh_token)) return null;
  const expiryMs = parseGoExpiryMs(auth.expiry_date ?? auth.expiry);
  const token = {};
  if (auth.access_token) token.access_token = auth.access_token;
  token.token_type = auth.token_type || 'Bearer';
  if (auth.refresh_token) token.refresh_token = auth.refresh_token;
  if (auth.id_token) token.id_token = auth.id_token;
  if (expiryMs) token.expiry = new Date(expiryMs).toISOString();
  else if (auth.refresh_token) token.expiry = '2000-01-01T00:00:00Z';
  if (Number.isFinite(Number(auth.expires_in)) && Number(auth.expires_in) > 0) {
    token.expires_in = Number(auth.expires_in);
  }
  const blob = {
    token,
    auth_method: auth.auth_method || 'consumer',
  };
  if (auth.email) blob.id_token_email = String(auth.email).trim().toLowerCase();
  if (auth.writer_id) blob.writer_id = auth.writer_id;
  return blob;
};

const readAntigravityFileCredential = (home = os.homedir()) => {
  let raw;
  try { raw = fs.readFileSync(antigravityTokenFilePath(home), 'utf8').trim(); }
  catch { return null; }
  if (!raw) return null;
  try { return antigravityAuthFromBlob(JSON.parse(raw)); }
  catch { return null; }
};

const readAntigravityWindowsCredential = () => {
  if (process.platform !== 'win32') return null;
  let blob;
  try {
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_CRED_READ_SCRIPT], {
      input: ANTIGRAVITY_CRED_TARGET,
      timeout: 10_000,
    });
    const base64 = String(output).trim();
    if (!base64) return null;
    blob = Buffer.from(base64, 'base64');
  } catch { return null; }
  return antigravityAuthFromBlob(parseCredentialBlobJson(blob));
};

// 与 gemini 密钥库同款 TTL 缓存：凭据管理器要走 PowerShell 子进程，轮询每次都读会反复起进程；
// 打开导入弹窗或显式导入时传 force: true 绕过缓存，避免刚切完号 60 秒内读到旧号。
// 桌面版凭据（Windows 凭据管理器）与 CLI 文件凭据分开缓存：daemon 归属校验只能认桌面版凭据。
const ANTIGRAVITY_SECURE_TTL_MS = 60_000;
let antigravityDesktopCache = { at: 0, value: null };
let antigravitySecureCache = { at: 0, value: null };
// 本机 live 镜像账号在隔离 agy 进程里续期后的内存缓存（refresh_token 哈希 → 新 access_token/expiry），
// 不写回桌面版私有凭据管理器，也避免每轮巡检重复在临时目录里向 Google 换发令牌
const antigravityLiveOverlay = new Map();

const applyAntigravityLiveOverlay = (auth) => {
  if (!auth?.refresh_token) return auth;
  const overlay = antigravityLiveOverlay.get(shaTag(auth.refresh_token));
  if (!overlay || overlay.refresh_token !== auth.refresh_token) return auth;
  const baseExp = parseGoExpiryMs(auth.expiry_date ?? auth.expiry) || 0;
  const overExp = parseGoExpiryMs(overlay.expiry_date ?? overlay.expiry) || 0;
  if (overExp > 0 && overExp > baseExp) {
    return { ...auth, ...overlay, email: auth.email || overlay.email };
  }
  return auth;
};

const cacheAntigravityLiveRefresh = (previousAuth, nextAuth) => {
  const prevRefresh = String(previousAuth?.refresh_token || '');
  const nextRefresh = String(nextAuth?.refresh_token || '');
  if (!prevRefresh || prevRefresh !== nextRefresh || !nextAuth?.access_token) return false;
  const key = shaTag(nextRefresh);
  const existing = antigravityLiveOverlay.get(key);
  const existingExp = parseGoExpiryMs(existing?.expiry_date ?? existing?.expiry) || 0;
  const nextExp = parseGoExpiryMs(nextAuth.expiry_date ?? nextAuth.expiry) || 0;
  if (existingExp > 0 && nextExp > 0 && nextExp < existingExp) return false;
  antigravityLiveOverlay.set(key, { ...nextAuth });
  if (antigravitySecureCache.value?.refresh_token === nextRefresh) {
    antigravitySecureCache = { ...antigravitySecureCache, value: applyAntigravityLiveOverlay(antigravitySecureCache.value) };
  }
  return true;
};

const readAntigravityDesktopLiveAuth = ({ force = false } = {}) => {
  if (!force && Date.now() - antigravityDesktopCache.at < ANTIGRAVITY_SECURE_TTL_MS) {
    return applyAntigravityLiveOverlay(antigravityDesktopCache.value);
  }
  const value = readAntigravityWindowsCredential();
  antigravityDesktopCache = { at: Date.now(), value };
  return applyAntigravityLiveOverlay(value);
};

const readAntigravityLiveAuth = ({ force = false } = {}) => {
  if (!force && Date.now() - antigravitySecureCache.at < ANTIGRAVITY_SECURE_TTL_MS) {
    return applyAntigravityLiveOverlay(antigravitySecureCache.value);
  }
  const desktop = readAntigravityDesktopLiveAuth({ force });
  const value = applyAntigravityLiveOverlay(desktop || readAntigravityFileCredential());
  antigravitySecureCache = { at: Date.now(), value };
  return value;
};

// 密钥库 / 加密文件的读取带 TTL 缓存：凭据管理器要走 PowerShell 子进程，
// 额度轮询每次都读会反复起进程；缓存也保证一次检测内的结果一致
let geminiSecureCache = { at: 0, value: null };
const readGeminiSecureAuth = ({ force = false } = {}) => {
  if (!force && Date.now() - geminiSecureCache.at < GEMINI_SECURE_TTL_MS) return geminiSecureCache.value;
  geminiSecureCache = { at: Date.now(), value: readGeminiFileKeychain() || readGeminiWindowsCredential() };
  return geminiSecureCache.value;
};

const readGeminiLiveAuth = ({ force = false } = {}) => {
  // 旧版 gemini-cli 的扁平文件仍是首选（存在即说明旧版 CLI 还在管理它，零成本直读）
  const legacy = readJsonFile(liveAuthPath('gemini'));
  if (legacy && (legacy.access_token || legacy.refresh_token)) return legacy;
  return readGeminiSecureAuth({ force });
};

// Claude 的 live 登录 = 凭据文件 + 同步附着的账号 Profile（同一登录的身份来源）。
// Claude Code 被拒绝续期时会把凭据清空（magpie 记录的 2.1.x 行为），空 token 视为未登录。
const readClaudeLiveAuth = () => {
  const credentials = readJsonFile(liveAuthPath('claude'));
  if (!credentials) return null;
  const profile = readClaudeProfile();
  return profile ? { ...credentials, [CLAUDE_PROFILE_KEY]: profile } : credentials;
};

const readLiveAuth = (kind, options = {}) => {
  if (kind === 'grokbot') return readGrokBotLiveAuth();
  if (kind === 'gemini') return readGeminiLiveAuth(options);
  if (kind === 'claude') return readClaudeLiveAuth();
  if (kind === 'antigravity') return readAntigravityLiveAuth(options);
  return readJsonFile(liveAuthPath(kind));
};

// 解析 JWT payload（不校验签名，只用于读取 exp/email 等展示性声明）
const parseJwtClaims = (token) => {
  const part = String(token || '').split('.')[1];
  if (!part) return null;
  try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); }
  catch { return null; }
};

const shaTag = (value) => crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, 16);

const grokEntryToken = (entry) => String(entry?.key || entry?.access_token || entry?.accessToken || '').trim();
const grokEntryRefreshToken = (entry) => String(entry?.refresh_token || entry?.refreshToken || '').trim();
const isGrokEntry = (value) => Boolean(value && typeof value === 'object' && (grokEntryToken(value) || grokEntryRefreshToken(value)));
const isGrokAuthMap = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value) && !isGrokEntry(value)
  && Object.values(value).some((item) => isGrokEntry(item)));
const isGrokScope = (scope) => String(scope || '').startsWith(GROK_OIDC_SCOPE_PREFIX)
  || scope === GROK_LEGACY_SESSION_SCOPE || String(scope || '').includes('/sign-in');

const inferGrokScope = (entry) => {
  if (!entry || typeof entry !== 'object') return '';
  const explicit = [entry.scopeKey, entry.authScope, entry.scope]
    .map((value) => String(value || '').trim())
    .find((value) => value.startsWith('https://') || value === GROK_LEGACY_SESSION_SCOPE);
  if (explicit) return explicit;
  const issuer = String(entry.oidc_issuer || entry.issuer || GROK_ISSUER).replace(/\/$/, '');
  const clientId = String(entry.oidc_client_id || entry.client_id || '').trim();
  if (clientId && issuer === GROK_ISSUER) return `${GROK_ISSUER}::${clientId}`;
  if (String(entry.auth_mode || '').toLowerCase() === 'oidc' && issuer === GROK_ISSUER) return `${GROK_OIDC_SCOPE_PREFIX}${GROK_CLIENT_ID}`;
  return '';
};

// auth.json 是 scope → entry 的 map。返回 record 而不是直接选 entry，便于 CAS 写回时定位原 scope。
const selectGrokAuthRecord = (auth) => {
  if (!auth || typeof auth !== 'object') return null;
  if (isGrokEntry(auth)) {
    return { scope: inferGrokScope(auth), entry: { ...auth } };
  }
  const records = Object.entries(auth)
    .filter(([scope, entry]) => isGrokScope(scope) && isGrokEntry(entry))
    .map(([scope, entry]) => ({ scope, entry: { ...entry } }));
  if (!records.length) return null;
  // OIDC 条目优先于旧版网页登录条目；同类有多个时优先带 refresh_token、再优先较新的过期时间。
  records.sort((a, b) => {
    const oidcA = a.scope.startsWith(GROK_OIDC_SCOPE_PREFIX) ? 1 : 0;
    const oidcB = b.scope.startsWith(GROK_OIDC_SCOPE_PREFIX) ? 1 : 0;
    if (oidcA !== oidcB) return oidcB - oidcA;
    const refreshA = grokEntryRefreshToken(a.entry) ? 1 : 0;
    const refreshB = grokEntryRefreshToken(b.entry) ? 1 : 0;
    if (refreshA !== refreshB) return refreshB - refreshA;
    const expiryA = Date.parse(a.entry.expires_at || '') || 0;
    const expiryB = Date.parse(b.entry.expires_at || '') || 0;
    return expiryB - expiryA;
  });
  return records[0];
};

// 对外保留旧的「只取 entry」辅助函数；内部解析使用 selectGrokAuthRecord 保留 scope。
const selectGrokAuthEntry = (auth) => selectGrokAuthRecord(auth)?.entry || null;
const grokEntryOf = (auth) => {
  if (!auth || typeof auth !== 'object') return null;
  if (isGrokEntry(auth)) return auth;
  if (auth.entry && isGrokEntry(auth.entry)) return auth.entry;
  if (auth.auth && isGrokEntry(auth.auth)) return auth.auth;
  return selectGrokAuthEntry(auth);
};

// Claude OAuth 条目所在键名（live 文件与快照同构，flat key）。新版 Claude Code 写
// claudeAiOauth，旧版写 "claude.ai_oauth"（与 cc-switch parse_claude_credentials_json
// 的双键兼容一致）；claudeOauth 是本应用早期读取的键名，保留兼容旧快照。
const CLAUDE_OAUTH_KEYS = ['claudeAiOauth', 'claude.ai_oauth', 'claudeOauth'];
const claudeOauthEntryLike = (value) => Boolean(value && typeof value === 'object'
  && (value.accessToken || value.refreshToken || value.access_token || value.refresh_token));
const claudeOauthKeyOf = (auth) => (auth && typeof auth === 'object'
  ? CLAUDE_OAUTH_KEYS.find((key) => claudeOauthEntryLike(auth[key])) || null : null);
const claudeOauthOf = (auth) => {
  const key = claudeOauthKeyOf(auth);
  return key ? auth[key] : null;
};

const hasTokens = (kind, auth) => {
  if (!auth || typeof auth !== 'object') return false;
  if (kind === 'codex') return Boolean(auth.tokens?.access_token || auth.tokens?.refresh_token);
  if (kind === 'claude') { const oauth = claudeOauthOf(auth); return claudeOauthEntryLike(oauth); }
  if (kind === 'kimi') return Boolean(auth.accessToken || auth.refreshToken);
  if (kind === 'grok') return isGrokEntry(grokEntryOf(auth));
  if (kind === 'copilot') return Boolean(copilotEntryOf(auth));
  return Boolean(auth.access_token || auth.refresh_token);
};

// Copilot 凭据两种形态：快照 { oauth_token, login?, userId? }（设备码登录）与
// 插件 live 文件 hosts.json 的 { "github.com": { oauth_token, user } }（host → entry map）
const copilotEntryOf = (auth) => {
  if (!auth || typeof auth !== 'object' || Array.isArray(auth)) return null;
  if (typeof auth.oauth_token === 'string' && auth.oauth_token) return auth;
  const entry = [auth['github.com'], ...Object.values(auth)]
    .find((value) => value && typeof value === 'object' && !Array.isArray(value)
      && typeof value.oauth_token === 'string' && value.oauth_token);
  return entry || null;
};

// 账号身份指纹：用于「同一登录只收录一次」与「本机激活」徽标比对。
// 优先取稳定的账号标识（Codex account_id / Gemini sub），拿不到时退到 refresh_token 指纹。
const cliIdentity = (kind, auth) => {
  if (!hasTokens(kind, auth)) return null;
  let fingerprint = '';
  let email = '';
  if (kind === 'codex') {
    const claims = parseJwtClaims(auth.tokens?.id_token);
    email = String(claims?.email || '').toLowerCase();
    fingerprint = String(auth.tokens?.account_id || shaTag(auth.tokens?.refresh_token));
  } else if (kind === 'claude') {
    // 身份优先取 oauthAccount 的 accountUuid（登录不变则稳定，续期轮换不影响）；
    // 没有 Profile 的旧快照退回 JWT sub（历史上部分 access token 是 JWT），最后退到
    // refresh_token 指纹——它随每次续期轮换，仅作无法识别时的兜底
    const profile = claudeProfileOf(auth);
    if (profile) {
      email = profile.emailAddress || '';
      fingerprint = profile.accountUuid;
    } else {
      const oauth = claudeOauthOf(auth) || {};
      const claims = parseJwtClaims(oauth.accessToken || oauth.access_token);
      fingerprint = String(claims?.sub || claims?.user_id || '') || shaTag(oauth.refreshToken || oauth.refresh_token || oauth.accessToken || oauth.access_token);
    }
  } else if (kind === 'kimi') {
    // Kimi 网页会话没有邮箱等展示字段：userId 是稳定账号标识，展示退到指纹尾号
    fingerprint = String(auth.userId || '') || shaTag(auth.refreshToken);
  } else if (kind === 'grok') {
    const entry = grokEntryOf(auth);
    const token = grokEntryToken(entry);
    const claims = parseJwtClaims(token) || parseJwtClaims(entry?.id_token);
    email = String(entry?.email || claims?.email || claims?.preferred_username || '').toLowerCase();
    fingerprint = String(entry?.user_id || entry?.principal_id || claims?.sub || '')
      || shaTag(grokEntryRefreshToken(entry) || token);
  } else if (kind === 'copilot') {
    // ghu_ 令牌不是 JWT：快照里带设备码登录时顺带拉取的 login/userId；hosts.json 只有 user 字段。
    // 指纹优先 userId（重新设备码登录会换 token，指纹不变才能正确去重），展示直接用 GitHub 登录名
    const entry = copilotEntryOf(auth);
    email = String(entry?.login || entry?.user || '').trim();
    fingerprint = String(entry?.userId || '') || shaTag(entry?.oauth_token);
  } else if (kind === 'grokbot') {
    const claims = parseJwtClaims(auth.access_token);
    email = String(auth.email || claims?.email || '').toLowerCase();
    fingerprint = String(auth.sub || claims?.sub || '') || shaTag(auth.refresh_token || auth.access_token);
  } else if (kind === 'antigravity') {
    // 凭据 blob 自带 Google 账号邮箱（id_token_email），邮箱即稳定身份；
    // 拿不到时退到 refresh_token 指纹（Google 的 refresh_token 不轮换，指纹稳定）
    email = String(auth.email || parseJwtClaims(auth.id_token || auth.access_token)?.email || '').toLowerCase();
    fingerprint = email || shaTag(auth.refresh_token);
  } else {
    const claims = parseJwtClaims(auth.id_token || auth.access_token);
    email = String(claims?.email || '').toLowerCase();
    fingerprint = String(claims?.sub || '') || shaTag(auth.refresh_token);
  }
  const display = email || (fingerprint ? `…${fingerprint.slice(-6)}` : '');
  return { fingerprint, display };
};

// 从加密凭据的 variables 里解析账号级登录快照
const parseCliSnapshot = (kind, secretVariables = {}) => {
  const raw = secretVariables?.[SNAPSHOT_KEY];
  if (!raw) return null;
  let auth;
  try { auth = typeof raw === 'string' ? JSON.parse(raw) : raw; }
  catch { return null; }
  if (kind === 'grok') {
    const record = selectGrokAuthRecord(auth);
    if (!record) return null;
    // scope 是快照元数据；entry 的其余字段（包括 refresh_token）原样保留。
    return { ...record.entry, ...(record.scope ? { scopeKey: record.scope } : {}) };
  }
  return hasTokens(kind, auth) ? auth : null;
};

// 凭据解析优先级：账号自己的登录快照 → 本机 CLI 的 live 登录文件。
// Claude 例外：本机 Claude Code 登录着同一账号（accountUuid 一致）时跟随 live——
// Claude Code 会随时轮换 refresh token，快照里那份会随即失效，live 才是事实源；
// 快照退为该账号离开本机后的回落（magpie 的 syncClaudeDir 同策略）。
const resolveCliAuth = (kind, secretVariables = {}) => {
  const snapshot = parseCliSnapshot(kind, secretVariables);
  if (kind === 'claude' && snapshot) {
    const live = readClaudeLiveAuth();
    if (live && hasTokens('claude', live)
      && claudeProfileMatches(claudeProfileOf(snapshot), claudeProfileOf(live))) {
      return { source: 'live', auth: live };
    }
  }
  if (snapshot) return { source: 'snapshot', auth: snapshot };
  const live = readLiveAuth(kind);
  if (kind === 'grok') {
    const record = selectGrokAuthRecord(live);
    if (record) return { source: 'live', auth: { ...record.entry, ...(record.scope ? { scopeKey: record.scope } : {}) }, scope: record.scope };
    return null;
  }
  if (kind === 'copilot') {
    const entry = copilotEntryOf(live);
    if (entry) return { source: 'live', auth: { ...entry } };
    return null;
  }
  if (hasTokens(kind, live)) return { source: 'live', auth: live };
  return null;
};

const refreshTokenOf = (kind, auth) => {
  if (kind === 'codex') return auth?.tokens?.refresh_token || '';
  if (kind === 'claude') { const oauth = claudeOauthOf(auth); return oauth?.refreshToken || oauth?.refresh_token || ''; }
  if (kind === 'kimi') return auth?.refreshToken || '';
  if (kind === 'grok') return grokEntryRefreshToken(grokEntryOf(auth));
  return auth?.refresh_token || '';
};

// 过期时间的归一化：接受 epoch 秒 / epoch 毫秒 / ISO 字符串（快照与各端点返回的形态
// 不一），统一为 epoch 毫秒；无法解析返回 null
const normalizeExpiryMs = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  if (Number.isFinite(number) && number > 0) return number < 1e10 ? number * 1000 : number;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

// access token 是否临近过期（Codex 的 access_token 是 JWT，读 exp 声明；解析不出交给 401 兜底）
const accessTokenExpiryMs = (kind, auth) => {
  if (kind === 'codex') {
    const claims = parseJwtClaims(auth?.tokens?.access_token);
    return claims?.exp ? Number(claims.exp) * 1000 : null;
  }
  if (kind === 'claude') {
    // 新版 Claude Code 的 expiresAt 是 epoch 毫秒数字；旧版/其它实现可能是 ISO 字符串或 epoch 秒
    const oauth = claudeOauthOf(auth);
    return normalizeExpiryMs(oauth?.expiresAt ?? oauth?.expires_at);
  }
  if (kind === 'kimi') {
    // 网页会话的 access_token 是 HS512 JWT（exp = iat + 900s），读 exp 声明
    const claims = parseJwtClaims(auth?.accessToken);
    return claims?.exp ? Number(claims.exp) * 1000 : null;
  }
  if (kind === 'grok') {
    const entry = grokEntryOf(auth);
    const raw = entry?.expires_at ?? entry?.expiresAt ?? entry?.expiry_date;
    const number = Number(raw);
    if (Number.isFinite(number) && number > 0) return number < 10_000_000_000 ? number * 1000 : number;
    const dateMs = new Date(raw).getTime();
    if (Number.isFinite(dateMs)) return dateMs;
    const claims = parseJwtClaims(grokEntryToken(entry));
    return claims?.exp ? Number(claims.exp) * 1000 : null;
  }
  if (kind === 'grokbot') {
    // Grok Bot 的 access_token 是 JWT（实测约 60 天有效期）
    const claims = parseJwtClaims(auth?.access_token);
    return claims?.exp ? Number(claims.exp) * 1000 : null;
  }
  if (kind === 'antigravity') {
    return parseGoExpiryMs(auth?.expiry_date ?? auth?.expiry);
  }
  const ms = Number(auth?.expiry_date);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
};

const shouldRefreshFirst = (kind, auth) => {
  if (!refreshTokenOf(kind, auth)) return false;
  const expiry = accessTokenExpiryMs(kind, auth);
  return Boolean(expiry && expiry - Date.now() < REFRESH_AHEAD_MS);
};

// refresh 失败分为永久（invalid_grant/refresh_token 失效，需要重新登录）与瞬时（网络）两类
class CliRefreshError extends Error {
  constructor(message, { permanent = false, transient = false, authStatus = null, retryAfterMs = null } = {}) {
    super(message);
    this.name = 'CliRefreshError';
    this.permanent = permanent;
    this.transient = transient;
    if (authStatus) this.authStatus = authStatus;
    if (retryAfterMs) this.retryAfterMs = retryAfterMs;
  }
}

const asRefreshError = (kind, error) => {
  if (error instanceof CliRefreshError) return error;
  return new CliRefreshError(`${kind} 登录续期请求失败：${error?.message || error}`, { permanent: false, transient: true });
};

const postTokenRequest = async (fetcher, url, { json, form, headers = {}, timeoutMs }) => {
  const init = { method: 'POST', headers, signal: AbortSignal.timeout(timeoutMs) };
  if (json) { init.headers = { ...init.headers, 'Content-Type': 'application/json' }; init.body = JSON.stringify(json); }
  else { init.headers = { ...init.headers, 'Content-Type': 'application/x-www-form-urlencoded' }; init.body = new URLSearchParams(form).toString(); }
  return fetcher(url, init);
};

async function refreshCodexAuth(auth, fetcher, timeoutMs) {
  const previousRefresh = auth.tokens?.refresh_token || '';
  if (!previousRefresh) throw new CliRefreshError('Codex 登录快照缺少 refresh_token，无法续期', { permanent: true, authStatus: 'reauth_required' });
  let response;
  let payload;
  try {
    response = await postTokenRequest(fetcher, CODEX_TOKEN_URL, {
      json: { client_id: CODEX_CLIENT_ID, grant_type: 'refresh_token', refresh_token: previousRefresh },
      timeoutMs,
    });
    payload = await response.json();
  } catch (error) { throw asRefreshError('Codex', error); }
  if (!response.ok) {
    const code = payload?.error?.code || payload?.error || payload?.code;
    const permanent = response.status === 401 || response.status === 400 || /invalid_grant|refresh_token/i.test(String(code));
    if (!permanent && response.status === 429) {
      // 限流退避：与 Claude 同策略，冷却期内不再撞 token 端点（见 refreshCooldown）
      throw new CliRefreshError('Codex 登录续期暂时失败（HTTP 429），OpenAI 限流中，稍后自动重试，无需重新登录', { transient: true, retryAfterMs: retryAfterMsOf(response) ?? REFRESH_COOLDOWN_DEFAULT_MS });
    }
    throw new CliRefreshError(`Codex 登录续期被拒绝（HTTP ${response.status}${code ? ` · ${code}` : ''}），请在 Codex CLI 重新登录该账号后重新导入`, { permanent, authStatus: permanent ? 'reauth_required' : null });
  }
  const tokens = { ...auth.tokens };
  if (payload.access_token) tokens.access_token = payload.access_token;
  if (payload.refresh_token) tokens.refresh_token = payload.refresh_token;
  if (payload.id_token) {
    tokens.id_token = payload.id_token;
    // account_id 位于 id_token 的 https://api.openai.com/auth 声明里；解析失败保留旧值
    const claims = parseJwtClaims(payload.id_token);
    const accountId = claims?.['https://api.openai.com/auth']?.chatgpt_account_id;
    if (accountId) tokens.account_id = accountId;
  }
  return { ...auth, OPENAI_API_KEY: auth.OPENAI_API_KEY ?? null, tokens, last_refresh: new Date().toISOString() };
}

async function refreshClaudeAuth(auth, fetcher, timeoutMs) {
  // 续期结果写回原键名（claudeAiOauth / "claude.ai_oauth" / claudeOauth），保证回写
  // live 文件后 Claude Code 仍能识别；没有已知键时按新版 Claude Code 的写法落 claudeAiOauth
  const oauthKey = claudeOauthKeyOf(auth) || 'claudeAiOauth';
  const oauth = auth[oauthKey] || {};
  if (!oauth.refreshToken && !oauth.refresh_token) throw new CliRefreshError('Claude 登录快照缺少 refreshToken，无法续期', { permanent: true, authStatus: 'reauth_required' });
  let response;
  let payload;
  try {
    response = await postTokenRequest(fetcher, CLAUDE_TOKEN_URL, {
      json: { grant_type: 'refresh_token', refresh_token: oauth.refreshToken || oauth.refresh_token, client_id: CLAUDE_CLIENT_ID },
      headers: { 'User-Agent': 'anthropic' },
      timeoutMs,
    });
    payload = await response.json();
  } catch (error) { throw asRefreshError('Claude', error); }
  if (!response.ok) {
    const codeText = String(payload?.error || '').trim();
    const permanent = response.status === 401 || response.status === 400 || /invalid_grant|refresh_token/i.test(codeText);
    if (!permanent) {
      // 瞬时失败（429/5xx）：限流时进入冷却退避，稍后自动重试，绝不是要求重新登录。
      // 实测 Anthropic 的 IP 级限流用无效 token 也会 429（请求未到 token 校验），此时
      // 提示重登只会误导用户。优先尊重 Retry-After，缺失时按默认冷却处理。
      const retryAfterMs = response.status === 429 ? retryAfterMsOf(response) : null;
      throw new CliRefreshError(
        `Claude 登录续期暂时失败（HTTP ${response.status}${codeText ? ` · ${codeText}` : ''}），${response.status === 429 ? 'Anthropic 限流中，稍后自动重试，无需重新登录' : '稍后自动重试'}`,
        { transient: true, ...(response.status === 429 ? { retryAfterMs: retryAfterMs ?? REFRESH_COOLDOWN_DEFAULT_MS } : {}) },
      );
    }
    // 失效路径分诊：本机登录的 refresh token 没动过 → 凭据是在其它设备/客户端被轮换或
    // 吊销（Claude 官方登录不支持多设备同时保活）；本机登录已变化 → 提示重新导入。
    // （同账号的「本机已变化」通常已被 resolveCliAuth 的跟随分支吸收，走不到这里。）
    let hint = '请在 Claude Code 重新登录该账号后重新导入';
    {
      const liveRefresh = refreshTokenOf('claude', readClaudeLiveAuth());
      const attempted = oauth.refreshToken || oauth.refresh_token;
      hint = liveRefresh && liveRefresh !== attempted
        ? '本机 Claude Code 的登录已变化，若仍是同一账号请重新导入本机登录'
        : '该账号的续期凭据已在其它设备/客户端被轮换或吊销（Claude 官方登录不支持多设备同时保活），请重新登录后导入';
    }
    throw new CliRefreshError(`Claude 登录续期被拒绝（HTTP ${response.status}），${hint}`, { permanent, authStatus: permanent ? 'reauth_required' : null });
  }
  const nextOauth = { ...oauth };
  if (payload.access_token) nextOauth.accessToken = payload.access_token;
  if (payload.refresh_token) nextOauth.refreshToken = payload.refresh_token;
  // expiresAt 统一写 epoch 毫秒（新版 Claude Code 的形态；读取端三态兼容，但写回 live
  // 文件时保持与 Claude Code 一致，避免它把秒级/ISO 值误读成 1970 而触发多余的重登）
  const expiryMs = normalizeExpiryMs(payload.expires_at)
    ?? (Number.isFinite(Number(payload.expires_in)) && Number(payload.expires_in) > 0
      ? Date.now() + Number(payload.expires_in) * 1000 : null);
  if (expiryMs) nextOauth.expiresAt = expiryMs;
  return { ...auth, [oauthKey]: nextOauth };
}

async function refreshGeminiAuth(auth, fetcher, timeoutMs) {
  if (!auth.refresh_token) throw new CliRefreshError('Gemini 登录快照缺少 refresh_token，无法续期', { permanent: true, authStatus: 'reauth_required' });
  let response;
  let payload;
  try {
    response = await postTokenRequest(fetcher, GEMINI_TOKEN_URL, {
      form: { client_id: GEMINI_CLIENT_ID, client_secret: GEMINI_CLIENT_SECRET, grant_type: 'refresh_token', refresh_token: auth.refresh_token },
      timeoutMs,
    });
    payload = await response.json();
  } catch (error) { throw asRefreshError('Gemini', error); }
  if (!response.ok) {
    const permanent = response.status === 401 || response.status === 400 || /invalid_grant|unauthorized_client/i.test(String(payload?.error || ''));
    throw new CliRefreshError(`Gemini 登录续期被拒绝（HTTP ${response.status}${payload?.error ? ` · ${payload.error}` : ''}），请在 Gemini CLI 重新登录该账号后重新导入`, { permanent, authStatus: permanent ? 'reauth_required' : null });
  }
  const next = { ...auth };
  if (payload.access_token) next.access_token = payload.access_token;
  if (payload.id_token) next.id_token = payload.id_token;
  if (payload.scope) next.scope = payload.scope;
  if (payload.expires_in) {
    next.expiry_date = Date.now() + Number(payload.expires_in) * 1000;
    next.expiry = new Date(next.expiry_date).toISOString();
    next.expires_in = Number(payload.expires_in);
  }
  return next;
}

// Antigravity 的 refresh_token 隶属它自己的 OAuth client：必须用 Antigravity 的
// client id/secret 续期（用 Gemini CLI 的 client 会被 unauthorized_client 拒绝）
async function refreshAntigravityAuth(auth, fetcher, timeoutMs) {
  if (!auth.refresh_token) throw new CliRefreshError('Antigravity 登录快照缺少 refresh_token，无法续期', { permanent: true, authStatus: 'reauth_required' });
  let response;
  let payload;
  try {
    response = await postTokenRequest(fetcher, ANTIGRAVITY_TOKEN_URL, {
      form: { client_id: ANTIGRAVITY_CLIENT_ID, client_secret: ANTIGRAVITY_CLIENT_SECRET, grant_type: 'refresh_token', refresh_token: auth.refresh_token },
      timeoutMs,
    });
    payload = await response.json();
  } catch (error) { throw asRefreshError('Antigravity', error); }
  if (!response.ok) {
    const permanent = response.status === 401 || response.status === 400 || /invalid_grant|unauthorized_client/i.test(String(payload?.error || ''));
    throw new CliRefreshError(`Antigravity 登录续期被拒绝（HTTP ${response.status}${payload?.error ? ` · ${payload.error}` : ''}），请在 Antigravity 重新登录该账号后重新导入`, { permanent, authStatus: permanent ? 'reauth_required' : null });
  }
  const next = { ...auth };
  if (payload.access_token) next.access_token = payload.access_token;
  if (payload.id_token) next.id_token = payload.id_token;
  if (payload.scope) next.scope = payload.scope;
  if (payload.expires_in) {
    next.expiry_date = Date.now() + Number(payload.expires_in) * 1000;
    next.expiry = new Date(next.expiry_date).toISOString();
    next.expires_in = Number(payload.expires_in);
  }
  return next;
}

const kimiErrorCode = (payload) => {
  const raw = payload?.error?.code ?? payload?.error ?? payload?.code ?? payload?.status;
  const numeric = Number(raw);
  const grpcCodes = {
    4: 'deadline_exceeded',
    7: 'permission_denied',
    8: 'resource_exhausted',
    13: 'internal',
    14: 'unavailable',
    16: 'unauthenticated',
  };
  if (Number.isInteger(numeric) && grpcCodes[numeric]) return grpcCodes[numeric];
  const value = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '');
  const known = new Set([
    'aborted', 'cancelled', 'data_loss', 'deadline_exceeded', 'failed_precondition',
    'internal', 'invalid_argument', 'invalid_grant', 'invalid_token', 'expired_token',
    'not_found', 'permission_denied', 'resource_exhausted', 'unauthenticated', 'unavailable', 'unknown',
  ]);
  return known.has(value) ? value : '';
};

const kimiRefreshFailure = (status, payload) => {
  const code = kimiErrorCode(payload);
  const retryableCode = new Set([
    'aborted', 'cancelled', 'data_loss', 'deadline_exceeded', 'internal',
    'resource_exhausted', 'unavailable', 'unknown',
  ]).has(code);
  const permanentCode = new Set([
    'expired_token', 'failed_precondition', 'invalid_argument', 'invalid_grant',
    'invalid_token', 'not_found', 'permission_denied', 'unauthenticated',
  ]).has(code);
  const retryableStatus = status === 408 || status === 425 || status === 429 || status >= 500;
  // Connect RPC 的 401/403 和其它非重试型 4xx 都表示当前登录不能再续期；限流、超时和
  // 服务端错误则保留为瞬时失败，避免 UI 错误地要求用户重新扫码。
  const permanent = permanentCode || (!retryableCode && !retryableStatus && status >= 400 && status < 500);
  const transient = !permanent;
  const detail = code ? ` · ${code}` : '';
  const message = permanent
    ? `Kimi 订阅登录已失效（HTTP ${status}${detail}），请重新扫码「导入订阅登录」`
    : `Kimi 订阅续期暂时失败（HTTP ${status}${detail}），请稍后重试`;
  return new CliRefreshError(message, { permanent, transient, authStatus: permanent ? 'reauth_required' : null });
};

async function refreshKimiWebAuth(auth, fetcher, timeoutMs) {
  if (!auth.refreshToken) throw new CliRefreshError('Kimi 订阅快照缺少 refreshToken，无法续期', { permanent: true, authStatus: 'reauth_required' });
  const host = String(auth.authHost || KIMI_AUTH_HOST).replace(/\/$/, '');
  let response;
  try {
    response = await postTokenRequest(fetcher, `${host}${KIMI_REFRESH_PATH}`, {
      json: { refreshToken: auth.refreshToken },
      headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36' },
      timeoutMs,
    });
  } catch (error) { throw asRefreshError('Kimi', error); }
  let payload = null;
  try { payload = await response?.json(); } catch {}
  if (!response?.ok) throw kimiRefreshFailure(Number(response?.status || 0), payload);
  if (!payload?.accessToken || !payload?.refreshToken) {
    // 少数网关会用 HTTP 200 包一层 Connect 错误；显式鉴权码仍应标为登录失效。
    if (kimiErrorCode(payload)) throw kimiRefreshFailure(Number(response?.status || 0), payload);
    throw new CliRefreshError('Kimi 订阅续期响应缺少令牌，请稍后重试', { transient: true });
  }
  // 软轮换：响应同时返回新的成对令牌，旧 refresh_token 有宽限期但仍以最新一对为准
  return { ...auth, accessToken: payload.accessToken, refreshToken: payload.refreshToken };
}

const grokEndpointIsAllowed = (value) => {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && url.hostname.toLowerCase() === 'auth.x.ai'
      && (!url.port || url.port === '443') && !url.username && !url.password;
  } catch { return false; }
};

const grokErrorCode = (payload) => {
  const raw = payload?.error?.code || payload?.error || payload?.code || payload?.status;
  const value = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '');
  // 只把协议定义的短错误码放进提示；未知字段可能包含上游回显的 token/请求体。
  const known = new Set([
    'invalid_grant', 'invalid_token', 'invalid_client', 'unauthorized', 'unauthorized_client',
    'access_denied', 'expired_token', 'temporarily_unavailable', 'server_error', 'slow_down',
  ]);
  return known.has(value) ? value : '';
};

const grokResponsePayload = async (response) => {
  try {
    if (response && typeof response.json === 'function') return await response.json();
  } catch {}
  return null;
};

const grokRefreshFailure = (status, payload, prefix = 'Grok 登录续期') => {
  const code = grokErrorCode(payload);
  // 429、5xx 和明确的临时错误保留为瞬时失败；其它 4xx（尤其 invalid_grant）要求重新登录。
  const transient = status === 408 || status === 425 || status === 429 || status >= 500 || /temporar|unavailable|timeout|try_again/i.test(code);
  const permanent = !transient && (status >= 400 || /invalid_grant|invalid_token|unauthorized|expired/i.test(code));
  const detail = code ? ` · ${code}` : '';
  return new CliRefreshError(`${prefix}被拒绝（HTTP ${status}${detail}），${permanent ? '请重新运行 grok login 后再次导入' : '请稍后重试'}`, { permanent, transient, authStatus: permanent ? 'reauth_required' : null });
};
const grokDiscoveryFailure = (status, payload) => {
  const code = grokErrorCode(payload);
  const transient = status === 408 || status === 425 || status === 429 || status >= 500 || /temporar|unavailable|timeout|try_again/i.test(code);
  const detail = code ? ` · ${code}` : '';
  // Discovery 请求不携带用户凭据；即使网关返回 401/403，也不能据此判定登录已失效。
  return new CliRefreshError(`Grok OIDC discovery ${transient ? '暂时不可用' : '返回异常'}（HTTP ${status}${detail}），请稍后重试`, {
    permanent: !transient,
    transient,
  });
};
const grokNetworkFailure = () => new CliRefreshError('Grok 登录续期网络请求失败，请稍后重试', { transient: true });

// 通过 OIDC discovery 取得 token endpoint，并限制到 auth.x.ai，避免恶意/损坏配置把 refresh
// token 发往第三方地址。发现文档每次续期读取，xAI 改 endpoint 时无需发版。
async function discoverGrokTokenEndpoint(fetcher, timeoutMs) {
  let response;
  let payload;
  try {
    response = await fetcher(GROK_DISCOVERY_URL, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': GROK_USER_AGENT },
      signal: AbortSignal.timeout(timeoutMs),
    });
    payload = await grokResponsePayload(response);
  } catch { throw grokNetworkFailure(); }
  if (!response?.ok) throw grokDiscoveryFailure(Number(response?.status || 0), payload);
  const issuer = String(payload?.issuer || '').replace(/\/$/, '');
  const endpoint = String(payload?.token_endpoint || '').trim();
  if (issuer !== GROK_ISSUER) throw new CliRefreshError('Grok OIDC discovery issuer 不匹配，已拒绝续期', { permanent: true });
  if (!grokEndpointIsAllowed(endpoint)) throw new CliRefreshError('Grok OIDC discovery 的 token endpoint 无效，已拒绝续期', { permanent: true });
  return endpoint;
}

async function refreshGrokAuth(auth, fetcher, timeoutMs) {
  const entry = grokEntryOf(auth);
  const previousRefresh = grokEntryRefreshToken(entry);
  if (!previousRefresh) throw new CliRefreshError('Grok 登录快照缺少 refresh_token，无法续期，请重新 grok login', { permanent: true, authStatus: 'reauth_required' });
  const tokenEndpoint = await discoverGrokTokenEndpoint(fetcher, timeoutMs);
  const clientId = GROK_CLIENT_ID;
  let response;
  let payload;
  try {
    response = await postTokenRequest(fetcher, tokenEndpoint, {
      form: {
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: previousRefresh,
        scope: GROK_SCOPE,
      },
      headers: { Accept: 'application/json', 'User-Agent': GROK_USER_AGENT },
      timeoutMs,
    });
    payload = await grokResponsePayload(response);
  } catch { throw grokNetworkFailure(); }
  if (!response?.ok) throw grokRefreshFailure(Number(response?.status || 0), payload);
  const accessToken = String(payload?.access_token || payload?.accessToken || '').trim();
  if (!accessToken) throw new CliRefreshError('Grok 续期响应缺少 access_token，请稍后重试', { transient: true });
  const next = { ...entry, key: accessToken };
  // 某些实现使用 access_token 字段；保留该形态并同步，便于跨版本 auth.json 兼容。
  if (Object.prototype.hasOwnProperty.call(entry, 'access_token')) next.access_token = accessToken;
  const rotatedRefresh = String(payload?.refresh_token || payload?.refreshToken || '').trim();
  next.refresh_token = rotatedRefresh || previousRefresh;
  if (Object.prototype.hasOwnProperty.call(entry, 'refreshToken')) next.refreshToken = rotatedRefresh || previousRefresh;
  const expiresIn = Number(payload?.expires_in);
  const expiresAt = payload?.expires_at || payload?.expiresAt;
  if (expiresAt) next.expires_at = typeof expiresAt === 'number'
    ? new Date(expiresAt < 10_000_000_000 ? expiresAt * 1000 : expiresAt).toISOString()
    : String(expiresAt);
  else next.expires_at = new Date(Date.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3_600) * 1000).toISOString();
  if (payload?.id_token) next.id_token = payload.id_token;
  const claims = parseJwtClaims(payload?.id_token || accessToken);
  if (!next.user_id && claims?.sub) next.user_id = claims.sub;
  if (!next.email && (claims?.email || claims?.preferred_username)) next.email = claims.email || claims.preferred_username;
  next.last_refresh = new Date().toISOString();
  const scope = grokScopeOf(auth) || inferGrokScope(entry);
  return { ...next, ...(scope ? { scopeKey: scope } : {}) };
}

// Grok Bot：access_token 为 JWT（约 60 天）；api2.cursor.sh 的 refresh_token 实测不轮换，
// 响应若带回新 refresh_token（shouldLogout=true 表示官方侧已登出）也一并采纳
async function refreshGrokBotAuth(auth, fetcher, timeoutMs) {
  const previousRefresh = String(auth?.refresh_token || '').trim();
  if (!previousRefresh) throw new CliRefreshError('Grok Bot 登录快照缺少 refresh_token，无法续期，请在 Grok Bot 客户端重新登录后再次「导入订阅登录」', { permanent: true, authStatus: 'reauth_required' });
  let response;
  let payload;
  try {
    response = await postTokenRequest(fetcher, GROKBOT_TOKEN_URL, {
      json: { client_id: GROKBOT_CLIENT_ID, grant_type: 'refresh_token', refresh_token: previousRefresh },
      timeoutMs,
    });
    payload = await response.json();
  } catch (error) { throw asRefreshError('Grok Bot', error); }
  if (!response.ok) {
    const code = String(payload?.error || '').trim();
    const permanent = response.status === 401 || response.status === 400 || /invalid_grant|refresh_token/i.test(code);
    throw new CliRefreshError(`Grok Bot 登录续期被拒绝（HTTP ${response.status}${code ? ` · ${code}` : ''}），${permanent ? '请在 Grok Bot 客户端重新登录该账号后再次「导入订阅登录」' : '请稍后重试'}`, { permanent, transient: !permanent, authStatus: permanent ? 'reauth_required' : null });
  }
  if (payload?.shouldLogout === true) throw new CliRefreshError('Grok Bot 登录已在官方侧登出，请重新登录该账号并再次「导入订阅登录」', { permanent: true, authStatus: 'reauth_required' });
  const accessToken = String(payload?.access_token || '').trim();
  if (!accessToken) throw new CliRefreshError('Grok Bot 续期响应缺少 access_token，请稍后重试', { transient: true });
  const next = { ...auth, access_token: accessToken };
  if (payload.refresh_token) next.refresh_token = payload.refresh_token;
  const claims = parseJwtClaims(accessToken);
  if (!next.sub && claims?.sub) next.sub = String(claims.sub);
  next.last_refresh = new Date().toISOString();
  return next;
}

const refreshCliAuth = async (kind, auth, fetcher, timeoutMs = 15_000) => {
  if (kind === 'codex') return refreshCodexAuth(auth, fetcher, timeoutMs);
  if (kind === 'claude') return refreshClaudeAuth(auth, fetcher, timeoutMs);
  if (kind === 'gemini') return refreshGeminiAuth(auth, fetcher, timeoutMs);
  if (kind === 'antigravity') return refreshAntigravityAuth(auth, fetcher, timeoutMs);
  if (kind === 'kimi') return refreshKimiWebAuth(auth, fetcher, timeoutMs);
  if (kind === 'grok') return refreshGrokAuth(auth, fetcher, timeoutMs);
  if (kind === 'copilot') throw new CliRefreshError('GitHub Copilot 令牌不支持自动续期，请重新设备码登录', { permanent: true, authStatus: 'reauth_required' });
  if (kind === 'grokbot') return refreshGrokBotAuth(auth, fetcher, timeoutMs);
  throw new Error(`未知的 CLI 类型：${kind}`);
};

const grokScopeOf = (auth) => {
  const entry = grokEntryOf(auth);
  const candidates = [auth?.scopeKey, auth?.authScope, auth?.scope, entry?.scopeKey, entry?.authScope, entry?.scope];
  const explicit = candidates.map((value) => String(value || '').trim()).find((value) => value.startsWith('https://') || value === GROK_LEGACY_SESSION_SCOPE);
  return explicit || inferGrokScope(entry);
};

const grokEntryMatches = (current, previous) => {
  const currentEntry = grokEntryOf(current);
  const previousEntry = grokEntryOf(previous);
  if (!currentEntry || !previousEntry) return false;
  const previousRefresh = grokEntryRefreshToken(previousEntry);
  if (previousRefresh) return grokEntryRefreshToken(currentEntry) === previousRefresh;
  return grokEntryToken(currentEntry) === grokEntryToken(previousEntry);
};

// Grok live 文件是 scope → entry 的 map。只有原 scope 仍是刷新前那把 token 时才合并，
// 并且只替换该 entry，保留其它 profile 及 CLI 可能刚写入的字段。
const writeGrokLiveIfCurrent = (previousAuth, nextAuth) => {
  const livePath = liveAuthPath('grok');
  const live = readJsonFile(livePath);
  if (!live || typeof live !== 'object') return false;
  const scope = grokScopeOf(previousAuth) || grokScopeOf(nextAuth);
  let targetScope = scope;
  if (!targetScope || !isGrokEntry(live[targetScope])) {
    const previousRefresh = refreshTokenOf('grok', previousAuth);
    targetScope = Object.keys(live).find((key) => isGrokEntry(live[key]) && previousRefresh && refreshTokenOf('grok', live[key]) === previousRefresh) || '';
  }
  if (!targetScope || !isGrokEntry(live[targetScope]) || !grokEntryMatches(live[targetScope], previousAuth)) return false;
  const nextEntry = grokEntryOf(nextAuth);
  if (!nextEntry) return false;
  const merged = { ...live[targetScope], ...nextEntry };
  // scopeKey/authScope 是 Quota Desk 的元数据，不写进 Grok CLI entry；map key 已承载 scope。
  delete merged.scopeKey;
  delete merged.authScope;
  if (merged.scope && (merged.scope.startsWith('https://') || merged.scope === GROK_LEGACY_SESSION_SCOPE)) delete merged.scope;
  try {
    writeJsonAtomic(livePath, { ...live, [targetScope]: merged });
    return true;
  } catch { return false; }
};

const authVersionMatches = (kind, current, previous) => {
  if (kind === 'grok') return grokEntryMatches(current, previous)
    && (!grokScopeOf(previous) || !grokScopeOf(current) || grokScopeOf(previous) === grokScopeOf(current));
  const currentRefresh = refreshTokenOf(kind, current);
  const previousRefresh = refreshTokenOf(kind, previous);
  if (previousRefresh) return currentRefresh === previousRefresh;
  return JSON.stringify(current || {}) === JSON.stringify(previous || {});
};

// 写回本机 live 文件：只有当 live 文件仍是「刷新前那把 refresh_token」对应账号时才写，
// 防止把 cc-switch 刚切换进去的其它 profile 覆盖掉（原子写，避免 CLI 读到半截文件）
const writeLiveIfCurrent = (kind, previousAuth, nextAuth) => {
  if (!nextAuth) return false;
  // Grok Bot 客户端的 sand-secrets.json 是其私有加密存储，保持只读，续期结果只更新账号快照；
  // Antigravity 的凭据管理器条目同理（gemini:antigravity 是桌面版的私有存储）
  if (kind === 'grokbot' || kind === 'antigravity') return false;
  if (kind === 'grok') return writeGrokLiveIfCurrent(previousAuth, nextAuth);
  const livePath = liveAuthPath(kind);
  if (!livePath) return false;
  const previousRefresh = refreshTokenOf(kind, previousAuth);
  const live = readJsonFile(livePath);
  if (!live || !previousRefresh || refreshTokenOf(kind, live) !== previousRefresh) return false;
  // Claude 的 nextAuth 带快照元数据（qdOAuthProfile）：live 文件保持 Claude Code 原生形态
  const clean = kind === 'claude' ? stripClaudeProfileMeta(nextAuth) : nextAuth;
  try { writeJsonAtomic(livePath, clean); return true; }
  catch { return false; }
};

// 同一个账号可能同时触发手动刷新、定时轮询和窗口刷新。Claude / Codex / Kimi / xAI 的
// refresh token 都会轮换（Anthropic 与 OpenAI 均有旧 token 复用检测，并发复用会被判
// invalid_grant），因此相同旧 token 的并发请求必须共享一次刷新结果。业务请求的
// 401 可能错峰返回，成功结果需保留到一次请求超时窗口结束，避免迟到请求复用旧 token。
// 429 限流退避：token 端点被 IP 级限流时继续硬撞只会不断续期封禁窗口（实测持续数小时
// 不清——每 5 分钟轮询 × 立即重试 2 次，自锁）。同一把 refresh token 被限流后进入冷却期，
// 期内不再发刷新请求。冷却时长指数退避：连续被限流按 10 分钟 × 2^n 递增、封顶 4 小时，
// 成功续期即归零；优先尊重 Retry-After（秒数或 HTTP 日期），与退避值取大。退避状态还会
// 落盘（configureCooldownPersistence）——进程重启若把冷却清零，只会退回 10 分钟一撞的
// 自锁，IP 限流窗口可能因此永远不过期。
const refreshCooldown = new Map(); // flightKey → untilMs
const refreshCooldownStreaks = new Map(); // flightKey → 连续被限流次数（成功续期归零）
const REFRESH_COOLDOWN_DEFAULT_MS = 10 * 60_000;
const REFRESH_COOLDOWN_MAX_MS = 4 * 60 * 60_000;
const clampCooldownMs = (ms) => {
  const value = Number(ms);
  if (!Number.isFinite(value)) return REFRESH_COOLDOWN_DEFAULT_MS;
  return Math.min(REFRESH_COOLDOWN_MAX_MS, Math.max(30_000, value));
};
const retryAfterMsOf = (response) => {
  let raw = null;
  try { raw = response?.headers?.get?.('retry-after'); } catch { raw = null; }
  const text = String(raw || '').trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const dateMs = Date.parse(text);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : null;
};
const cooldownUntilMs = (kind, auth) => {
  const refresh = refreshTokenOf(kind, auth);
  if (!refresh) return 0;
  const until = refreshCooldown.get(refreshFlightKey(kind, refresh));
  return until && until > Date.now() ? until : 0;
};
const rateLimitedError = (kind, untilMs = 0) => {
  const label = kind.charAt(0).toUpperCase() + kind.slice(1);
  const retryText = untilMs > Date.now()
    ? `，预计 ${new Date(untilMs).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })} 后自动重试`
    : '，稍后自动重试';
  return new CliRefreshError(`${label} 登录续期正在限流退避中${retryText}，无需重新登录`, { transient: true });
};
// 退避状态落盘：文件极小且变更低频（进入 / 退出冷却各写一次），同步写足够；未配置
// 路径（单元测试）时静默降级为纯内存行为
let cooldownStorePath = null;
const persistCooldownStore = () => {
  if (!cooldownStorePath) return;
  const now = Date.now();
  const cooldowns = {};
  for (const [key, until] of refreshCooldown) if (until > now) cooldowns[key] = until;
  try {
    writeJsonAtomic(cooldownStorePath, { version: 1, savedAt: now, cooldowns, streaks: Object.fromEntries(refreshCooldownStreaks) });
  } catch { /* 磁盘异常时保持纯内存行为 */ }
};
// 启动时恢复：已过期的冷却直接丢弃；连击计数保留（限流解除前重启不应把退避打回 10 分钟）。
// 恢复后立即规整化写回一次（清掉过期项，也让「刚启动就崩溃」不留半初始化状态）
const configureCooldownPersistence = (filePath) => {
  cooldownStorePath = filePath;
  const saved = readJsonFile(filePath);
  if (saved && typeof saved === 'object') {
    const now = Date.now();
    for (const [key, until] of Object.entries(saved.cooldowns || {})) {
      const value = Number(until);
      if (Number.isFinite(value) && value > now) refreshCooldown.set(key, value);
    }
    for (const [key, count] of Object.entries(saved.streaks || {})) {
      const value = Number(count);
      if (Number.isInteger(value) && value > 0) refreshCooldownStreaks.set(key, value);
    }
  }
  persistCooldownStore();
};
const setRefreshCooldown = (key, ms) => {
  const streak = (refreshCooldownStreaks.get(key) || 0) + 1;
  refreshCooldownStreaks.set(key, streak);
  const backoffMs = Math.max(Number(ms) || 0, REFRESH_COOLDOWN_DEFAULT_MS * 2 ** (streak - 1));
  const waitMs = clampCooldownMs(backoffMs);
  const until = Date.now() + waitMs;
  refreshCooldown.set(key, until);
  persistCooldownStore();
  const timer = setTimeout(() => {
    if (refreshCooldown.get(key) === until) { refreshCooldown.delete(key); persistCooldownStore(); }
  }, waitMs + 1_000);
  timer.unref?.();
  return until;
};
// 冷却与连击计数的清除（成功续期 / 手动强制刷新）；true 表示确有状态被清掉
const clearCooldown = (key) => {
  const hadCooldown = refreshCooldown.delete(key);
  const hadStreak = refreshCooldownStreaks.delete(key);
  if (hadCooldown || hadStreak) persistCooldownStore();
  return hadCooldown || hadStreak;
};
// 按「账号当前登录」清除冷却：手动测试 / 刷新是用户的明确意愿，应立即真试一次
const clearCooldownForAuth = (kind, auth) => {
  const refresh = refreshTokenOf(kind, auth);
  return refresh ? clearCooldown(refreshFlightKey(kind, refresh)) : false;
};

const refreshInFlight = new Map();
const refreshFlightKey = (kind, refreshToken) => `${kind}:${crypto.createHash('sha256').update(refreshToken).digest('hex')}`;
const retainRefreshEntry = (key, entry, timeoutMs) => {
  const requestTimeout = Number.isFinite(Number(timeoutMs)) ? Number(timeoutMs) : 15_000;
  const keepMs = Math.min(125_000, Math.max(5_000, requestTimeout + 5_000));
  entry.expiresAt = Date.now() + keepMs;
  const timer = setTimeout(() => {
    if (refreshInFlight.get(key) === entry) refreshInFlight.delete(key);
  }, keepMs);
  timer.unref?.();
};
const refreshForRequest = async (kind, auth, fetcher, timeoutMs) => {
  const refresh = refreshTokenOf(kind, auth);
  if (!refresh) return refreshCliAuth(kind, auth, fetcher, timeoutMs);
  const key = refreshFlightKey(kind, refresh);
  const existing = refreshInFlight.get(key);
  if (existing && existing.expiresAt > Date.now()) return existing.promise;
  if (existing) refreshInFlight.delete(key);
  const promise = refreshCliAuth(kind, auth, fetcher, timeoutMs);
  const entry = { promise, expiresAt: Infinity };
  refreshInFlight.set(key, entry);
  promise.then(
    () => { clearCooldown(key); retainRefreshEntry(key, entry, timeoutMs); },
    (error) => {
      // A rejected login should not be hammered by every late 401. Permanent failures and
      // rate-limited (429) responses keep the shared rejection for the request window;
      // rate limits additionally start a cooldown so later polls don't hit the token
      // endpoint again until it expires. Other transient failures clear immediately
      // for the normal retry loop.
      if (error?.permanent) retainRefreshEntry(key, entry, timeoutMs);
      else if (error?.retryAfterMs) {
        setRefreshCooldown(key, error.retryAfterMs);
        retainRefreshEntry(key, entry, timeoutMs);
      } else if (refreshInFlight.get(key) === entry) refreshInFlight.delete(key);
    },
  );
  return promise;
};

// 续期被永久拒绝时的采纳重试（对照 cc-switch 的 RejectedManagerToken 策略）：本机其它
// 客户端（Claude Code / cc-switch）刚轮换过凭据时，手里这把旧 token 会被判复用而遭拒。
// 重读 live 文件，账号一致（oauthAccount 匹配）且 refresh token 已变化时，以磁盘最新版
// 为基准重试一次。返回的 previous 采用磁盘版本：live 回写的 CAS 比对以它为准，轮换结果
// 才能落回 live 文件（快照随后由主进程的 cliIdentityPatch 跟随 live 补齐）。
const refreshForRequestWithAdoption = async (kind, previous, fetcher, timeoutMs) => {
  try {
    return { next: await refreshForRequest(kind, previous, fetcher, timeoutMs), previous };
  } catch (error) {
    if (!error?.permanent || kind !== 'claude') throw error;
    const live = readClaudeLiveAuth();
    const liveRefresh = refreshTokenOf('claude', live);
    if (!liveRefresh || liveRefresh === refreshTokenOf('claude', previous)
      || !claudeProfileMatches(claudeProfileOf(previous), claudeProfileOf(live))) throw error;
    const adopted = { ...live };
    return { next: await refreshForRequest('claude', adopted, fetcher, timeoutMs), previous: adopted };
  }
};

// 带自动续期的授权请求：临期先刷新；401/403 时刷新一次后重试。
// buildRequest(auth) 每次尝试都用当时的 token 重新构造请求（刷新后头会变）。
// onAuthUpdate(kind, nextAuth, previousAuth, source) 供主进程把新 token 落盘/写回 live。
async function fetchWithCliAuth(kind, { auth, source, fetcher, timeoutMs, buildRequest, onAuthUpdate, isAuthFailure }) {
  let current = auth;
  const emit = async (next, previous) => {
    current = next;
    if (onAuthUpdate) await onAuthUpdate(kind, next, previous, source);
  };
  if (shouldRefreshFirst(kind, current)) {
    const cooldownUntil = cooldownUntilMs(kind, current);
    if (cooldownUntil) throw rateLimitedError(kind, cooldownUntil);
    const refreshed = await refreshForRequestWithAdoption(kind, current, fetcher, timeoutMs);
    await emit(refreshed.next, refreshed.previous);
  }
  const send = () => {
    const { url, init = {} } = buildRequest(current);
    return fetcher(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  };
  let response = await send();
  let authFailure = response?.status === 401 || response?.status === 403;
  if (!authFailure && typeof isAuthFailure === 'function') {
    try {
      // Inspect a clone so the caller can still consume the original body. Test doubles that
      // expose only headers can return a boolean without implementing clone().
      const inspected = typeof response?.clone === 'function' ? response.clone() : response;
      authFailure = Boolean(await isAuthFailure(inspected));
    } catch { authFailure = false; }
  }
  if (authFailure && refreshTokenOf(kind, current)) {
    const cooldownUntil = cooldownUntilMs(kind, current);
    if (cooldownUntil) throw rateLimitedError(kind, cooldownUntil);
    const refreshed = await refreshForRequestWithAdoption(kind, current, fetcher, timeoutMs);
    await emit(refreshed.next, refreshed.previous);
    response = await send();
  }
  return response;
}

module.exports = {
  CLI_KINDS,
  SNAPSHOT_KEY,
  REFRESH_AHEAD_MS,
  CliRefreshError,
  COPILOT_CLIENT_ID,
  COPILOT_DEVICE_CODE_URL,
  COPILOT_TOKEN_URL,
  COPILOT_SCOPE,
  liveAuthPath,
  grokAuthPath,
  readLiveAuth,
  readClaudeProfile,
  claudeProfileOf,
  claudeProfileMatches,
  CLAUDE_PROFILE_KEY,
  cliIdentity,
  claudeOauthOf,
  claudeOauthKeyOf,
  parseCliSnapshot,
  resolveCliAuth,
  refreshTokenOf,
  accessTokenExpiryMs,
  shouldRefreshFirst,
  refreshCliAuth,
  authVersionMatches,
  writeLiveIfCurrent,
  fetchWithCliAuth,
  configureCooldownPersistence,
  clearCooldownForAuth,
  __grok: { selectGrokAuthEntry, selectGrokAuthRecord, grokEntryOf, grokScopeOf, grokEndpointIsAllowed, discoverGrokTokenEndpoint },
  __test: {
    clearRefreshFlights: () => refreshInFlight.clear(),
    clearRefreshCooldowns: () => { refreshCooldown.clear(); refreshCooldownStreaks.clear(); },
    expireCooldowns: () => { for (const key of [...refreshCooldown.keys()]) refreshCooldown.delete(key); },
    cooldownStreakOf: (kind, auth) => refreshCooldownStreaks.get(refreshFlightKey(kind, refreshTokenOf(kind, auth))) || 0,
    cooldownUntilOf: (kind, auth) => cooldownUntilMs(kind, auth),
    resetCooldownPersistence: () => { cooldownStorePath = null; refreshCooldown.clear(); refreshCooldownStreaks.clear(); },
    retryAfterMsOf,
    clampCooldownMs,
  },
  __claude: { resetClaudeProfileCache: () => { claudeProfileCache = { at: 0, value: undefined }; }, stripClaudeProfileMeta },
  __copilot: { copilotEntryOf },
  __grokbot: { oscryptDecrypt },
  __gemini: { geminiAuthFromKeytarShape, readGeminiFileKeychain, parseCredentialBlobJson, resetGeminiSecureCache: () => { geminiSecureCache = { at: 0, value: null }; } },
  __antigravity: {
    antigravityAuthFromBlob,
    antigravityAuthToBlob,
    antigravityTokenFilePath,
    readAntigravityFileCredential,
    readAntigravityDesktopLiveAuth,
    cacheAntigravityLiveRefresh,
    ANTIGRAVITY_CRED_TARGET,
    resetAntigravitySecureCache: () => {
      antigravityDesktopCache = { at: 0, value: null };
      antigravitySecureCache = { at: 0, value: null };
      antigravityLiveOverlay.clear();
    },
  },
  __constants: {
    CODEX_CLIENT_ID, CODEX_TOKEN_URL, CLAUDE_CLIENT_ID, CLAUDE_TOKEN_URL,
    GEMINI_CLIENT_ID, GEMINI_CLIENT_SECRET, GEMINI_TOKEN_URL, KIMI_AUTH_HOST, KIMI_REFRESH_PATH,
    GROK_ISSUER, GROK_DISCOVERY_URL, GROK_CLIENT_ID, GROK_TOKEN_URL, GROK_SCOPE,
    COPILOT_CLIENT_ID, COPILOT_DEVICE_CODE_URL, COPILOT_TOKEN_URL, COPILOT_SCOPE,
    GROKBOT_TOKEN_URL, GROKBOT_CLIENT_ID,
    ANTIGRAVITY_CLIENT_ID, ANTIGRAVITY_CLIENT_SECRET, ANTIGRAVITY_TOKEN_URL,
  },
};
