// Antigravity 多账号独立额度查询与隔离登录（借鉴 stablyai/orca PR #61094 与
// magpie-community/plugins agy-cli 的实战机制）：
// - 借助 agy >= 1.5.16 原生支持的 AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1，为每个账号
//   准备临时隔离 HOME（写入该账号快照还原的 antigravity-oauth-token 并复制本机
//   installation_id），使 agy 在不碰系统凭据管理器、不串号的前提下直接返回付费档全量视图。
// - agy >= 1.5.22 使用 `agy usage --output-format json`；1.5.16–1.5.21 使用
//   `agy -p /usage --output-format json --print-timeout <N>s`（绝不传 --disable-slash-commands）。
// - 全局串行队列（runSerialized）防止多账号同时轮询并行拉起多个 ~400MB 的 agy 进程；
// - 前置凭据校验 + 失效熔断（signInHolds）防止 Windows 上 agy 调 ShellExecuteW 弹出浏览器；
// - 解析后 CAS 回写 agy 续期的新 token，并校验未误触发模型轮次（billed-turn latch）。
// - 独立登录（agy acp --login）同样跑在隔离 HOME，无需在桌面版切号即可收录第二个 Google 账号。
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { accessTokenExpiryMs, __antigravity: agyAuth } = require('./cli-auth.cjs');

const { antigravityAuthFromBlob, antigravityAuthToBlob } = agyAuth;

const MIN_ISOLATED_USAGE_VERSION = '1.5.16';
const USAGE_SUBCOMMAND_VERSION = '1.5.22';
const MIN_LOGIN_VERSION = '1.5.16';

const VERSION_TIMEOUT_MS = 8_000;
const MIN_USAGE_TIMEOUT_MS = 30_000;
const MAX_USAGE_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_INSTALLATION_ID_BYTES = 4096;
const MAX_TOKEN_FILE_BYTES = 64 * 1024;
const LOGIN_START_MS = 30_000;
const LOGIN_FINISH_MS = 60_000;
const LOGIN_WAIT_MS = 15 * 60 * 1000;

const USAGE_TMP_ROOT_NAME = 'quota-desk-agy-usage';
const CLI_DATA_SUBPATH = ['.gemini', 'antigravity-cli'];
const TOKEN_FILE_NAME = 'antigravity-oauth-token';
const INSTALLATION_ID_NAME = 'installation_id';

// 清洗可能干扰 agy 读取隔离凭据文件的环境变量（对齐 stablyai/orca SCRUBBED_ENV_KEYS）
const SCRUBBED_ENV_KEYS = new Set([
  'AGY_ADC_AUTH', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_CLOUD_QUOTA_PROJECT', 'GOOGLE_GENAI_USE_VERTEXAI',
  'GCLOUD_PROJECT', 'CLOUDSDK_CORE_PROJECT', 'AGY_ACP_CCPA_PROJECT', 'AGY_ACP_ENABLE_OAUTH', 'GEMINI_HOME',
  'AGY_ACP_FORCE_FILE_STORAGE', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE', 'AGY_CLI_DISABLE_AUTO_UPDATE',
  'BROWSER', 'PYTHONUNBUFFERED', 'ELECTRON_RUN_AS_NODE', 'CHROME_CRASHPAD_PIPE_NAME', 'HOME', 'USERPROFILE',
]);

const PROXY_ENV_KEYS = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']);

// 进程级状态：二进制版本缓存、误触发模型轮次的熔断集合、凭据级 sign-in hold、活动隔离目录与串行队列
const versionCache = new Map();
const unsupportedBinaries = new Set();
const signInHolds = new Map();
const activeTempDirs = new Set();
let usageQueue = Promise.resolve();

const reauthRequiredError = (message) => Object.assign(new Error(message), { authStatus: 'reauth_required' });

const parseSemver = (value) => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(value || '').trim());
  return match ? match.slice(1).map(Number) : null;
};

const versionGte = (actual, min) => {
  const have = parseSemver(actual);
  const need = parseSemver(min);
  if (!have || !need) return false;
  for (let i = 0; i < 3; i += 1) {
    if (have[i] > need[i]) return true;
    if (have[i] < need[i]) return false;
  }
  return true;
};

const readEnvKey = (env, name, platform = process.platform) => {
  if (!env || typeof env !== 'object') return undefined;
  if (platform !== 'win32') return env[name];
  const target = name.toUpperCase();
  const key = Object.keys(env).find((item) => item.toUpperCase() === target);
  return key === undefined ? undefined : env[key];
};

const hasEnvKey = (env, name, platform = process.platform) => {
  if (!env || typeof env !== 'object') return false;
  if (platform !== 'win32') return Object.prototype.hasOwnProperty.call(env, name);
  const target = name.toUpperCase();
  return Object.keys(env).some((item) => item.toUpperCase() === target);
};

// 查找本机 agy 二进制：支持 AGY_PATH 覆盖（设为 "" 或 "none"/"off" 显式禁用，便于测试与降级）
function findAgyBinary({ env = process.env, home = os.homedir(), platform = process.platform, exists = fs.existsSync } = {}) {
  if (hasEnvKey(env, 'AGY_PATH', platform)) {
    const explicit = String(readEnvKey(env, 'AGY_PATH', platform) || '').trim();
    if (!explicit || /^(?:none|off|false|0)$/i.test(explicit)) return null;
    return exists(explicit) ? explicit : null;
  }
  const win = platform === 'win32';
  const pathLib = win ? path.win32 : path.posix;
  const names = win ? ['agy.exe', 'agy.cmd', 'agy.bat'] : ['agy'];
  const candidates = [];
  const searchPath = String(readEnvKey(env, 'PATH', platform) || '');
  for (const dir of searchPath.split(win ? ';' : ':')) {
    const cleaned = dir.replace(/^"|"$/g, '').trim();
    if (cleaned) candidates.push(...names.map((name) => pathLib.join(cleaned, name)));
  }
  const localAppData = readEnvKey(env, 'LOCALAPPDATA', platform) || (win ? pathLib.join(home, 'AppData', 'Local') : '');
  const extraDirs = win
    ? [
      pathLib.join(localAppData, 'agy', 'bin'),
      pathLib.join(localAppData, 'Programs', 'Antigravity', 'bin'),
      pathLib.join(home, '.local', 'bin'),
      pathLib.join(home, '.gemini', 'bin'),
    ]
    : [
      pathLib.join(home, '.local', 'bin'),
      pathLib.join(home, '.gemini', 'bin'),
      '/usr/local/bin',
      '/opt/homebrew/bin',
    ];
  for (const dir of extraDirs) candidates.push(...names.map((name) => pathLib.join(dir, name)));
  const seen = new Set();
  for (const candidate of candidates) {
    const norm = win ? candidate.toLowerCase() : candidate;
    if (seen.has(norm)) continue;
    seen.add(norm);
    try { if (exists(candidate)) return candidate; } catch {}
  }
  return null;
}

const binaryCacheKey = async (file) => {
  try {
    const real = await fsp.realpath(file);
    const stat = await fsp.stat(real);
    return `${real}\0${stat.size}\0${stat.mtimeMs}`;
  } catch {
    return file;
  }
};

// 将 Electron session.resolveProxy 返回的 PAC/系统代理结果（如 "PROXY 127.0.0.1:7890; DIRECT"、
// "SOCKS5 127.0.0.1:1080"、"HTTPS proxy.local:443"）转为 buildIsolatedAgyEnv 可用的 proxyConfig
function proxyConfigFromElectronResolved(resolvedStr) {
  const entries = String(resolvedStr || '').split(';').map((item) => item.trim()).filter(Boolean);
  for (const entry of entries) {
    if (/^DIRECT$/i.test(entry)) return { mode: 'system' };
    const match = /^(PROXY|HTTP|HTTPS|SOCKS5|SOCKS4|SOCKS)\s+(\S+)$/i.exec(entry);
    if (!match) continue;
    const scheme = match[1].toUpperCase();
    const hostPort = match[2];
    const protocol = scheme === 'HTTPS' ? 'https://'
      : scheme === 'SOCKS5' ? 'socks5://'
        : scheme === 'SOCKS4' ? 'socks4://'
          : scheme === 'SOCKS' ? 'socks5://'
            : 'http://';
    return { proxyRules: /^[a-z][a-z0-9+.-]*:\/\//i.test(hostPort) ? hostPort : `${protocol}${hostPort}` };
  }
  return { mode: 'system' };
}

// 从 Electron proxyConfig（direct / system / manual proxyRules）提取子进程可用的代理 URL
const proxyUrlFromConfig = (proxyConfig) => {
  if (!proxyConfig || typeof proxyConfig !== 'object') return null;
  if (proxyConfig.mode === 'direct') return { mode: 'direct', url: null };
  const raw = String(proxyConfig.proxyRules || '').trim();
  if (!raw) return { mode: 'system', url: null };
  // Chromium 支持 "https=http://host:port;http=..." 分协议规则，优先取 https 或首段
  const parts = raw.split(';').map((item) => item.trim()).filter(Boolean);
  const httpsPart = parts.find((item) => /^https=/i.test(item));
  const chosen = (httpsPart ? httpsPart.slice(6) : (parts[0] || '')).replace(/^[a-z]+=/i, '').trim();
  if (!chosen) return { mode: 'system', url: null };
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(chosen) ? chosen : `http://${chosen}`;
  return { mode: 'manual', url };
};

// 构造隔离环境：强制 agy 读 privateHome 的文件凭据，禁用自动更新防 Windows 抢焦点，透传应用代理设置
function buildIsolatedAgyEnv(baseEnv = process.env, privateHome, { platform = process.platform, proxyConfig = null } = {}) {
  const proxy = proxyUrlFromConfig(proxyConfig);
  const env = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    const upper = key.toUpperCase();
    if (SCRUBBED_ENV_KEYS.has(upper)) continue;
    if (proxy && (proxy.mode === 'direct' || proxy.mode === 'manual') && PROXY_ENV_KEYS.has(upper)) continue;
    env[key] = value;
  }
  const win = platform === 'win32';
  const browserShim = path.join(privateHome, win ? 'open.cmd' : 'open');
  env.HOME = privateHome;
  if (win) env.USERPROFILE = privateHome;
  env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
  // agy 1.4.2+ 要求字符串 "true"（不认 "1"），防止后台更新器在 Windows 上弹控制台/抢焦点
  env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  env.BROWSER = browserShim;
  if (proxy?.mode === 'manual' && proxy.url) {
    env.HTTPS_PROXY = proxy.url;
    env.HTTP_PROXY = proxy.url;
    env.ALL_PROXY = proxy.url;
  }
  return env;
}

const cmdMeta = /([()\][%!^"`<>&|;, *?])/g;
const escapeCmdArg = (value) => {
  const text = String(value);
  if (/[\0\r\n]/.test(text)) throw new Error('Windows 命令参数包含非法换行或空字节');
  return `"${text.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"').replace(/(?=(\\+?)?)\1$/, '$1$1')}"`.replace(cmdMeta, '^$1');
};

const agySpawnSpec = (file, args, platform = process.platform, env = process.env) => {
  if (platform !== 'win32' || !/\.(?:cmd|bat)$/i.test(file)) return { file, args, options: {} };
  if (/[\0\r\n]/.test(String(file))) throw new Error('Windows 命令路径包含非法换行或空字节');
  const command = [path.win32.normalize(file).replace(cmdMeta, '^$1'), ...args.map(escapeCmdArg)].join(' ');
  return {
    file: readEnvKey(env, 'COMSPEC', platform) || 'cmd.exe',
    args: ['/d', '/v:off', '/s', '/c', `"${command}"`],
    options: { windowsVerbatimArguments: true, windowsHide: true },
  };
};

const killProcessTree = (child, platform = process.platform) => {
  if (!child?.pid) return Promise.resolve();
  if (platform === 'win32') {
    return new Promise((resolve) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      try {
        const killer = spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true });
        killer.once('error', () => { try { child.kill('SIGKILL'); } catch {} done(); });
        killer.once('close', () => { try { child.kill('SIGKILL'); } catch {} done(); });
        const fallback = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} done(); }, 1_000);
        fallback.unref?.();
      } catch {
        try { child.kill('SIGKILL'); } catch {}
        done();
      }
    });
  }
  try { process.kill(-child.pid, 'SIGKILL'); } catch {
    try { child.kill('SIGKILL'); } catch {}
  }
  return Promise.resolve();
};

function runAgyProcess(file, args, { cwd, env, timeoutMs, maxOutputBytes = MAX_OUTPUT_BYTES, platform = process.platform } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    let settled = false;
    let timedOut = false;
    let bytes = 0;
    const stdout = [];
    const stderr = [];
    let killPromise = Promise.resolve();

    const finish = async (err, code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err || timedOut || child?.exitCode === null) {
        killPromise = killProcessTree(child, platform);
      }
      try { child?.stdout?.destroy(); } catch {}
      try { child?.stderr?.destroy(); } catch {}
      await killPromise.catch(() => {});
      if (err) reject(err);
      else resolve({
        code,
        timedOut,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    };

    try {
      const spec = agySpawnSpec(file, args, platform, env);
      child = spawn(spec.file, spec.args, {
        cwd,
        env,
        detached: platform !== 'win32',
        ...spec.options,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(error);
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      finish(null, -1);
    }, Math.max(1_000, Number(timeoutMs) || MIN_USAGE_TIMEOUT_MS));

    const collect = (chunks) => (chunk) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > maxOutputBytes) {
        finish(new Error('agy CLI 输出超出大小上限'));
        return;
      }
      chunks.push(chunk);
    };

    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));
    child.on('error', (error) => finish(error));
    child.on('close', (code) => finish(null, code));
  });
}

async function readAgyVersion(binaryPath, { env = process.env, platform = process.platform, runner = runAgyProcess } = {}) {
  const key = await binaryCacheKey(binaryPath);
  if (versionCache.has(key)) return versionCache.get(key);
  const probeEnv = {};
  for (const [k, v] of Object.entries(env || {})) {
    const upper = k.toUpperCase();
    if (['AGY_CLI_DISABLE_AUTO_UPDATE', 'ELECTRON_RUN_AS_NODE', 'CHROME_CRASHPAD_PIPE_NAME', 'BROWSER'].includes(upper)) continue;
    probeEnv[k] = v;
  }
  probeEnv.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  let result;
  try {
    result = await runner(binaryPath, ['--version'], { cwd: os.tmpdir(), env: probeEnv, timeoutMs: VERSION_TIMEOUT_MS, platform });
  } catch {
    return null;
  }
  if (!result || result.timedOut || result.code !== 0) return null;
  const line = String(result.stdout || '').trim().split(/\r?\n/)[0]?.trim() || '';
  if (!parseSemver(line)) return null;
  versionCache.set(key, line);
  return line;
}

const usageTempRoot = (customRoot) => customRoot || path.join(os.tmpdir(), USAGE_TMP_ROOT_NAME);

// 启动时清扫上次进程异常中断遗留的隔离临时目录（跳过当前运行中的目录）
async function sweepStaleUsageHomes(customRoot) {
  const root = usageTempRoot(customRoot);
  const entries = await fsp.readdir(root).catch(() => []);
  await Promise.all(
    entries
      .filter((name) => !activeTempDirs.has(name))
      .map((name) => fsp.rm(path.join(root, name), { recursive: true, force: true }).catch(() => {})),
  );
}

const removeDirWithRetry = async (dirPath) => {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await fsp.rm(dirPath, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 3 || !['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error?.code)) return;
      await new Promise((resolve) => setTimeout(resolve, 60 * (attempt + 1)));
    }
  }
};

const readBoundedFile = async (filePath, maxBytes) => {
  try {
    const stat = await fsp.lstat(filePath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) return null;
    const bytes = await fsp.readFile(filePath);
    return bytes.byteLength > 0 && bytes.byteLength <= maxBytes ? bytes : null;
  } catch {
    return null;
  }
};

const copyInstallationId = async (realHome, cliDir) => {
  const src = path.join(realHome, ...CLI_DATA_SUBPATH, INSTALLATION_ID_NAME);
  const bytes = await readBoundedFile(src, MAX_INSTALLATION_ID_BYTES);
  if (!bytes) return false;
  const dest = path.join(cliDir, INSTALLATION_ID_NAME);
  try {
    await fsp.writeFile(dest, bytes, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
};

const writeBrowserNoopShim = async (privateHome, platform = process.platform) => {
  if (platform === 'win32') {
    await fsp.writeFile(path.join(privateHome, 'open.cmd'), '@exit /b 1\r\n').catch(() => {});
  } else {
    for (const name of ['open', 'xdg-open']) {
      await fsp.writeFile(path.join(privateHome, name), '#!/bin/sh\nexit 1\n', { mode: 0o700 }).catch(() => {});
    }
  }
};

// 剥离 agy glog 诊断行（I1212 18:00:00.000 ...），避免误匹配日志噪声
const withoutDiagnostics = (output) => String(output || '')
  .split(/\r?\n/)
  .filter((line) => !/^\s*[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+[^\]]+\]/.test(line))
  .join('\n');

const findInStdoutEnvelopes = (stdout, predicate) => {
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed);
      const result = predicate(parsed);
      if (result !== null && result !== undefined) return result;
    } catch {}
  }
  return null;
};

// 旧版或异常构建把 /usage 当普通 prompt 发出时会留下 num_turns / denied_actions / conversation_id
const didRunModelTurn = (value) => {
  if (!value || typeof value !== 'object') return false;
  if (typeof value.num_turns === 'number' && value.num_turns > 0) return true;
  if (Array.isArray(value.denied_actions) && value.denied_actions.length > 0) return true;
  return typeof value.conversation_id === 'string' && value.conversation_id.trim() !== '';
};

const stdoutShowsModelTurn = (stdout) => Boolean(findInStdoutEnvelopes(stdout, (value) => (didRunModelTurn(value) ? true : null)));

// 解析 `agy usage --output-format json` / `agy -p /usage --output-format json` 响应信封
function parseAgyCliUsageStdout(stdout) {
  return findInStdoutEnvelopes(stdout, (value) => {
    if (!value || typeof value !== 'object') return null;
    if (String(value.status || '').trim() !== 'SUCCESS') return null;
    if (String(value.command?.name || '').trim() !== 'usage') return null;
    const groups = value.command?.data?.groups;
    if (!Array.isArray(groups)) return null;
    return {
      groups,
      description: String(value.command?.data?.description || ''),
    };
  });
}

const readAgyErrorEnvelope = (stdout) => findInStdoutEnvelopes(stdout, (value) => (
  value && typeof value === 'object' && String(value.status || '').trim() === 'ERROR'
    ? String(value.error || value.response || '').trim() || null
    : null
));

// 从 VALIDATION_REQUIRED 报错里提取验证链接（排除 support.google.com 的 Learn more）
const extractVerifyLink = (output) => {
  const said = String(output || '').replace(/\\u0026/g, '&').replace(/&amp;/g, '&');
  const patterns = [
    /"?validation_?link"?\s*[:=]\s*"?(https:\/\/[^\s"'\\<>]+)/i,
    /"?validation_?url"?\s*[:=]\s*"?(https:\/\/[^\s"'\\<>]+)/i,
    /in your browser to continue:\s*(https:\/\/[^\s"'\\<>]+)/i,
    /(https:\/\/accounts\.google\.com\/[^\s"'\\<>]+)/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(said);
    if (!match) continue;
    const cleaned = match[1].replace(/[).,;\]}]+$/, '');
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol === 'https:' && parsed.hostname !== 'support.google.com') return cleaned;
    } catch {}
  }
  return '';
};

const TOS_DISABLED_RE = /disabled\s+in\s+this\s+account\s+for\s+violation\s+of\s+Terms\s+of\s+Service|TOS_VIOLATION/i;
const VERIFY_REQUIRED_RE = /VALIDATION_REQUIRED|please verify your account in your browser|verification required|verify your account to continue/i;
const LICENSE_REFUSED_RE = /valid license of this product|\(#3501\)/i;
const AUTH_FAILURE_RE = /not (?:logged|signed) in\b|unauthenticated|authentication required|login required|please (?:log|sign) in|sign in again|\binvalid_grant\b|accounts\.google\.com\/o\/oauth2/i;
const NETWORK_FAILURE_RE = /\b(?:eof|timeout|timed out|deadline exceeded|no such host|connection (?:refused|reset)|network|proxy|tls|ssl|certificate)\b/i;

function classifyAgyFailure(stdout, stderr, { timedOut = false } = {}) {
  const envelopeErr = readAgyErrorEnvelope(stdout);
  const combined = withoutDiagnostics([envelopeErr, stdout, stderr].filter(Boolean).join('\n'));
  if (TOS_DISABLED_RE.test(combined)) {
    return {
      hold: true,
      error: reauthRequiredError('Google 已因违反服务条款暂停该账号的 Antigravity 访问（HTTP 403），请前往 Google 提交申诉后再试'),
    };
  }
  if (VERIFY_REQUIRED_RE.test(combined)) {
    const link = extractVerifyLink(combined);
    return {
      hold: true,
      error: reauthRequiredError(link
        ? `Google 要求验证该账号后才能继续使用 Antigravity，请在浏览器打开验证页面完成验证：${link}`
        : 'Google 要求验证该账号后才能继续使用 Antigravity，请用该账号打开 Antigravity 完成验证后再试'),
    };
  }
  if (LICENSE_REFUSED_RE.test(combined)) {
    return {
      hold: true,
      error: reauthRequiredError('Google 拒绝了该账号的 Antigravity 许可（403 #3501），请确认使用个人 Google 账号且网络区域支持 Antigravity 后重新登录'),
    };
  }
  if (AUTH_FAILURE_RE.test(combined)) {
    return {
      hold: true,
      error: reauthRequiredError('Antigravity 登录已失效或需要重新授权，请重新导入或重新登录该账号'),
    };
  }
  if (timedOut) {
    // 不标 transient：避免 poller 紧接着再连撞 2 次 30s 超时拖死串行队列；
    // 未设 authStatus 时 poller 仍归类为 temporary_error，不误判登出
    return {
      hold: false,
      error: new Error('Antigravity CLI 查询额度超时，请检查网络连接或「设置 → 网络代理」后重试'),
    };
  }
  if (NETWORK_FAILURE_RE.test(combined)) {
    return {
      hold: false,
      error: new Error('Antigravity CLI 访问 Google 网络失败，请检查网络连接或「设置 → 网络代理」后重试'),
    };
  }
  const detail = (envelopeErr || combined.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-1)[0] || '').slice(0, 140);
  return {
    hold: false,
    error: new Error(detail ? `Antigravity CLI 读取额度失败：${detail}` : 'Antigravity CLI 读取额度失败，请确认本机 agy CLI 正常运行'),
  };
}

const credentialHoldKey = (auth) => {
  const material = String(auth?.refresh_token || auth?.access_token || '').trim();
  return material ? crypto.createHash('sha256').update(material).digest('hex').slice(0, 24) : '';
};

const clearAntigravitySignInHold = (auth) => {
  const key = credentialHoldKey(auth);
  return key ? signInHolds.delete(key) : false;
};

// 全局串行执行队列：避免多账号并发刷新时同时拉起多个 ~400MB 的 agy 进程
const runSerialized = (task) => {
  const previous = usageQueue;
  const current = (async () => {
    await previous;
    return task();
  })();
  usageQueue = current.then(() => {}, () => {});
  return current;
};

// 读回 agy 在隔离目录里续期写回的 token 文件；仅当 refresh_token、auth_method 与邮箱身份一致时采纳
const readRefreshedToken = async (tokenPath, originalText, originalAuth) => {
  const bytes = await readBoundedFile(tokenPath, MAX_TOKEN_FILE_BYTES);
  if (!bytes) return null;
  const text = bytes.toString('utf8');
  if (!text || text === originalText) return null;
  let parsed;
  try { parsed = antigravityAuthFromBlob(JSON.parse(text)); }
  catch { return null; }
  if (!parsed) return null;
  if (originalAuth.refresh_token && parsed.refresh_token !== originalAuth.refresh_token) return null;
  if (!originalAuth.refresh_token && parsed.refresh_token) return null;
  if (originalAuth.auth_method && parsed.auth_method && parsed.auth_method !== originalAuth.auth_method) return null;
  if (originalAuth.email && parsed.email && parsed.email !== originalAuth.email) return null;
  // 保留原快照里的邮箱等标识，防止续期回写缺字段时丢失身份
  return {
    ...originalAuth,
    ...parsed,
    email: parsed.email || originalAuth.email,
  };
};

// 通过本地官方 agy CLI 在隔离临时 HOME 中查询单个账号的完整额度（多账号互不串号）。
// 返回：{ ok: true, summary, refreshedAuth } 或 { ok: false, fallback: true, reason }（CLI 缺失/版本过旧时供调用方回落）；
// 凭据永久失效 / 封号 / 验证 / 网络错误直接抛错。
async function queryAntigravityViaCli(auth, options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const realHome = options.home || os.homedir();
  const runner = options.runner || runAgyProcess;
  const binaryPath = options.binaryPath !== undefined
    ? options.binaryPath
    : findAgyBinary({ env, home: realHome, platform, exists: options.exists });

  if (!binaryPath) return { ok: false, fallback: true, reason: 'cli-not-found' };

  const binKey = await binaryCacheKey(binaryPath);
  if (unsupportedBinaries.has(binKey)) return { ok: false, fallback: true, reason: 'cli-unsupported' };

  // 前置静态检查：无可用凭据或已过期且无 refresh_token 时绝不启动 agy（防止 Windows 弹浏览器）
  const blob = antigravityAuthToBlob(auth);
  if (!blob) throw reauthRequiredError('Antigravity 账号快照缺少可用令牌，请重新导入或重新登录该账号');
  const expiryMs = accessTokenExpiryMs('antigravity', auth);
  if (expiryMs && expiryMs < Date.now() && !auth?.refresh_token) {
    throw reauthRequiredError('Antigravity 访问令牌已过期且缺少 refresh_token，请重新登录后再次导入');
  }

  // 失效熔断：之前明确被 Google 拒绝登录/封号/需验证的同一把凭据，在手动重试或重登前不再反复拉起 agy
  const holdKey = credentialHoldKey(auth);
  if (!options.manual && holdKey && signInHolds.has(holdKey)) {
    throw reauthRequiredError(signInHolds.get(holdKey));
  }

  return runSerialized(async () => {
    const version = options.version !== undefined
      ? options.version
      : await readAgyVersion(binaryPath, { env, platform, runner });
    if (!version || !versionGte(version, MIN_ISOLATED_USAGE_VERSION)) {
      return { ok: false, fallback: true, reason: 'cli-too-old', version };
    }

    const root = usageTempRoot(options.tempRoot);
    const dirName = `qd-agy-${crypto.randomBytes(6).toString('hex')}`;
    const privateHome = path.join(root, dirName);
    const cliDir = path.join(privateHome, ...CLI_DATA_SUBPATH);
    const tokenPath = path.join(cliDir, TOKEN_FILE_NAME);
    activeTempDirs.add(dirName);

    try {
      await fsp.mkdir(cliDir, { recursive: true, mode: 0o700 });
      const originalText = JSON.stringify(blob);
      await fsp.writeFile(tokenPath, originalText, { mode: 0o600 });
      await copyInstallationId(realHome, cliDir);
      await writeBrowserNoopShim(privateHome, platform);

      const effectiveTimeoutMs = Math.min(MAX_USAGE_TIMEOUT_MS, Math.max(MIN_USAGE_TIMEOUT_MS, Number(options.timeoutMs) || MIN_USAGE_TIMEOUT_MS));
      const printTimeoutSec = Math.max(10, Math.floor(effectiveTimeoutMs / 1000) - 5);
      // agy >= 1.5.22 走原生 `agy usage --output-format json`；1.5.16–1.5.21 走 `agy -p /usage`
      // 绝不传 --disable-slash-commands（否则 /usage 会被当成普通对话 prompt 扣费）
      const args = versionGte(version, USAGE_SUBCOMMAND_VERSION)
        ? ['usage', '--output-format', 'json']
        : ['-p', '/usage', '--output-format', 'json', '--print-timeout', `${printTimeoutSec}s`];

      const isolatedEnv = buildIsolatedAgyEnv(env, privateHome, { platform, proxyConfig: options.proxyConfig });
      const result = await runner(binaryPath, args, {
        cwd: privateHome,
        env: isolatedEnv,
        timeoutMs: effectiveTimeoutMs,
        platform,
      });

      const refreshedAuth = await readRefreshedToken(tokenPath, originalText, auth);

      // 防止异常版本把 /usage 当模型对话发出去：必须在采纳任何 summary 前优先检查模型轮次证据
      if (stdoutShowsModelTurn(result.stdout)) {
        unsupportedBinaries.add(binKey);
        return { ok: false, fallback: true, reason: 'cli-model-turn' };
      }

      const summary = parseAgyCliUsageStdout(result.stdout);

      if (summary) {
        if (holdKey) signInHolds.delete(holdKey);
        return { ok: true, summary, refreshedAuth, version };
      }

      const classified = classifyAgyFailure(result.stdout, result.stderr, { timedOut: result.timedOut });
      if (classified.hold && holdKey) signInHolds.set(holdKey, classified.error.message);
      if (refreshedAuth) classified.error.refreshedAuth = refreshedAuth;
      throw classified.error;
    } finally {
      await removeDirWithRetry(privateHome);
      activeTempDirs.delete(dirName);
    }
  });
}

// ── 独立 Google 账号登录（agy acp --login，运行于隔离 HOME，不覆盖桌面版登录）──────
const SIGN_IN_URL_RE = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/;

async function startAntigravityCliLogin(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const realHome = options.home || os.homedir();
  const binaryPath = options.binaryPath !== undefined
    ? options.binaryPath
    : findAgyBinary({ env, home: realHome, platform, exists: options.exists });

  if (!binaryPath) {
    throw new Error('未检测到本机 agy CLI，请先安装 Antigravity CLI 后再使用独立登录，或切换桌面版账号后使用「导入本机登录」');
  }
  const version = options.version !== undefined
    ? options.version
    : await readAgyVersion(binaryPath, { env, platform });
  if (!version || !versionGte(version, MIN_LOGIN_VERSION)) {
    throw new Error(`本机 agy CLI 版本过低（当前 ${version || '未知'}，需要 ${MIN_LOGIN_VERSION}+），请先运行 agy update 升级`);
  }

  const root = usageTempRoot(options.tempRoot);
  const dirName = `qd-agy-login-${crypto.randomBytes(6).toString('hex')}`;
  const privateHome = path.join(root, dirName);
  const cliDir = path.join(privateHome, ...CLI_DATA_SUBPATH);
  const tokenPath = path.join(cliDir, TOKEN_FILE_NAME);
  activeTempDirs.add(dirName);

  let isolatedEnv;
  let spec;
  try {
    await fsp.mkdir(cliDir, { recursive: true, mode: 0o700 });
    await copyInstallationId(realHome, cliDir);
    await writeBrowserNoopShim(privateHome, platform);
    isolatedEnv = buildIsolatedAgyEnv(env, privateHome, { platform, proxyConfig: options.proxyConfig });
    spec = agySpawnSpec(binaryPath, ['acp', '--login'], platform, isolatedEnv);
  } catch (setupError) {
    await removeDirWithRetry(privateHome);
    activeTempDirs.delete(dirName);
    throw setupError;
  }

  return new Promise((resolve, reject) => {
    let child;
    let out = '';
    let settledStart = false;
    let exited = null;
    let finishing = false;
    let cleanupPromise = null;
    const exitWaiters = [];

    const cancelSync = () => {
      try { child?.stdin?.end(); } catch {}
      try {
        if (child?.pid && platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        else child?.kill?.('SIGKILL');
      } catch {}
    };

    const cleanup = () => {
      if (!cleanupPromise) {
        cleanupPromise = (async () => {
          clearTimeout(startTimer);
          clearTimeout(waitTimer);
          try { child?.stdin?.end(); } catch {}
          await killProcessTree(child, platform);
          await removeDirWithRetry(privateHome);
          activeTempDirs.delete(dirName);
        })();
      }
      return cleanupPromise;
    };

    try {
      child = spawn(spec.file, spec.args, {
        cwd: privateHome,
        env: isolatedEnv,
        detached: platform !== 'win32',
        ...spec.options,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      cleanup().finally(() => reject(new Error(`启动 agy 登录进程失败：${error.message}`)));
      return;
    }

    const startTimer = setTimeout(() => {
      if (settledStart) return;
      settledStart = true;
      cleanup().finally(() => reject(new Error('agy 未在 30 秒内输出 Google 登录链接，请检查本机 agy CLI 或网络代理设置')));
    }, options.startMs || LOGIN_START_MS);

    const waitTimer = setTimeout(() => { cleanup(); }, options.waitMs || LOGIN_WAIT_MS);
    waitTimer.unref?.();

    const lastLineOf = (text) => String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-1)[0] || '';

    const finish = async (codeOrUrl) => {
      const value = String(codeOrUrl || '').trim();
      if (!value || /[\r\n]/.test(value)) throw new Error('请粘贴浏览器完成授权后显示的授权码或回调链接');
      if (finishing) throw new Error('正在验证授权码，请勿重复提交');
      if (exited || cleanupPromise) throw new Error('本次登录会话已结束，请重新获取登录链接');
      finishing = true;
      const offset = out.length;
      const donePromise = new Promise((res) => exitWaiters.push(res));
      let finishTimer;
      const timeoutPromise = new Promise((res) => { finishTimer = setTimeout(() => res('timeout'), options.finishMs || LOGIN_FINISH_MS); });
      try {
        child.stdin.write(`${value}\n`);
        const outcome = await Promise.race([donePromise, timeoutPromise]);
        if (outcome === 'timeout') {
          await cleanup();
          throw new Error('等待 Google 换取令牌超时，请检查网络代理后重新登录');
        }
        const rawBytes = await readBoundedFile(tokenPath, MAX_TOKEN_FILE_BYTES);
        if (exited?.code === 0 && rawBytes) {
          let parsedAuth = null;
          try { parsedAuth = antigravityAuthFromBlob(JSON.parse(rawBytes.toString('utf8'))); } catch {}
          if (parsedAuth) return { auth: parsedAuth };
        }
        const said = lastLineOf(out.slice(offset)) || lastLineOf(out);
        if (/invalid_grant/i.test(said)) {
          throw new Error('授权码已被使用、已过期或输入有误，请重新获取登录链接后再试');
        }
        throw new Error(said ? `Antigravity 授权失败：${said}` : `Antigravity 授权进程退出异常（code ${exited?.code}）`);
      } finally {
        clearTimeout(finishTimer);
        await cleanup();
      }
    };

    const onChunk = (chunk) => {
      out += chunk.toString('utf8');
      if (settledStart) return;
      const match = SIGN_IN_URL_RE.exec(out);
      if (match) {
        settledStart = true;
        clearTimeout(startTimer);
        resolve({ url: match[0], finish, cancel: cleanup, cancelSync });
      }
    };

    child.stdout.on('data', onChunk);
    child.stderr.on('data', onChunk);
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      exited = { code: -1, error };
      for (const waiter of exitWaiters.splice(0)) waiter(exited);
      if (!settledStart) {
        settledStart = true;
        cleanup().finally(() => reject(new Error(`启动 agy 登录进程失败：${error.message}`)));
      }
    });
    child.on('close', (code) => {
      exited = exited || { code };
      for (const waiter of exitWaiters.splice(0)) waiter(exited);
      if (!settledStart) {
        settledStart = true;
        const tail = lastLineOf(out);
        cleanup().finally(() => reject(new Error(tail ? `agy 提前退出：${tail}` : `agy 提前退出（code ${code}）`)));
      }
    });
  });
}

module.exports = {
  MIN_ISOLATED_USAGE_VERSION,
  USAGE_SUBCOMMAND_VERSION,
  MIN_LOGIN_VERSION,
  findAgyBinary,
  readAgyVersion,
  buildIsolatedAgyEnv,
  proxyConfigFromElectronResolved,
  parseAgyCliUsageStdout,
  stdoutShowsModelTurn,
  classifyAgyFailure,
  extractVerifyLink,
  queryAntigravityViaCli,
  startAntigravityCliLogin,
  sweepStaleUsageHomes,
  clearAntigravitySignInHold,
  __test: {
    parseSemver,
    versionGte,
    proxyUrlFromConfig,
    resetCaches: () => {
      versionCache.clear();
      unsupportedBinaries.clear();
      signInHolds.clear();
      usageQueue = Promise.resolve();
    },
    hasSignInHold: (auth) => signInHolds.has(credentialHoldKey(auth)),
  },
};
