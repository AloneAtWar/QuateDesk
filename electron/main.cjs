const { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, Notification, screen, session, shell, Tray } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { DesktopStore } = require('./storage.cjs');
const { REMOTE_PORT, createRemoteViewServer } = require('./remote-view.cjs');
const { DISCOVERY_PORT, startDiscoveryResponder } = require('./discovery-responder.cjs');
const { ensureRemoteFirewall } = require('./firewall.cjs');
const { queryAccount, authStatusForPollError } = require('./poller.cjs');
const { clampRetentionDays } = require('./history.cjs');
const { resolveWasteWindows } = require('./waste.cjs');
const { builtinConfigs } = require('./builtin-configs.cjs');
const { scanCcswitch } = require('./ccswitch.cjs');
const { mergeMainOwnedUsageConnections } = require('./provider-usage-state.cjs');
const { createCliUsageService } = require('./cli-usage/index.cjs');
const { UsageSyncService } = require('./usage-sync/index.cjs');
const { buildExportPackage, validateExportPackage, mergeImportPackage } = require('./import-export.cjs');
const { CLI_KINDS, SNAPSHOT_KEY, readLiveAuth, cliIdentity, resolveCliAuth, authVersionMatches, writeLiveIfCurrent, fetchWithCliAuth, refreshTokenOf, claudeProfileOf, claudeProfileMatches, CLAUDE_PROFILE_KEY, COPILOT_CLIENT_ID, COPILOT_DEVICE_CODE_URL, COPILOT_TOKEN_URL, COPILOT_SCOPE, configureCooldownPersistence, clearCooldownForAuth, __antigravity: agyAuthHelpers } = require('./cli-auth.cjs');
const { startAntigravityCliLogin, sweepStaleUsageHomes, clearAntigravitySignInHold, proxyConfigFromElectronResolved } = require('./antigravity-cli.cjs');
// Antigravity 独立登录（agy acp --login）会话：key → { url, finish, cancel, auth?, display?, fingerprint?, createdAt }
const antigravityPendingLogins = new Map();
const { nextResetAlignedAt, dueResetAlignedAccounts } = require('./reset-aligned.cjs');
const {
  fetchDeepSeekUsage,
  fetchDeepSeekSummary,
  fetchZaiUsage,
  fetchZaiPlanSummary,
  isAllowedDeepSeekLoginUrl,
  normalizeDeepSeekUserToken,
  normalizeZaiApiKey,
  normalizeZaiOrigin,
  buildCodexUsageRequest,
  normalizeCodexTokenUsage,
  fetchMinimaxUsage,
  probeMinimaxSession,
  isAllowedMinimaxLoginUrl,
  isMinimaxCookieDomain,
  fetchMimoUsage,
  fetchMimoProfile,
  probeMimoSession,
  MIMO_CONSOLE_URL,
  isAllowedMimoLoginUrl,
  isMimoCookieDomain,
  mimoCookieHeader,
  ProviderUsageError,
  PROVIDER_USAGE_AUTH_KEY,
  shouldUseCachedUsage,
} = require('./provider-usage.cjs');

// 构建口味标记由 dist:test 打包时通过 electron-builder extraMetadata 注入应用内的
// package.json；dev（electron .）与正式打包都不带该字段。测试版据此启用独立
// AUMID / 数据目录，可与正式版并排运行、互不抢任务栏与托盘。
const IS_TEST_BUILD = require('../package.json').qdBuildFlavor === 'test';
app.setName('Quota Desk');
// 开发模式用独立 AUMID：Electron 首次弹通知时会按当前 exe 自建开始菜单快捷方式，
// dev 下建出来的是指向 electron.exe 的「Electron.lnk」，与正式版同 ID 会抢占任务栏
// 分组，导致打包版在任务栏显示成 Electron 默认原子图标。
app.setAppUserModelId(process.defaultApp ? 'com.quotadesk.dev' : IS_TEST_BUILD ? 'com.quotadesk.app.test' : 'com.quotadesk.app');
// 非正式构建一律用独立数据目录，与正式版并排运行互不干扰（单实例锁按数据目录区分，
// 正式版常驻运行也不挡开发/测试实例），也避免半成品代码污染真实数据。
// 需要贴着真实数据排查时，退出正式版后加 --qd-share-data 启动即可共享。
const userDataDirName = IS_TEST_BUILD ? 'Quota Desk Test' : process.defaultApp ? 'Quota Desk Dev' : 'Quota Desk';
const shareRealData = process.argv.includes('--qd-share-data');
if (shareRealData) app.setPath('userData', path.join(app.getPath('appData'), 'Quota Desk'));
else app.setPath('userData', path.join(app.getPath('appData'), userDataDirName));
// CLI 续期的限流退避状态落盘：Anthropic 的 IP 级限流可持续数小时，重启清零会退回
// 「每 10 分钟撞一次端点」的自锁（指数退避见 cli-auth.cjs）
configureCooldownPersistence(path.join(app.getPath('userData'), 'refresh-cooldowns.json'));

// 启动诊断日志:排障用,记录启动路径上的关键节点与渲染进程错误。
// 追加写 userData/startup-debug.log,超过 512KB 重开;写失败静默降级,绝不影响启动。
const startupLogPath = path.join(app.getPath('userData'), 'startup-debug.log');
const startupLog = (...args) => {
  const line = `[${new Date().toISOString()}] ${args.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join(' ')}\n`;
  try {
    try { if (fs.statSync(startupLogPath).size > 512 * 1024) fs.unlinkSync(startupLogPath); } catch { /* 不存在或读取失败都按追加处理 */ }
    fs.appendFileSync(startupLogPath, line);
  } catch { /* 磁盘不可写时只留控制台 */ }
  console.log('[startup]', ...args);
};
process.on('uncaughtException', (error) => startupLog('uncaughtException', error?.stack || String(error)));
process.on('unhandledRejection', (reason) => startupLog('unhandledRejection', String(reason)));
// 渲染进程连崩自愈的最后手段:重启并禁用硬件加速
if (process.argv.includes('--qd-no-gpu')) {
  app.disableHardwareAcceleration();
  startupLog('boot: 已禁用 GPU 硬件加速(--qd-no-gpu)');
}
startupLog(`boot v${app.getVersion()} electron=${process.versions.electron} chrome=${process.versions.chrome} node=${process.versions.node} cwd=${process.cwd()}`);

let mainWindow;
let widgetWindow;
let tray;
let store;
let cliUsage;
let usageSync;
let pollTimer;
let quitting = false;
let nextPollAt = null;
let pollStartedAt = null;
let pollInProgress = false;
let remoteViewServer = null;
let remoteViewError = '';
let discoveryResponder = null;
let rendererCrashCount = 0;
const sentReminders = new Set();
const providerUsageLoginFlows = new Map();
const providerUsageRecoveryFlows = new Map();
const providerUsageCache = new Map();
const providerUsageWindows = new Map();
const providerUsageSessions = new Map();
const providerUsageRequests = new Map();
const providerUsageEpochs = new Map();
const mimoRenewalAttempts = new Map();
const PROVIDER_USAGE_CACHE_MS = 2 * 60 * 1000;
const DEEPSEEK_USAGE_URL = 'https://platform.deepseek.com/usage';
const DEEPSEEK_PLATFORM_ORIGIN = new URL(DEEPSEEK_USAGE_URL).origin;
const DEEPSEEK_TIMEZONE_OFFSET_SEC = 8 * 60 * 60;
const ZAI_USAGE_TIMEZONE_OFFSET_SEC = 8 * 60 * 60;
// 小控件整体等比缩放：一个比例因子同时决定窗口像素尺寸和内容缩放（渲染端 transform）。
// Windows 显示缩放非 100% 时，反复 setPosition 会因 DIP/物理像素换算误差把窗口
// 越拖越大，所以拖动时也必须用固定宽高走 setBounds。
const WIDGET_BASE_SIZE = { width: 350, height: 52 };
// 主窗口默认尺寸，同时也是允许的最小尺寸：界面按 520×470 设计，更小会挤压布局
const MAIN_WINDOW_MIN = { width: 520, height: 470 };
const clampWidgetScale = (value) => {
  const scale = Math.round(Number(value) * 20) / 20;
  return Number.isFinite(scale) ? Math.min(3, Math.max(0.8, scale)) : 1;
};
// 浮窗长度：在等比缩放之外单独调整横向长度（高度不变），最短也要保证额度芯片完整显示
const WIDGET_MIN_LENGTH = 0.6;
const WIDGET_MAX_LENGTH = 1.5;
const clampWidgetLength = (value) => {
  const length = Math.round(Number(value) * 20) / 20;
  return Number.isFinite(length) ? Math.min(WIDGET_MAX_LENGTH, Math.max(WIDGET_MIN_LENGTH, length)) : 1;
};
const widgetWindowSize = (scale, length = 0.9) => ({ width: Math.round(WIDGET_BASE_SIZE.width * scale * clampWidgetLength(length)), height: Math.round(WIDGET_BASE_SIZE.height * scale) });
// 兼容旧设置：小/中/大档位与像素宽高都折算成比例；新装默认 90%
const savedWidgetScale = () => {
  const settings = store?.loadState()?.settings || {};
  const legacyWidth = { small: 240, medium: 280, large: 336 }[settings.widgetSize];
  const byWidth = Number(settings.widgetWidth) ? Number(settings.widgetWidth) / WIDGET_BASE_SIZE.width : undefined;
  return clampWidgetScale(settings.widgetScale ?? byWidth ?? (legacyWidth ? legacyWidth / WIDGET_BASE_SIZE.width : 0.9));
};
let widgetScale = 1;
const savedWidgetLength = () => clampWidgetLength(store?.loadState()?.settings?.widgetLength ?? 0.9);
let widgetLength = 1;
// 额度历史保留天数：默认 7 天，最长 3 个月（90 天）
const historyRetentionDays = () => clampRetentionDays(store?.loadState()?.settings?.historyDays);
// 界面主题：默认暗色，主窗口与浮窗的底色保持一致避免闪白/闪黑
const themeColors = (theme) => (theme === 'light'
  ? { main: '#f3f5f1', widget: '#eef1ec' }
  : { main: '#141d1f', widget: '#202c2e' });
const savedTheme = () => (store?.loadState()?.settings?.theme === 'light' ? 'light' : 'dark');
const RELEASES_URL = 'https://github.com/AloneAtWar/QuotaDesk/releases';
const distPath = path.join(__dirname, '..', 'dist', 'index.html');
// dev:desktop 开发模式由 build/dev-desktop.cjs 注入 QD_DEV_URL，渲染页改吃 Vite 开发
// 服务器（HMR 热更新）；不注入时行为不变（加载打包产物）。
const devServerUrl = process.env.QD_DEV_URL || '';
const loadAppPage = (window, query = {}) => {
  if (devServerUrl) {
    const url = new URL(devServerUrl);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    return window.loadURL(url.toString());
  }
  return window.loadFile(distPath, Object.keys(query).length ? { query } : undefined);
};
if (devServerUrl) startupLog(`dev: 渲染页走 Vite 开发服务器 ${devServerUrl}`);
const preloadPath = path.join(__dirname, 'preload.cjs');
const appIconPngPath = path.join(__dirname, '..', 'dist', 'logo.png');
const appIconSvgPath = path.join(__dirname, '..', 'dist', 'quota-desk.svg');
const remoteLocalUrl = (port) => `http://127.0.0.1:${port}/remote.html`;
const isPrivateIPv4 = (address) => {
  const [first, second] = address.split('.').map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
};
// 本机全部私网 IPv4（多网卡去重，192.168 优先）：远程访问地址列表与局域网发现应答共用
const privateIPv4s = () => {
  const addresses = Object.values(os.networkInterfaces()).flatMap((entries) => entries || [])
    .filter((entry) => entry.family === 'IPv4' && !entry.internal && isPrivateIPv4(entry.address))
    .map((entry) => entry.address);
  const priority = (address) => address.startsWith('192.168.') ? 0 : address.startsWith('10.') ? 1 : 2;
  return [...new Set(addresses)].sort((a, b) => priority(a) - priority(b));
};
const remoteLanUrls = (port) => privateIPv4s().map((address) => `http://${address}:${port}/remote.html`);
// 局域网发现应答与 /api/hello 的身份自述：与 IP/端口无关的 instanceId 是手机端识别"同一台电脑"的唯一键
const discoveryInfo = () => {
  const config = store.loadRemoteAccess();
  return { id: config.instanceId, name: os.hostname(), port: config.port, addrs: privateIPv4s(), version: app.getVersion() };
};
const stopDiscoveryResponder = async () => {
  if (!discoveryResponder) return;
  const responder = discoveryResponder;
  discoveryResponder = null;
  try { await responder.close(); } catch { /* already closed */ }
};
// 远程服务 Host 白名单:本机全部网卡地址 + 回环。非白名单 Host 的 API 请求必须携带有效令牌
const remoteHostAllowlist = () => {
  const names = new Set(['127.0.0.1', 'localhost', '[::1]']);
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) names.add(entry.family === 'IPv6' ? `[${entry.address}]` : entry.address);
  }
  return [...names];
};
async function startRemoteView() {
  if (remoteViewServer) return;
  const config = store.loadRemoteAccess();
  if (!config.enabled) return;
  // Create the device-pairing invitation key when remote access is first enabled.
  if (!config.pairingKey) {
    config.pairingKey = crypto.randomBytes(32).toString('base64url');
    store.saveRemoteAccess(config);
  }
  // 生成与 IP/端口无关的实例身份：手机 App 靠它在多网卡/换网络时识别同一台电脑
  if (!config.instanceId) {
    config.instanceId = crypto.randomUUID();
    store.saveRemoteAccess(config);
  }
  try {
    remoteViewServer = await createRemoteViewServer({
      store,
      distDir: path.join(__dirname, '..', 'dist'),
      port: config.port,
      authorizeToken: (token, { loopback } = {}) => store.isRemoteTokenAuthorized(token, { loopback }),
      pairDevice: (request) => store.pairRemoteDevice(request),
      pairLocalPreview: () => store.pairLocalPreview(),
      pairConfirmedDevice: (request) => store.issueRemoteDeviceToken(request),
      discoveryInfo,
      allowedHosts: remoteHostAllowlist(),
      getHistory: (accountId) => {
        const points = store.loadHistory()[accountId] || [];
        const days = historyRetentionDays();
        return days === 0 ? points : points.filter((point) => Date.parse(point.at) >= Date.now() - days * 86_400_000);
      },
      getCycles: (accountId) => store.getCycles(accountId),
      getUsage: (accountId) => queryProviderUsage(accountId, { days: 365 }),
      queryUsage: (accountId, options) => queryProviderUsage(accountId, options),
      refreshAccounts: () => pollState(),
      appVersion: app.getVersion(),
      cliUsage,
    });
    remoteViewError = '';
  } catch (error) {
    remoteViewError = `本地服务启动失败：${error.message}`;
  }
  // 局域网发现应答器：UDP 绑定失败不影响 HTTP 服务，手机端仍可手动输入地址
  await stopDiscoveryResponder();
  if (remoteViewServer) {
    try {
      discoveryResponder = await startDiscoveryResponder({
        port: DISCOVERY_PORT,
        getPayload: discoveryInfo,
        onError: (error) => startupLog(`discovery: ${error.message}`),
      });
    } catch (error) {
      startupLog(`discovery: UDP ${DISCOVERY_PORT} 应答器启动失败（手机端仍可手动输入地址）：${error.message}`);
    }
    // 自检并按需自修 Windows 防火墙入站放行（缺失时 UAC 确认一次），避免手机端
    // 「局域网找不到电脑」这类被防火墙静默丢弃、App 侧无感知的故障；异步执行不阻塞启动
    void ensureRemoteFirewall({ log: startupLog, exePath: process.execPath, packaged: app.isPackaged }).catch(() => {});
  }
}

async function remoteViewStatus() {
  const config = store.loadRemoteAccess();
  return { enabled: config.enabled, running: Boolean(remoteViewServer), error: remoteViewError, pairingKey: config.pairingKey, devices: store.listRemoteDevices(), pendingPairings: remoteViewServer?.pendingPairings?.() || [], readOnly: true, localUrl: remoteLocalUrl(config.port), lanUrls: remoteLanUrls(config.port), port: config.port };
}

// 开机自启由操作系统的登录项管理,作为唯一事实来源,不写入应用状态
const getAutoLaunch = () => app.getLoginItemSettings().openAtLogin;
const setAutoLaunch = (enabled) => {
  app.setLoginItemSettings({ openAtLogin: Boolean(enabled) });
  return getAutoLaunch();
};

// 自动更新:仅在打包后的应用里加载 electron-updater;开发模式没有 app-update.yml,检查必失败。
// 测试版也不接更新:它没有自己的发布通道,放任检查会把正式版安装包拉下来装
let autoUpdater = null;
let updateStatus = { status: 'idle' };
if (app.isPackaged && !IS_TEST_BUILD) {
  try {
    ({ autoUpdater } = require('electron-updater'));
    autoUpdater.autoDownload = false; // 由用户看过更新说明后手动触发下载
    autoUpdater.autoInstallOnAppQuit = true;
  } catch (error) {
    console.error('[Quota Desk] updater unavailable', error.message);
  }
}

// electron-updater 的 GitHub 更新说明来自 releases.atom，内容是 HTML；转成纯文本并去掉自动生成说明末尾的 Full Changelog 对比链接
const htmlToText = (html) => html
  .replace(/<br\s*\/?>/gi, '\n')
  .replace(/<\/(p|div|h[1-6])>/gi, '\n\n')
  .replace(/<\/(li|ul|ol)>/gi, '\n')
  .replace(/<li[^>]*>/gi, '* ')
  .replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/gi, ' ')
  .replace(/&amp;/gi, '&')
  .replace(/&lt;/gi, '<')
  .replace(/&gt;/gi, '>')
  .replace(/&quot;/gi, '"')
  .replace(/&#0?39;/g, '\'')
  .split('\n')
  .map((line) => line.replace(/\s+/g, ' ').trim())
  .filter((line) => line && !/^\**\s*Full Changelog\b/i.test(line))
  .join('\n');

const normalizeReleaseNotes = (notes) => Array.isArray(notes)
  ? notes.map((item) => htmlToText(String(item?.note || ''))).filter(Boolean).join('\n\n')
  : htmlToText(typeof notes === 'string' ? notes : '');

const sendUpdateStatus = (patch) => {
  updateStatus = { ...updateStatus, ...patch };
  for (const window of [mainWindow, widgetWindow]) {
    if (window && !window.isDestroyed()) window.webContents.send('update:status', updateStatus);
  }
};

// 网络连接异常（DNS、断网、超时等）导致的检查失败不算“更新失败”；time-out 要带连字符——GitHub 网关超时页面写的是 “Gateway Time-out”，\s* 匹配不到它
const UPDATE_NETWORK_ERROR = /net::|ERR_INTERNET|ERR_NAME|ERR_CONNECTION|ERR_ADDRESS|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ECONNABORTED|getaddrinfo|time(?:d)?[\s-]*out|network|socket hang up|unable to connect|网络|无法连接/i;
// 手动检查（设置页/托盘点击“检查更新”）需要明确反馈；自动检查遇到网络异常时静默处理
let manualUpdateCheck = false;
// electron-updater 出错时同一个 Error 会先后走 'error' 事件和 promise rejection 两条路，按实例去重避免重复上报
let lastReportedUpdateError = null;
// 检查进行中标记：期间再次触发不叠加请求，手动请求则把进行中的检查升级为手动以便给出反馈
let updateCheckInFlight = false;
// 应用常驻托盘，只在启动时查一次会让长期不重启的用户错过新版本，改为每小时自动检查
const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
let updateCheckTimer = null;
// macOS 未签名、Windows 便携版都无法在应用内完成升级，只能引导到发布页手动下载（便携版由 electron-builder 注入 PORTABLE_EXECUTABLE_DIR 环境变量标识）
const MANUAL_DOWNLOAD_ONLY = process.platform === 'darwin' || Boolean(process.env.PORTABLE_EXECUTABLE_DIR);

function reportUpdateError(error) {
  if (error === lastReportedUpdateError) return;
  lastReportedUpdateError = error;
  const raw = error?.message || '';
  // electron-updater 的 HTTP 错误是带 statusCode 的 HttpError：GitHub 边缘节点瞬时 5xx（502/504 网关超时等）与限流 429 属服务端/链路抖动，按网络异常归类，不把原始 HTML 展示给用户
  const httpStatus = Number(error?.statusCode);
  const transientHttpError = (httpStatus >= 500 && httpStatus <= 599) || httpStatus === 429;
  const networkError = transientHttpError || UPDATE_NETWORK_ERROR.test(raw);
  // 下载一定由用户主动触发，失败必须可见，不走自动检查遇到网络异常时的静默分支
  if (updateStatus.status === 'downloading') {
    sendUpdateStatus({ status: 'error', errorKind: 'download', version: updateStatus.version, manual: true, message: transientHttpError ? `GitHub 下载服务暂时不可用（${httpStatus}），请稍后重试` : networkError ? '网络连接异常，下载失败，请稍后重试' : (raw || '下载失败') });
    return;
  }
  // 已上报的下载失败不被去重漏网的重复报错覆盖成“检查失败”
  if (updateStatus.status === 'error' && updateStatus.errorKind === 'download') return;
  if (networkError && !manualUpdateCheck) {
    // 后台自动检查遇到网络异常：回到空闲状态，不展示“更新失败”
    sendUpdateStatus({ status: 'idle', message: '', manual: false });
    return;
  }
  sendUpdateStatus({ status: 'error', errorKind: 'check', manual: manualUpdateCheck, message: transientHttpError ? `GitHub 服务暂时不可用（${httpStatus}），请稍后重试` : networkError ? '网络连接异常，无法检查更新，请稍后重试' : (raw || '检查更新失败') });
}

function setupAutoUpdater() {
  if (!autoUpdater) return;
  autoUpdater.on('checking-for-update', () => sendUpdateStatus({ status: 'checking', manual: manualUpdateCheck }));
  autoUpdater.on('update-available', (info) => sendUpdateStatus({ status: 'available', version: info.version, releaseNotes: normalizeReleaseNotes(info.releaseNotes), percent: 0, message: '', manualDownload: MANUAL_DOWNLOAD_ONLY, manual: manualUpdateCheck }));
  autoUpdater.on('update-not-available', () => sendUpdateStatus({ status: 'none', manual: manualUpdateCheck }));
  autoUpdater.on('download-progress', (progress) => sendUpdateStatus({ status: 'downloading', percent: Math.round(progress.percent || 0), manual: manualUpdateCheck }));
  autoUpdater.on('update-downloaded', (info) => sendUpdateStatus({ status: 'downloaded', version: info.version || updateStatus.version, percent: 100, manual: manualUpdateCheck }));
  autoUpdater.on('error', (error) => reportUpdateError(error));
}

// 后台自动检查只在这些状态下发起：已有可用版本、下载中或已下载待安装时不重复打扰
function backgroundUpdateCheckAllowed() {
  return ['idle', 'none', 'error'].includes(updateStatus.status);
}

function checkForUpdates(manual = false) {
  // 没有更新器的环境（dev / 测试版）：手动检查也要给出明确反馈，而不是点了没动静
  if (!autoUpdater) {
    if (manual) sendUpdateStatus({ status: 'error', errorKind: 'check', manual: true, message: IS_TEST_BUILD ? '测试版不支持应用内更新' : '当前环境不支持应用内更新' });
    return false;
  }
  if (updateCheckInFlight) {
    // 检查进行中：手动请求把这次检查升级为手动，让进行中的结果直接反馈给用户
    if (manual) manualUpdateCheck = true;
    return true;
  }
  updateCheckInFlight = true;
  manualUpdateCheck = manual;
  lastReportedUpdateError = null;
  const done = () => { updateCheckInFlight = false; };
  autoUpdater.checkForUpdates().then(done, done);
  return true;
}

function scheduleUpdateChecks() {
  if (updateCheckTimer) clearInterval(updateCheckTimer);
  updateCheckTimer = setInterval(() => {
    if (store?.loadState()?.settings?.autoUpdate === false) return;
    if (!backgroundUpdateCheckAllowed()) return;
    checkForUpdates();
  }, UPDATE_CHECK_INTERVAL_MS);
}

function setAutoUpdateEnabled(enabled) {
  const state = store.loadState() || {};
  const saved = store.saveState(cleanState({ ...state, settings: { ...(state.settings || {}), autoUpdate: Boolean(enabled) } }));
  sendState(saved);
  refreshTray();
  if (enabled && backgroundUpdateCheckAllowed()) checkForUpdates();
}

const runtimeStatus = () => ({
  running: Boolean(pollTimer),
  checking: pollInProgress,
  startedAt: pollStartedAt,
  nextPollAt,
  // 各本机 CLI 登录的当前指纹：UI 用来给「本机激活」的账号打徽标（profile 切换后指纹即变）
  cliLive: { ...cliLiveIdentities },
});

// ── CLI 登录态：账号快照 + 自动续期 + 本机 live 指纹 ─────────────────────────
// 多账号参考 cc-switch 的「OAuth 授权中心」：每个账号把 token bundle 存进自己的加密凭据，
// 额度查询用快照里的 token 并在临期/失效时自动用 refresh_token 续期，不依赖本机 CLI
// 当前激活的是哪个 profile；本机 live 文件只在「确属同一账号」时才写回续期结果。
let cliLiveIdentities = Object.fromEntries(CLI_KINDS.map((kind) => [kind, null]));

const refreshLiveIdentities = () => {
  for (const kind of CLI_KINDS) {
    const auth = readLiveAuth(kind);
    const identity = auth && cliIdentity(kind, auth);
    cliLiveIdentities[kind] = identity ? identity.fingerprint : null;
  }
};

// CLI 登录续期成功后的统一落盘：账号快照写回加密存储；本机 live 文件仍是同一账号时同步更新
const persistCliAuthUpdate = (accountId, { kind, next, previous, source }) => {
  try {
    const state = store.loadState();
    if (!state?.accounts?.some((account) => account.id === accountId)) return;
    if (source === 'snapshot') {
      // 轮询可能并发触发同一账号续期；refresh token 轮换后，迟到的旧结果不能覆盖新快照。
      const stored = store.getSecrets(accountId);
      const raw = stored.variables?.[SNAPSHOT_KEY];
      let current = null;
      try { current = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch {}
      if (!current || authVersionMatches(kind, current, previous)) {
        // Antigravity 的 refresh_token 不轮换：防并发轮询里旧续期覆盖已落盘的更新 access_token
        const currentExp = kind === 'antigravity' ? Number(current?.expiry_date || 0) : 0;
        const nextExp = kind === 'antigravity' ? Number(next?.expiry_date || 0) : 0;
        if (kind === 'antigravity' && currentExp > 0 && nextExp > 0 && nextExp < currentExp) return;
        store.saveCredential(accountId, '', { [SNAPSHOT_KEY]: JSON.stringify(next) });
      } else if (!authVersionMatches(kind, current, next)) {
        return;
      }
    } else if (kind === 'claude' && source === 'live') {
      // Claude 跟随分支（resolveCliAuth 同账号跟随 live）：本应用续期轮换的新凭据也要
      // 同步回快照，账号离开本机后快照仍是可用的一版（magpie syncClaudeDir 同策略）。
      // 仅当快照确属同一账号（oauthAccount 一致）且仍是刷新前那版时才写，防并发互踩。
      const stored = store.getSecrets(accountId);
      const raw = stored.variables?.[SNAPSHOT_KEY];
      let current = null;
      try { current = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch {}
      if (current && claudeProfileMatches(claudeProfileOf(current), claudeProfileOf(next))
        && authVersionMatches(kind, current, previous)
        && !authVersionMatches(kind, current, next)) {
        store.saveCredential(accountId, '', { [SNAPSHOT_KEY]: JSON.stringify(next) });
      }
    } else if (kind === 'antigravity' && source === 'live') {
      // 无快照的本机 live 镜像账号：续期后的新 access_token 仅做进程内内存缓存，
      // 既不篡改桌面版私有凭据管理器，也避免每轮巡检在隔离临时目录里反复刷新
      agyAuthHelpers.cacheAntigravityLiveRefresh(previous, next);
    }
    writeLiveIfCurrent(kind, previous, next);
    refreshLiveIdentities();
  } catch (error) {
    console.error('[Quota Desk] CLI 登录态续期落盘失败', error.message);
  }
};

// CLI 专属适配账号的身份维护：镜像账号（无快照）的标识跟随本机当前登录；
// 快照账号只在标识为空时自动补齐。用户在账号编辑里改过标识（含清空，identityLocked）
// 后以用户值为准不再回填——否则清空的标识每轮轮询都会被登录邮箱「复活」。
const cliIdentityPatch = (account, kind, secrets) => {
  if (!CLI_KINDS.includes(kind)) return null;
  const resolved = resolveCliAuth(kind, secrets.variables);
  let identity = resolved && cliIdentity(kind, resolved.auth);
  if (!identity) return null;
  if (kind === 'claude' && resolved.source === 'live' && account.cliAuthSource === 'snapshot') {
    // Claude 跟随分支：本机 Claude Code 自己轮换了凭据（未经本应用续期）时，把 live 的
    // 新凭据同步进快照——否则快照留着已作废的 refresh token，账号一旦离开本机就会报失效。
    const raw = secrets.variables?.[SNAPSHOT_KEY];
    let current = null;
    try { current = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch {}
    if (current && claudeProfileMatches(claudeProfileOf(current), claudeProfileOf(resolved.auth))
      && !authVersionMatches('claude', current, resolved.auth)) {
      store.saveCredential(account.id, '', { [SNAPSHOT_KEY]: JSON.stringify(resolved.auth) });
    }
  } else if (kind === 'claude' && resolved.source === 'snapshot' && !claudeProfileOf(resolved.auth)) {
    // 旧快照升级：无身份 Profile 的 Claude 快照，若 refresh token 与本机 live 完全一致
    //（同一登录会话的铁证），就地补录 oauthAccount 身份——后续去重 / 「本机激活」比对 /
    // 跟随逻辑即可用上稳定指纹，无需用户手动重新导入。
    const live = readLiveAuth('claude');
    const liveProfile = live && claudeProfileOf(live);
    const liveRefresh = live && refreshTokenOf('claude', live);
    if (liveProfile && liveRefresh && liveRefresh === refreshTokenOf('claude', resolved.auth)) {
      const upgraded = { ...resolved.auth, [CLAUDE_PROFILE_KEY]: liveProfile };
      store.saveCredential(account.id, '', { [SNAPSHOT_KEY]: JSON.stringify(upgraded) });
      identity = cliIdentity('claude', upgraded) || identity;
    }
  }
  return {
    // 跟随 live 的快照账号仍标记为 snapshot：导入去重 / 升级逻辑按「有无快照」语义判断
    cliAuthSource: (resolved.source === 'live' && account.cliAuthSource === 'snapshot') ? 'snapshot' : resolved.source,
    cliFingerprint: identity.fingerprint,
    identity: (account.identityLocked || (resolved.source === 'snapshot' && account.identity)) ? account.identity : (identity.display || account.identity || ''),
  };
};

// ── 网络代理设置 ────────────────────────────────────────────────────────────
// 额度轮询走 net.fetch（默认会话的 Chromium 网络栈），setProxy 即对所有账号的请求生效。
// 三种模式：direct=直连、system=跟随系统代理（默认）、manual=手动指定代理规则。
const normalizeProxyRules = (value) => {
  const trimmed = String(value || '').trim();
  if (!trimmed) return '';
  // 允许 host:port 简写（补 http:// 前缀）；http(s)/socks5 标准写法与 Chromium 的
  // "scheme=host:port;..." 分协议规则原样透传
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) || trimmed.includes('=')) return trimmed;
  return `http://${trimmed}`;
};

function currentProxyConfig() {
  const settings = store?.loadState()?.settings || {};
  const mode = ['direct', 'system', 'manual'].includes(settings.proxyMode) ? settings.proxyMode : 'system';
  let config = { mode };
  if (mode === 'manual') {
    const proxyRules = normalizeProxyRules(settings.proxyUrl);
    config = proxyRules ? { proxyRules } : { mode: 'system' };
  }
  return config;
}

function applyProxySetting() {
  return session.defaultSession.setProxy(currentProxyConfig())
    .catch((error) => console.error('[Quota Desk] 应用代理设置失败', error.message));
}

// 为 agy CLI 子进程解析最终代理：manual/direct 原样透传；system 模式借 Electron 的
// resolveProxy 解析系统代理/PAC（避免纯系统代理环境下子进程直连超时）
async function resolveAgyProxyConfig() {
  const config = currentProxyConfig();
  if (config.mode !== 'system') return config;
  try {
    const resolved = await session.defaultSession.resolveProxy('https://daily-cloudcode-pa.googleapis.com/');
    return proxyConfigFromElectronResolved(resolved);
  } catch {
    return config;
  }
}

const sendState = (state) => {
  for (const window of [mainWindow, widgetWindow]) {
    if (window && !window.isDestroyed()) window.webContents.send('state:updated', { ...state, runtime: runtimeStatus() });
  }
};

const builtinLogos = {
  'kimi-subscription': './logos/kimi.png',
  zai: './logos/zai.svg',
  deepseek: './logos/deepseek.png',
  grok: './logos/grok.png',
  grokbot: './logos/grokbot.png',
  minimax: './logos/minimax.svg',
  mimo: './logos/mimo.webp',
  claude: './logos/claude.jpg',
  codex: './logos/codex.svg',
  gemini: './logos/gemini.svg',
  antigravity: './logos/antigravity.svg',
  copilot: './logos/copilot.svg',
};
// 内置厂商的默认官网；仅在厂商从未设置过官网时补齐，用户清空后不再强制回填
const builtinWebsites = {
  'kimi-subscription': 'https://www.kimi.com/',
  zai: 'https://bigmodel.cn/',
  deepseek: 'https://www.deepseek.com/',
  wlb: 'https://www.wlbclub.com/',
  grok: 'https://grok.com/',
  grokbot: 'https://x.ai/bot',
  minimax: 'https://platform.minimaxi.com',
  mimo: 'https://mimo.mi.com/platform',
  claude: 'https://claude.com/claude-code',
  codex: 'https://developers.openai.com/codex/',
  gemini: 'https://gemini.google.com/',
  antigravity: 'https://antigravity.google/',
  copilot: 'https://github.com/features/copilot',
};
// 专属适配类内置厂商（凭据来自本机 CLI / 官方接口），历史 state 里没有的加载/保存时补齐
const ensureCliProviders = (providers) => {
  const cliProviders = [
    { id: 'grok', name: 'Grok', legalName: 'xAI Grok', monogram: 'G', tone: 'slate', adapter: 'grok', logo: './logos/grok.png' },
    { id: 'grokbot', name: 'Grok Bot', legalName: 'xAI Grok Bot', monogram: 'G', tone: 'slate', adapter: 'grokbot', logo: './logos/grokbot.png' },
    { id: 'minimax', name: 'MiniMax', legalName: 'MiniMax Coding Plan', monogram: 'M', tone: 'mint', adapter: 'minimax', logo: './logos/minimax.svg' },
    // MiMo Token Plan：额度接口只认网页会话 Cookie（无 API Key 端点），账号
    // 凭据即「连接官方账号」捕获的小米账号登录，轮询与静默续期都在主进程
    { id: 'mimo', name: 'Xiaomi MiMo', legalName: 'Xiaomi MiMo Token Plan', monogram: 'M', tone: 'coral', adapter: 'mimo', logo: './logos/mimo.webp' },
    { id: 'claude', name: 'Claude', legalName: 'Claude Code', monogram: 'C', tone: 'coral', adapter: 'claude', logo: './logos/claude.jpg' },
    { id: 'codex', name: 'Codex', legalName: 'OpenAI Codex', monogram: 'O', tone: 'mint', adapter: 'codex', logo: './logos/codex.svg' },
    { id: 'gemini', name: 'Gemini', legalName: 'Gemini CLI', monogram: 'G', tone: 'sky', adapter: 'gemini', logo: './logos/gemini.svg' },
    // Antigravity：Gemini CLI 的官方继任者，额度是「池 × 周期」双层（Gemini / Claude&GPT 池）
    { id: 'antigravity', name: 'Antigravity', legalName: 'Google Antigravity', monogram: 'A', tone: 'sky', adapter: 'antigravity', logo: './logos/antigravity.svg' },
    { id: 'kimi-subscription', name: 'Kimi 订阅', legalName: 'Kimi for Coding 订阅', monogram: 'K', tone: 'sky', adapter: 'kimi', logo: './logos/kimi.png' },
    { id: 'copilot', name: 'GitHub Copilot', legalName: 'GitHub Copilot 订阅', monogram: 'G', tone: 'slate', adapter: 'copilot', logo: './logos/copilot.svg' },
  ];
  const existing = new Set(providers.map((item) => item.id));
  const additions = cliProviders
    .filter((item) => !existing.has(item.id))
    .map((item) => ({ ...item, website: builtinWebsites[item.id], requestConfig: builtinConfigs[item.id] }));
  return additions.length ? [...providers, ...additions] : providers;
};
const migrateProvider = (provider) => {
  if (!provider) return provider;
  // 旧版 logo 引用（含已删除的 png/旧文件名）视为 legacy，重新指向当前内置图标
  const legacyLogo = !provider.logo || /^https?:\/\//i.test(provider.logo) || /\.\/logos\/(kimi\.(png|svg)|zai\.svg|zhipu\.svg|deepseek\.(png|svg)|grok\.svg|anthropic\.svg|openai\.svg|claude\.(png|svg)|mimo\.(svg|webp))$/i.test(provider.logo);
  const logo = legacyLogo && builtinLogos[provider.id] ? builtinLogos[provider.id] : provider.logo;
  const builtinConfig = builtinConfigs[provider.id];
  const needsWlbMigration = provider.id === 'wlb' && builtinConfig?.builtinMigration && provider.requestConfig?.builtinMigration !== builtinConfig.builtinMigration;
  const builtin = !provider.requestConfig?.adapterMode || needsWlbMigration ? builtinConfig : null;
  const seededVariables = !builtin && builtinConfig?.adapterMode === 'script' && !provider.requestConfig?.variables?.some((item) => item.key === 'endpoint')
    ? { ...provider, requestConfig: { ...provider.requestConfig, variables: builtinConfig.variables } }
    : provider;
  // Antigravity 浪费统计改版：池的 7 天额度本质上也是周期额度，参与浪费统计。
  // 旧内置预设写死的 wasteWindows: []（当时编辑表单没有可勾选的周期窗口，不可能是
  // 用户手选）一次性撤销，回落自动判定（配置窗口 ∪ 账号实际出现的 7 天池，含动态特例池）。
  // wasteWindowsAuto 标记撤销已做过：用户此后在表单里显式保存的选择（含全不勾）不再被回滚
  const agyWasteAuto = provider.id === 'antigravity'
    ? (() => {
      const config = seededVariables.requestConfig || {};
      const legacyEmpty = !config.wasteWindowsAuto && Array.isArray(config.wasteWindows) && !config.wasteWindows.length;
      const next = legacyEmpty ? (({ wasteWindows, ...rest }) => rest)(config) : config;
      return next.wasteWindowsAuto ? seededVariables
        : { ...seededVariables, requestConfig: { ...next, wasteWindowsAuto: true } };
    })()
    : seededVariables;
  // Kimi 双登录改造：给存量 kimi-subscription 渠道补上 API Key 用量端点
  // （API Key 表单的默认接口地址 + cc-switch 导入的域名匹配）
  const kimiEndpointSeeded = provider.id === 'kimi-subscription' && builtinConfig?.endpoint && agyWasteAuto.requestConfig?.endpoint !== builtinConfig.endpoint
    ? { ...agyWasteAuto, requestConfig: { ...agyWasteAuto.requestConfig, endpoint: builtinConfig.endpoint } }
    : agyWasteAuto;
  // MiMo 窗口改版：存量 state 的 requestConfig.windows 还是旧的 ['mimo_plan'] 时，
  // 刷新为内置的周期窗口（包月 monthly「1个月」/ 包年 yearly「1年」）；旧配置的
  // wasteWindows 是空数组（当时明确不做浪费统计），一并刷新为内置预设参与浪费统计
  const mimoWindowsStale = provider.id === 'mimo' && Array.isArray(provider.requestConfig?.windows) && provider.requestConfig.windows.includes('mimo_plan');
  const refreshedWindows = mimoWindowsStale && builtinConfig?.windows
    ? {
        ...kimiEndpointSeeded,
        requestConfig: {
          ...kimiEndpointSeeded.requestConfig,
          windows: builtinConfig.windows,
          ...(Array.isArray(kimiEndpointSeeded.requestConfig?.wasteWindows) && !kimiEndpointSeeded.requestConfig.wasteWindows.length
            ? { wasteWindows: builtinConfig.wasteWindows }
            : {}),
        },
      }
    : kimiEndpointSeeded;
  const mimoEndpointSeeded = provider.id === 'mimo' && builtinConfig?.endpoint
    && ['https://platform.xiaomimimo.com', 'https://platform.xiaomimimo.com/'].includes(refreshedWindows.requestConfig?.endpoint)
    ? { ...refreshedWindows, requestConfig: { ...refreshedWindows.requestConfig, endpoint: builtinConfig.endpoint } }
    : refreshedWindows;
  const website = provider.website === undefined || (provider.id === 'mimo' && provider.website === 'https://platform.xiaomimimo.com')
    ? (builtinWebsites[provider.id] ?? '')
    : provider.website;
  const migrated = builtin ? { ...provider, website, baseUrl: undefined, domain: undefined, requestConfig: builtin, logo } : { ...mimoEndpointSeeded, website, baseUrl: undefined, domain: undefined, logo };
  // 浪费统计预设补齐：存量 state 的 requestConfig 还没有 wasteWindows 字段时用内置预设
  //（内置渠道没预设 wasteWindows 的——如 Antigravity 的池窗口动态出现——保持自动判定）；
  // 用户手动设置过（包括空数组 = 明确不做浪费统计）则保留不动
  const seededWaste = builtinConfig && Array.isArray(builtinConfig.wasteWindows) && migrated.requestConfig && !Array.isArray(migrated.requestConfig.wasteWindows)
    ? { ...migrated, requestConfig: { ...migrated.requestConfig, wasteWindows: builtinConfig.wasteWindows } }
    : migrated;
  // API 厂商的官方账号登录只是增强能力，不能替代基础 API Key。同步修正旧 state
  // 中曾被保存为 optional 的系统 apiKey 变量，避免绕过 renderer 时创建空凭据账号。
  const requiredApiKey = builtinConfig?.adapterMode === 'script' && Array.isArray(seededWaste.requestConfig?.variables)
    ? {
      ...seededWaste,
      requestConfig: {
        ...seededWaste.requestConfig,
        variables: seededWaste.requestConfig.variables.map((variable) => variable?.system && variable.key === 'apiKey'
          ? { ...variable, required: true }
          : variable),
      },
    }
    : seededWaste;
  if (provider.id === 'wlb') return { ...requiredApiKey, name: 'wlbclub', legalName: 'wlbclub', monogram: 'W' };
  return requiredApiKey;
};

const migrateAccount = (account) => {
  if (!account) return account;
  // 停用字段规范化：只有显式 disabled:true 才算停用（脏值一律视为启用中），停用时间缺失补 null
  const { baseUrl, disabled, disabledAt, ...rest } = account;
  const normalized = disabled === true ? { ...rest, disabled: true, disabledAt: disabledAt || null } : rest;
  // wlbclub 上线 1 天限额：已显式选择过窗口的 wlb 账号自动补上 daily；没选过窗口的账号不做过滤，本来就会显示
  if (normalized.providerId === 'wlb' && Array.isArray(normalized.windowKeys) && normalized.windowKeys.length && !normalized.windowKeys.includes('daily')) {
    return { ...normalized, windowKeys: [...normalized.windowKeys, 'daily'] };
  }
  // MiMo 额度窗口从单一 Credits 改为按套餐周期出窗口（包月 → monthly「1个月」，包年 →
  // yearly「1年」）：已显式选过窗口的存量账号把 mimo_plan 换成两个新键，巡检出哪个显示哪个
  if (normalized.providerId === 'mimo' && Array.isArray(normalized.windowKeys) && normalized.windowKeys.includes('mimo_plan')) {
    return { ...normalized, windowKeys: [...normalized.windowKeys.filter((key) => key !== 'mimo_plan'), 'monthly', 'yearly'] };
  }
  return normalized;
};

// 下线的渠道在迁移时一并丢弃：kimi 的独立 API Key 渠道已下线
// （订阅统一走 kimi-subscription 扫码登录，避免同一厂商出现两个入口）。
// mimo 曾因无适配接口下线，现以官方账号 Cookie 适配重新上架，不在丢弃列表。
const dropProviderIds = new Set(['kimi']);
const migrateState = (state) => state ? {
  ...state,
  accounts: (state.accounts || []).map(migrateAccount).filter((account) => !dropProviderIds.has(account.providerId)),
  providers: ensureCliProviders((state.providers || []).map(migrateProvider).filter((provider) => !dropProviderIds.has(provider.id))),
} : state;

const cleanState = (state) => ({
  accounts: (state?.accounts || []).map(({ credential, baseUrl, ...account }) => account).filter((account) => !dropProviderIds.has(account.providerId)),
  providers: ensureCliProviders((state?.providers || []).map(({ baseUrl, domain, ...provider }) => migrateProvider(provider)).filter((provider) => !dropProviderIds.has(provider.id))),
  settings: state?.settings || {},
  lastSync: state?.lastSync || new Date().toISOString(),
});

// ── 厂商官方账号用量 ──────────────────────────────────────────────────────
// API Key 仍负责日常余额轮询；官方用量只作为可选增强，用于读取厂商侧的
// 账号级历史用量。每家厂商一个 PROVIDER_USAGE_CONFIGS 配置：
// - browser-token（DeepSeek）：网页登录窗口捕获 userToken + Cookie，令牌持久化并支持失效恢复
// - browser-cookie（MiniMax）：网页登录窗口捕获控制台 Cookie，账单探针验证会话
// - api-key（Z.ai）：复用账号已保存的 API Key 直接查询，无需登录窗口
// - cli-oauth（Codex）：复用本机 CLI 的 ChatGPT 登录快照，过期自动续期
// 网页登录窗口使用非 persist 分区，凭据不会写进 Chromium 的磁盘目录；只把恢复
// 所需的 Cookie/token 写入 safeStorage，且永远不进入公开 state 或 renderer。
const providerUsagePartitionBase = (accountId) => `quota-desk-usage-${crypto.createHash('sha256').update(String(accountId)).digest('hex').slice(0, 20)}`;
// A flow-specific, memory-only partition prevents an older login flow's cleanup from
// erasing cookies/localStorage belonging to a replacement login or an active query.
const providerUsagePartition = (accountId) => `${providerUsagePartitionBase(accountId)}-${crypto.randomBytes(8).toString('hex')}`;
const legacyProviderUsagePartition = (accountId) => `persist:${providerUsagePartitionBase(accountId)}`;
const providerUsageEpoch = (accountId) => Number(providerUsageEpochs.get(accountId) || 0);
const bumpProviderUsageEpoch = (accountId) => {
  const next = providerUsageEpoch(accountId) + 1;
  providerUsageEpochs.set(accountId, next);
  return next;
};
const providerUsageCancelledError = () => Object.assign(new Error('官方账号用量操作已取消'), { code: 'USAGE_DISCONNECTED' });
const assertProviderUsageEpoch = (accountId, epoch) => {
  if (providerUsageEpoch(accountId) !== epoch) throw providerUsageCancelledError();
};

const rememberProviderUsageRequest = (accountId, controller) => {
  const controllers = providerUsageRequests.get(accountId) || new Set();
  controllers.add(controller);
  providerUsageRequests.set(accountId, controllers);
  return () => {
    controllers.delete(controller);
    if (controllers.size === 0) providerUsageRequests.delete(accountId);
  };
};

const abortProviderUsageRequests = (accountId) => {
  for (const controller of providerUsageRequests.get(accountId) || []) controller.abort();
  providerUsageRequests.delete(accountId);
};

const isDeepSeekCookieDomain = (value) => {
  const domain = String(value || '').toLowerCase().replace(/^\./, '');
  return domain === 'deepseek.com' || domain.endsWith('.deepseek.com');
};
const serializeUsageCookies = (cookies, isCookieDomain) => (Array.isArray(cookies) ? cookies : [])
  .filter((cookie) => isCookieDomain(cookie?.domain) && cookie?.name && typeof cookie?.value === 'string')
  .slice(0, 80)
  .map((cookie) => ({
    name: String(cookie.name).slice(0, 256),
    value: String(cookie.value).slice(0, 16 * 1024),
    domain: String(cookie.domain).slice(0, 256),
    path: String(cookie.path || '/').startsWith('/') ? String(cookie.path || '/').slice(0, 1024) : '/',
    secure: cookie.secure !== false,
    httpOnly: Boolean(cookie.httpOnly),
    hostOnly: Boolean(cookie.hostOnly),
    ...(Number.isFinite(Number(cookie.expirationDate)) ? { expirationDate: Number(cookie.expirationDate) } : {}),
    ...(['unspecified', 'no_restriction', 'lax', 'strict'].includes(cookie.sameSite) ? { sameSite: cookie.sameSite } : {}),
  }));

const readUsageCookies = async (usageSession, isCookieDomain) => serializeUsageCookies(await usageSession.cookies.get({}), isCookieDomain);
const restoreUsageCookies = async (usageSession, cookies, isCookieDomain) => {
  for (const cookie of serializeUsageCookies(cookies, isCookieDomain)) {
    if (cookie.expirationDate && cookie.expirationDate <= Date.now() / 1000) continue;
    const hostname = cookie.domain.replace(/^\./, '');
    const details = {
      url: `https://${hostname}${cookie.path}`,
      name: cookie.name,
      value: cookie.value,
      path: cookie.path,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      ...(cookie.hostOnly ? {} : { domain: cookie.domain }),
      ...(cookie.expirationDate ? { expirationDate: cookie.expirationDate } : {}),
      ...(cookie.sameSite && cookie.sameSite !== 'unspecified' ? { sameSite: cookie.sameSite } : {}),
    };
    await usageSession.cookies.set(details);
  }
};

const readProviderUsageAuth = (accountId) => {
  const raw = store.getSecrets(accountId).variables?.[PROVIDER_USAGE_AUTH_KEY];
  try {
    const auth = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const flow = PROVIDER_USAGE_CONFIGS[auth?.provider]?.browser;
    if (!flow) return null;
    const token = flow.requiresToken ? normalizeDeepSeekUserToken(auth?.token) : null;
    if (flow.requiresToken && !token) return null;
    const cookies = serializeUsageCookies(auth.cookies, flow.isCookieDomain);
    if (!flow.requiresToken && !cookies.length) return null;
    return { ...auth, token, cookies };
  } catch { return null; }
};

const saveProviderUsageAuth = (accountId, config, token, connectedAt = new Date().toISOString(), cookies = []) => {
  const auth = { version: 2, provider: config.id, mode: 'official-account', token: token || null, cookies: serializeUsageCookies(cookies, config.browser.isCookieDomain), connectedAt, updatedAt: new Date().toISOString() };
  store.saveCredential(accountId, '', { [PROVIDER_USAGE_AUTH_KEY]: JSON.stringify(auth) });
  return auth;
};

const withAccountUsageConnection = (accountId, updater) => {
  const current = migrateState(store.loadState());
  if (!current) throw new Error('桌面状态尚未初始化');
  let found = false;
  const accounts = (current.accounts || []).map((account) => {
    if (account.id !== accountId) return account;
    found = true;
    return updater(account);
  });
  if (!found) throw new Error('找不到要连接的账号');
  const saved = store.saveState(cleanState({ ...current, accounts }));
  sendState(saved);
  return saved;
};

const markProviderUsageConnected = (accountId, config, connectedAt, incrementRevision = true) => withAccountUsageConnection(accountId, (account) => {
  const previous = account.usageConnection || {};
  return {
    ...account,
    usageConnection: {
      provider: config.id,
      mode: 'official-account',
      status: 'connected',
      connectedAt: connectedAt || previous.connectedAt || new Date().toISOString(),
      checkedAt: new Date().toISOString(),
      lastError: null,
      revision: Number(previous.revision || 0) + (incrementRevision ? 1 : 0),
    },
  };
});

const markProviderUsageExpired = (accountId, config, message = '') => withAccountUsageConnection(accountId, (account) => {
  const previous = account.usageConnection || {};
  return {
    ...account,
    usageConnection: {
      provider: config.id,
      mode: 'official-account',
      status: 'reauth_required',
      connectedAt: previous.connectedAt || null,
      checkedAt: new Date().toISOString(),
      lastError: message || config.expiredMessage,
      revision: Number(previous.revision || 0),
    },
  };
});

const clearProviderUsageCache = (accountId) => {
  for (const key of providerUsageCache.keys()) if (key.startsWith(`${accountId}:`)) providerUsageCache.delete(key);
};

const rememberProviderUsageWindow = (accountId, window) => {
  const windows = providerUsageWindows.get(accountId) || new Set();
  windows.add(window);
  providerUsageWindows.set(accountId, windows);
  window.once('closed', () => {
    windows.delete(window);
    if (windows.size === 0) providerUsageWindows.delete(accountId);
  });
};

const rememberProviderUsageSession = (accountId, usageSession) => {
  const sessions = providerUsageSessions.get(accountId) || new Set();
  sessions.add(usageSession);
  providerUsageSessions.set(accountId, sessions);
  return () => {
    sessions.delete(usageSession);
    if (sessions.size === 0) providerUsageSessions.delete(accountId);
  };
};

const closeProviderUsageWindows = (accountId) => {
  for (const window of [...(providerUsageWindows.get(accountId) || [])]) {
    if (!window.isDestroyed()) window.destroy();
  }
  providerUsageWindows.delete(accountId);
};

const clearProviderUsageBrowserStorage = async (accountId, targetSession = null) => {
  const sessions = targetSession ? [targetSession] : [...(providerUsageSessions.get(accountId) || [])];
  const results = await Promise.all(sessions.map(async (usageSession) => {
    try {
      await Promise.all([usageSession.clearStorageData(), usageSession.clearCache()]);
      return true;
    } catch (error) {
      console.error('[Quota Desk] failed to clear in-memory provider login storage', error?.message || error);
      return false;
    }
  }));
  return results.every(Boolean);
};

const clearProviderUsageSession = async (accountId) => {
  closeProviderUsageWindows(accountId);
  clearProviderUsageCache(accountId);
  await clearProviderUsageBrowserStorage(accountId);
};

const scrubLegacyProviderUsagePartitions = async () => {
  const accountIds = (migrateState(store.loadState())?.accounts || []).map((account) => account.id);
  await Promise.all(accountIds.map(async (accountId) => {
    const legacySession = session.fromPartition(legacyProviderUsagePartition(accountId));
    try { await Promise.all([legacySession.clearStorageData(), legacySession.clearCache()]); }
    catch (error) { console.warn('[Quota Desk] failed to scrub legacy DeepSeek login storage', error?.message || error); }
  }));
};

const deleteAccountLocalData = async (accountId) => {
  bumpProviderUsageEpoch(accountId);
  abortProviderUsageRequests(accountId);
  closeProviderUsageWindows(accountId);
  clearProviderUsageCache(accountId);
  mimoRenewalAttempts.delete(accountId);
  // The auxiliary session is memory-only. Always remove the encrypted credential even
  // if Chromium cannot eagerly release its in-process cache.
  await clearProviderUsageSession(accountId);
  store.deleteCredential(accountId);
  return true;
};

const providerUsageDateRange = (config, days) => {
  const maxDays = Number.isInteger(config?.maxDays) ? config.maxDays : 365;
  const count = Math.min(maxDays, Math.max(7, Math.round(Number(days) || 180)));
  const offset = Number.isInteger(config.timezoneOffsetSec) ? config.timezoneOffsetSec : 8 * 60 * 60;
  const shiftedNow = new Date(Date.now() + offset * 1000);
  const endOrdinal = Date.UTC(shiftedNow.getUTCFullYear(), shiftedNow.getUTCMonth(), shiftedNow.getUTCDate());
  const startOrdinal = endOrdinal - (count - 1) * 24 * 60 * 60 * 1000;
  return {
    days: count,
    startDate: new Date(startOrdinal).toISOString().slice(0, 10),
    endDate: new Date(endOrdinal).toISOString().slice(0, 10),
  };
};

const readDeepSeekTokenFromWindow = async (window) => {
  if (!window || window.isDestroyed()) return '';
  try {
    const currentUrl = new URL(window.webContents.getURL());
    if (currentUrl.origin !== DEEPSEEK_PLATFORM_ORIGIN) return '';
    const raw = await window.webContents.executeJavaScript(`(() => {
      for (const storage of [window.localStorage, window.sessionStorage]) {
        const value = storage.getItem('userToken');
        if (value) return value;
      }
      return '';
    })()`, true);
    return normalizeDeepSeekUserToken(raw);
  } catch { return ''; }
};

// 各厂商官方用量能力配置。browser-token 走登录窗口；api-key 直接复用账号凭据。
const PROVIDER_USAGE_CONFIGS = {
  deepseek: {
    id: 'deepseek',
    mode: 'browser-token',
    timezoneOffsetSec: DEEPSEEK_TIMEZONE_OFFSET_SEC,
    missingAuthMessage: '尚未连接 DeepSeek 官方账号',
    expiredMessage: 'DeepSeek 官方账号登录已过期，请重新连接',
    browser: {
      loginUrl: DEEPSEEK_USAGE_URL,
      loginTitle: '连接 DeepSeek 官方账号',
      isAllowedLoginUrl: isAllowedDeepSeekLoginUrl,
      isCookieDomain: isDeepSeekCookieDomain,
      requiresToken: true,
      readCredential: readDeepSeekTokenFromWindow,
      validate: (auth, sessionFetch, signal) => fetchDeepSeekSummary(auth.token, sessionFetch, { timeoutMs: 15_000, signal }),
      fetchUsage: (auth, sessionFetch, options) => fetchDeepSeekUsage(auth.token, sessionFetch, options),
    },
  },
  zai: {
    id: 'zai',
    mode: 'api-key',
    maxDays: 365, // 逐日总量走 credit-usage/activity（近一年），逐模型拆分由 model-usage 补充近 60 天
    timezoneOffsetSec: ZAI_USAGE_TIMEZONE_OFFSET_SEC,
    missingAuthMessage: '尚未连接 Z.ai 官方用量',
    expiredMessage: 'Z.ai API Key 无效或已过期，请更新凭据后重新连接',
    readApiKey: (accountId) => {
      const secrets = store.getSecrets(accountId);
      const apiKey = normalizeZaiApiKey(secrets.variables?.apiKey || secrets.credential);
      if (!apiKey) {
        const error = new Error('账号凭据中没有 Z.ai API Key，请先在账号设置中填写');
        error.code = 'AUTH_MISSING';
        throw error;
      }
      return apiKey;
    },
    buildUsageOptions: (account, provider) => ({
      origin: normalizeZaiOrigin(account?.variables?.endpoint || account?.endpoint || provider?.requestConfig?.endpoint || ''),
    }),
    validateApiKey: (apiKey, sessionFetch, usageOptions) => fetchZaiPlanSummary(apiKey, sessionFetch, { origin: usageOptions.origin, timeoutMs: 15_000 }),
    fetchUsage: (apiKey, sessionFetch, usageOptions) => fetchZaiUsage(apiKey, sessionFetch, usageOptions),
  },
  codex: {
    id: 'codex',
    mode: 'cli-oauth',
    // token-activity 的桶日期是服务端本地日历日（UTC 口径），不做时区平移
    timezoneOffsetSec: 0,
    missingAuthMessage: '尚未连接 Codex 官方用量',
    expiredMessage: 'Codex 本机登录已失效，请运行一次 Codex CLI 或重新导入登录快照',
  },
  minimax: {
    id: 'minimax',
    mode: 'browser-cookie',
    timezoneOffsetSec: 8 * 60 * 60,
    missingAuthMessage: '尚未连接 MiniMax 官方账号',
    expiredMessage: 'MiniMax 官方账号登录已过期，请重新连接',
    browser: {
      loginUrl: 'https://platform.minimaxi.com/user-center/payment/coding-plan?cycle_type=3',
      loginTitle: '连接 MiniMax 官方账号',
      isAllowedLoginUrl: isAllowedMinimaxLoginUrl,
      isCookieDomain: isMinimaxCookieDomain,
      requiresToken: false,
      readCredential: null,
      validate: (_auth, sessionFetch, signal) => probeMinimaxSession(sessionFetch, { timeoutMs: 15_000, signal }),
      fetchUsage: (_auth, sessionFetch, options) => fetchMinimaxUsage(sessionFetch, options),
    },
  },
  // MiMo Token Plan 的官方账号登录不只是历史用量增强——额度轮询本身也依赖这
  // 份 Cookie 快照（MiMo 没有 API Key 额度端点）。登录走小米通行证 SSO：
  // 控制台页 → genLoginUrl → account.xiaomi.com；会话 Cookie 24 小时过期后，
  // 隐藏窗口重放同一链路，通行证 Cookie（passToken 等）仍在即可静默换发，
  // 无需用户再登录（pollState 里的 recoverBrowserUsageAuth 兜底）。
  mimo: {
    id: 'mimo',
    mode: 'browser-cookie',
    timezoneOffsetSec: 8 * 60 * 60,
    missingAuthMessage: '尚未连接 MiMo 官方账号',
    expiredMessage: 'MiMo 官方账号登录已失效，请重新连接',
    browser: {
      loginUrl: MIMO_CONSOLE_URL,
      loginTitle: '连接 MiMo 官方账号',
      isAllowedLoginUrl: isAllowedMimoLoginUrl,
      isCookieDomain: isMimoCookieDomain,
      requiresToken: false,
      readCredential: null,
      validate: (_auth, sessionFetch, signal) => probeMimoSession(sessionFetch, { timeoutMs: 15_000, signal }),
      fetchUsage: (_auth, sessionFetch, options) => fetchMimoUsage(sessionFetch, options),
    },
  },
};

const captureBrowserUsageLogin = async (config, { accountId, interactive, timeoutMs = 0, cookies = [], signal = null }) => {
  const flow = config.browser;
  const partition = providerUsagePartition(accountId);
  const usageSession = session.fromPartition(partition);
  const forgetSession = rememberProviderUsageSession(accountId, usageSession);
  const validationController = new AbortController();
  try {
    if (signal?.aborted) return null;
    await clearProviderUsageBrowserStorage(accountId, usageSession);
    if (signal?.aborted) return null;
    await usageSession.setProxy(currentProxyConfig());
    if (signal?.aborted) return null;
    await restoreUsageCookies(usageSession, cookies, flow.isCookieDomain);
    if (signal?.aborted) return null;
    usageSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    usageSession.setPermissionCheckHandler(() => false);
    return await new Promise((resolve, reject) => {
      const loginWindow = new BrowserWindow({
        width: 460,
        height: 650,
        minWidth: 400,
        minHeight: 520,
        show: false,
        parent: interactive ? mainWindow : undefined,
        modal: Boolean(interactive && mainWindow),
        autoHideMenuBar: true,
        title: flow.loginTitle,
        backgroundColor: themeColors(savedTheme()).main,
        webPreferences: { partition, contextIsolation: true, nodeIntegration: false, sandbox: true },
      });
      rememberProviderUsageWindow(accountId, loginWindow);
      let settled = false;
      let validating = false;
      let lastRejectedCredential = '';
      let lastAttemptedCredential = '';
      let lastAttemptedAt = 0;
      let timer = null;
      let loadTimer = null;
      let interval = null;
      let navigationId = 0;
      const finish = (result, error = null) => {
        if (settled) return;
        settled = true;
        validationController.abort();
        signal?.removeEventListener('abort', onCancel);
        if (timer) clearTimeout(timer);
        if (loadTimer) clearTimeout(loadTimer);
        if (interval) clearInterval(interval);
        if (!loginWindow.isDestroyed()) loginWindow.destroy();
        if (error) reject(error);
        else resolve(result);
      };
      const onCancel = () => finish(null);
      const failLoad = (detail) => {
        const reason = String(detail || '未知错误').replace(/^Error:\s*/i, '').slice(0, 200);
        const error = new Error(`登录页加载失败：${reason}，请检查网络或代理后重试`);
        error.code = 'LOGIN_LOAD_FAILED';
        finish(null, error);
      };
      const loadLoginUrl = (url) => {
        const currentNavigation = ++navigationId;
        loginWindow.loadURL(url).catch((error) => {
          if (currentNavigation === navigationId) failLoad(error?.message || error);
        });
      };
      signal?.addEventListener('abort', onCancel, { once: true });
      const inspect = async () => {
        if (settled || validating || loginWindow.isDestroyed()) return;
        const credential = flow.requiresToken ? await flow.readCredential(loginWindow) : '';
        const now = Date.now();
        if (flow.requiresToken && (!credential || credential === lastRejectedCredential)) return;
        if (credential === lastAttemptedCredential && now - lastAttemptedAt < 3_000) return;
        // cookie 模式没有本地凭据可比对，按时间节流，避免登录过程中反复打验证接口
        if (!flow.requiresToken && now - lastAttemptedAt < 5_000) return;
        lastAttemptedCredential = credential;
        lastAttemptedAt = now;
        validating = true;
        try {
          // A successful validation proves the captured credential without making
          // history requests every time the inspection interval fires.
          await flow.validate({ token: credential }, (url, init) => usageSession.fetch(url, init), validationController.signal);
          let capturedCookies = [];
          try { capturedCookies = await readUsageCookies(usageSession, flow.isCookieDomain); } catch {}
          finish({ token: credential || null, cookies: capturedCookies, validatedAt: new Date().toISOString() });
        } catch (error) {
          if (error?.code === 'AUTH_EXPIRED' || error?.code === 'AUTH_MISSING') lastRejectedCredential = credential;
        } finally { validating = false; }
      };
      loginWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (flow.isAllowedLoginUrl(url)) loadLoginUrl(url);
        return { action: 'deny' };
      });
      for (const eventName of ['will-navigate', 'will-redirect']) {
        loginWindow.webContents.on(eventName, (event, url) => {
          if (!flow.isAllowedLoginUrl(url)) event.preventDefault();
        });
      }
      loginWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
        if (isMainFrame && errorCode !== -3) failLoad(errorDescription);
      });
      loginWindow.webContents.on('did-finish-load', () => {
        if (loadTimer) clearTimeout(loadTimer);
        loadTimer = null;
        inspect();
      });
      loginWindow.webContents.on('did-navigate-in-page', inspect);
      loginWindow.on('closed', () => finish(null));
      if (interactive) {
        loginWindow.show();
        loginWindow.focus();
        loadTimer = setTimeout(() => failLoad('页面加载超时'), 30_000);
      }
      interval = setInterval(inspect, 900);
      if (timeoutMs > 0) timer = setTimeout(() => finish(null), timeoutMs);
      loadLoginUrl(flow.loginUrl);
    });
  } finally {
    validationController.abort();
    // The browser partition is memory-only, but clear it immediately as well. Only the
    // cookies captured above survive, encrypted inside providerUsageAuth.
    await clearProviderUsageBrowserStorage(accountId, usageSession);
    forgetSession();
  }
};

const connectBrowserUsage = async (config, accountId) => {
  const existing = providerUsageLoginFlows.get(accountId);
  const currentEpoch = providerUsageEpoch(accountId);
  if (existing?.epoch === currentEpoch) return existing.flow;
  const epoch = bumpProviderUsageEpoch(accountId);
  abortProviderUsageRequests(accountId);
  closeProviderUsageWindows(accountId);
  const previous = readProviderUsageAuth(accountId);
  const flow = (async () => {
    const result = await captureBrowserUsageLogin(config, { accountId, interactive: true, cookies: previous?.cookies });
    if (!result) return { cancelled: true };
    assertProviderUsageEpoch(accountId, epoch);
    let auth = null;
    try {
      auth = saveProviderUsageAuth(accountId, config, result.token, previous?.connectedAt, result.cookies);
      clearProviderUsageCache(accountId);
      const state = markProviderUsageConnected(accountId, config, auth.connectedAt, true);
      return { cancelled: false, connection: state.accounts.find((item) => item.id === accountId)?.usageConnection, state: { ...state, runtime: runtimeStatus() } };
    } catch (error) {
      // The account may have been deleted while its modal login was completing.
      if (auth) {
        try { store.deleteSecretVariable(accountId, PROVIDER_USAGE_AUTH_KEY); } catch {}
        await clearProviderUsageSession(accountId).catch(() => {});
      }
      throw error;
    }
  })();
  const entry = { epoch, flow };
  providerUsageLoginFlows.set(accountId, entry);
  try { return await flow; }
  finally { if (providerUsageLoginFlows.get(accountId) === entry) providerUsageLoginFlows.delete(accountId); }
};

// api-key 模式（Z.ai）：不弹登录窗口，直接用账号已保存的凭据验证一次即连接
const connectApiKeyUsage = async (accountId, account, provider) => {
  const config = PROVIDER_USAGE_CONFIGS[account.providerId];
  const existing = providerUsageLoginFlows.get(accountId);
  const currentEpoch = providerUsageEpoch(accountId);
  if (existing?.epoch === currentEpoch) return existing.flow;
  const epoch = bumpProviderUsageEpoch(accountId);
  abortProviderUsageRequests(accountId);
  closeProviderUsageWindows(accountId);
  const flow = (async () => {
    assertProviderUsageEpoch(accountId, epoch);
    const credential = config.readApiKey(accountId);
    const usageOptions = config.buildUsageOptions ? config.buildUsageOptions(account, provider) : {};
    await withProviderUsageFetchSession(accountId, (sessionFetch) => config.validateApiKey(credential, sessionFetch, usageOptions));
    assertProviderUsageEpoch(accountId, epoch);
    clearProviderUsageCache(accountId);
    const state = markProviderUsageConnected(accountId, config, account.usageConnection?.connectedAt || new Date().toISOString(), true);
    return { cancelled: false, connection: state.accounts.find((item) => item.id === accountId)?.usageConnection, state: { ...state, runtime: runtimeStatus() } };
  })();
  const entry = { epoch, flow };
  providerUsageLoginFlows.set(accountId, entry);
  try { return await flow; }
  finally { if (providerUsageLoginFlows.get(accountId) === entry) providerUsageLoginFlows.delete(accountId); }
};

const connectProviderUsage = async (accountId) => {
  const state = migrateState(store.loadState());
  const account = (state?.accounts || []).find((item) => item.id === accountId);
  if (!account) throw new Error('找不到要连接的账号');
  const config = PROVIDER_USAGE_CONFIGS[account.providerId];
  if (!config) throw new Error('该厂商暂不支持官方账号登录');
  const provider = (state?.providers || []).find((item) => item.id === account.providerId);
  if (config.mode === 'api-key') return connectApiKeyUsage(accountId, account, provider);
  if (config.mode === 'cli-oauth') return connectCliUsage(accountId, account);
  return connectBrowserUsage(config, accountId);
};

const recoverBrowserUsageAuth = async (config, accountId, epoch) => {
  const existing = providerUsageRecoveryFlows.get(accountId);
  if (existing?.epoch === epoch) return existing.flow;
  const flow = (async () => {
    assertProviderUsageEpoch(accountId, epoch);
    const previous = readProviderUsageAuth(accountId);
    const result = await captureBrowserUsageLogin(config, { accountId, interactive: false, timeoutMs: 15_000, cookies: previous?.cookies });
    if (!result) return null;
    assertProviderUsageEpoch(accountId, epoch);
    let auth = null;
    try {
      auth = saveProviderUsageAuth(accountId, config, result.token, previous?.connectedAt, result.cookies);
      clearProviderUsageCache(accountId);
      markProviderUsageConnected(accountId, config, auth.connectedAt, true);
      return auth;
    } catch (error) {
      if (auth) {
        try { store.deleteSecretVariable(accountId, PROVIDER_USAGE_AUTH_KEY); } catch {}
        await clearProviderUsageSession(accountId).catch(() => {});
      }
      throw error;
    }
  })();
  const entry = { epoch, flow };
  providerUsageRecoveryFlows.set(accountId, entry);
  try { return await flow; }
  finally { if (providerUsageRecoveryFlows.get(accountId) === entry) providerUsageRecoveryFlows.delete(accountId); }
};

// 免登录模式（api-key 等）共用的内存会话请求通道：隔离浏览器存储、走系统代理
const withProviderUsageFetchSession = async (accountId, fn) => {
  const partition = providerUsagePartition(accountId);
  const usageSession = session.fromPartition(partition);
  const forgetSession = rememberProviderUsageSession(accountId, usageSession);
  try {
    await clearProviderUsageBrowserStorage(accountId, usageSession);
    await usageSession.setProxy(currentProxyConfig());
    return await fn((url, init) => usageSession.fetch(url, init));
  } finally {
    await clearProviderUsageBrowserStorage(accountId, usageSession);
    forgetSession();
  }
};

const queryBrowserUsageData = async (config, accountId, epoch, range, timeoutMs, signal) => {
  let auth = readProviderUsageAuth(accountId);
  if (!auth) {
    const currentAccount = migrateState(store.loadState())?.accounts?.find((item) => item.id === accountId);
    if (currentAccount?.usageConnection && providerUsageEpoch(accountId) === epoch) markProviderUsageExpired(accountId, config);
    const error = new Error(config.missingAuthMessage);
    error.code = 'AUTH_MISSING';
    throw error;
  }
  const assertCurrentAuth = () => {
    assertProviderUsageEpoch(accountId, epoch);
    const latest = readProviderUsageAuth(accountId);
    if (!latest || latest.token !== auth.token || JSON.stringify(latest.cookies) !== JSON.stringify(auth.cookies)) throw providerUsageCancelledError();
    if (!migrateState(store.loadState())?.accounts?.some((item) => item.id === accountId)) throw providerUsageCancelledError();
  };
  const request = async () => {
    const partition = providerUsagePartition(accountId);
    const usageSession = session.fromPartition(partition);
    const forgetSession = rememberProviderUsageSession(accountId, usageSession);
    try {
      await clearProviderUsageBrowserStorage(accountId, usageSession);
      await usageSession.setProxy(currentProxyConfig());
      await restoreUsageCookies(usageSession, auth.cookies, config.browser.isCookieDomain);
      return await config.browser.fetchUsage(auth, (url, init) => usageSession.fetch(url, init), {
        startDate: range.startDate,
        endDate: range.endDate,
        timezoneOffsetSec: config.timezoneOffsetSec,
        timeoutMs,
        signal,
      });
    } finally {
      await clearProviderUsageBrowserStorage(accountId, usageSession);
      forgetSession();
    }
  };
  let data;
  try { data = await request(); }
  catch (error) {
    if (error?.code !== 'AUTH_EXPIRED') throw error;
    assertCurrentAuth();
    auth = await recoverBrowserUsageAuth(config, accountId, epoch);
    if (!auth) {
      if (providerUsageEpoch(accountId) === epoch) markProviderUsageExpired(accountId, config);
      throw error;
    }
    try { data = await request(); }
    catch (retryError) {
      if (retryError?.code === 'AUTH_EXPIRED' && providerUsageEpoch(accountId) === epoch) markProviderUsageExpired(accountId, config);
      throw retryError;
    }
  }
  assertCurrentAuth();
  markProviderUsageConnected(accountId, config, auth.connectedAt, false);
  return data;
};

// api-key 模式查询：凭据来自账号本身，key 轮换后自动生效；鉴权失败只标记过期，不做静默恢复
const queryApiKeyUsageData = async (config, accountId, account, provider, epoch, range, timeoutMs, signal) => {
  let credential;
  try {
    credential = config.readApiKey(accountId);
  } catch (error) {
    if (account.usageConnection && providerUsageEpoch(accountId) === epoch) markProviderUsageExpired(accountId, config, error.message);
    throw error;
  }
  try {
    const usageOptions = {
      startDate: range.startDate,
      endDate: range.endDate,
      timezoneOffsetSec: config.timezoneOffsetSec,
      timeoutMs,
      signal,
      ...(config.buildUsageOptions ? config.buildUsageOptions(account, provider) : {}),
    };
    const data = await withProviderUsageFetchSession(accountId, (sessionFetch) => config.fetchUsage(credential, sessionFetch, usageOptions));
    assertProviderUsageEpoch(accountId, epoch);
    markProviderUsageConnected(accountId, config, account.usageConnection?.connectedAt || new Date().toISOString(), false);
    return data;
  } catch (error) {
    if ((error?.code === 'AUTH_EXPIRED' || error?.code === 'AUTH_MISSING') && providerUsageEpoch(accountId) === epoch) {
      markProviderUsageExpired(accountId, config, error.message);
    }
    throw error;
  }
};

// cli-oauth 模式查询（Codex）：复用本机 CLI 登录快照，token 过期时经 fetchWithCliAuth
// 自动续期并回写快照；续期后仍 401/403 才判定为登录失效，不做网页恢复
const queryCliUsageData = async (config, accountId, account, epoch, range, timeoutMs, signal) => {
  const resolved = resolveCliAuth('codex', store.getSecrets(accountId).variables);
  if (!resolved) {
    const message = '未检测到 Codex 的 ChatGPT 登录（~/.codex/auth.json 无 OAuth tokens），可先「导入本机 CLI 登录」保存为账号快照';
    if (account.usageConnection && providerUsageEpoch(accountId) === epoch) markProviderUsageExpired(accountId, config, message);
    const error = new Error(message);
    error.code = 'AUTH_MISSING';
    throw error;
  }
  try {
    const payload = await withProviderUsageFetchSession(accountId, async (sessionFetch) => {
      const response = await fetchWithCliAuth('codex', {
        auth: resolved.auth,
        source: resolved.source,
        fetcher: sessionFetch,
        timeoutMs,
        buildRequest: buildCodexUsageRequest,
        onAuthUpdate: (kind, next, previous, source) => persistCliAuthUpdate(accountId, { kind, next, previous, source }),
      });
      if (response.status === 401 || response.status === 403) {
        throw new ProviderUsageError(config.expiredMessage, 'AUTH_EXPIRED', response.status);
      }
      if (!response.ok) throw new ProviderUsageError(`ChatGPT 用量接口返回 HTTP ${response.status}`, 'HTTP_ERROR', response.status);
      return response.json();
    });
    if (signal?.aborted) throw providerUsageCancelledError();
    assertProviderUsageEpoch(accountId, epoch);
    const data = normalizeCodexTokenUsage(payload, {
      startDate: range.startDate,
      endDate: range.endDate,
      timezoneOffsetSec: config.timezoneOffsetSec,
    });
    markProviderUsageConnected(accountId, config, account.usageConnection?.connectedAt || new Date().toISOString(), false);
    return data;
  } catch (error) {
    if ((error?.code === 'AUTH_EXPIRED' || error?.code === 'AUTH_MISSING') && providerUsageEpoch(accountId) === epoch) {
      markProviderUsageExpired(accountId, config, error.message);
    }
    throw error;
  }
};

// cli-oauth 模式连接：不弹登录窗口，取一次用量档案验证本机登录态即连接
const connectCliUsage = async (accountId, account) => {
  const config = PROVIDER_USAGE_CONFIGS[account.providerId];
  const existing = providerUsageLoginFlows.get(accountId);
  const currentEpoch = providerUsageEpoch(accountId);
  if (existing?.epoch === currentEpoch) return existing.flow;
  const epoch = bumpProviderUsageEpoch(accountId);
  abortProviderUsageRequests(accountId);
  closeProviderUsageWindows(accountId);
  const flow = (async () => {
    assertProviderUsageEpoch(accountId, epoch);
    const probeRange = providerUsageDateRange(config, 7);
    await queryCliUsageData(config, accountId, account, epoch, probeRange, 15_000, null);
    assertProviderUsageEpoch(accountId, epoch);
    clearProviderUsageCache(accountId);
    const state = markProviderUsageConnected(accountId, config, account.usageConnection?.connectedAt || new Date().toISOString(), true);
    return { cancelled: false, connection: state.accounts.find((item) => item.id === accountId)?.usageConnection, state: { ...state, runtime: runtimeStatus() } };
  })();
  const entry = { epoch, flow };
  providerUsageLoginFlows.set(accountId, entry);
  try { return await flow; }
  finally { if (providerUsageLoginFlows.get(accountId) === entry) providerUsageLoginFlows.delete(accountId); }
};

const queryProviderUsage = async (accountId, options = {}) => {
  const state = migrateState(store.loadState());
  const account = (state?.accounts || []).find((item) => item.id === accountId);
  if (!account) throw new Error('找不到要查询的账号');
  const config = PROVIDER_USAGE_CONFIGS[account.providerId];
  if (!config) throw new Error('该厂商暂不支持官方账号用量');
  const provider = (state?.providers || []).find((item) => item.id === account.providerId);
  const epoch = providerUsageEpoch(accountId);
  const range = providerUsageDateRange(config, options.days);
  const cacheKey = `${accountId}:${range.startDate}:${range.endDate}`;
  const cached = providerUsageCache.get(cacheKey);
  if (cached?.epoch === epoch && shouldUseCachedUsage(cached, { force: options.force === true, maxAgeMs: PROVIDER_USAGE_CACHE_MS })) return cached.data;
  const timeoutMs = Math.min(120_000, Math.max(5_000, Number(options.timeoutMs) || 20_000));
  const requestController = new AbortController();
  const forgetRequest = rememberProviderUsageRequest(accountId, requestController);
  try {
    const data = config.mode === 'api-key'
      ? await queryApiKeyUsageData(config, accountId, account, provider, epoch, range, timeoutMs, requestController.signal)
      : config.mode === 'cli-oauth'
        ? await queryCliUsageData(config, accountId, account, epoch, range, timeoutMs, requestController.signal)
        : await queryBrowserUsageData(config, accountId, epoch, range, timeoutMs, requestController.signal);
    assertProviderUsageEpoch(accountId, epoch);
    providerUsageCache.set(cacheKey, { at: Date.now(), epoch, data });
    return data;
  } finally {
    forgetRequest();
  }
};

const disconnectProviderUsage = async (accountId) => {
  bumpProviderUsageEpoch(accountId);
  abortProviderUsageRequests(accountId);
  closeProviderUsageWindows(accountId);
  store.deleteSecretVariable(accountId, PROVIDER_USAGE_AUTH_KEY);
  await clearProviderUsageSession(accountId);
  const state = withAccountUsageConnection(accountId, (account) => {
    const { usageConnection, ...rest } = account;
    return rest;
  });
  return { state: { ...state, runtime: runtimeStatus() } };
};

const notifyWaste = (state, account, provider) => {
  if (!state.settings?.alerts || !Notification.isSupported()) return;
  const rules = Array.isArray(state.settings.reminderRules) ? state.settings.reminderRules : [];
  if (!rules.length) return;
  for (const item of account.windows || []) {
    if (!item.resetAt || item.available === false) continue;
    const remainingMs = new Date(item.resetAt).getTime() - Date.now();
    const rule = rules.find((candidate) => Number(item.remaining) >= Number(candidate.minRemaining || 0) && remainingMs > 0 && remainingMs <= Number(candidate.beforeMinutes || 0) * 60_000);
    if (!rule) continue;
    const reminderKey = `${account.id}:${item.key}:${item.resetAt}:${rule.id}`;
    if (sentReminders.has(reminderKey)) continue;
    sentReminders.add(reminderKey);
    // 点击通知呼起主窗口。Windows Toast 的点击激活依赖开始菜单快捷方式上登记的
    // AppUserModelID（NSIS 安装自带；便携版/开发模式没有该快捷方式，点击不响应属系统限制）
    const notification = new Notification({ title: rule.label || '额度即将刷新', body: `${provider.name} · ${account.name} · ${Math.round(item.remaining)}% · ${Math.ceil(remainingMs / 60_000)} 分钟后刷新。` });
    notification.on('click', () => showMainWindow());
    notification.show();
  }
};

// 巡检结果按当前已保存的账号顺序回写：成功/失败只更新该账号字段，绝不重排。
// 巡检过程中用户拖拽改序时，以最新 state 的顺序为准，避免用巡检开始时的快照覆盖。
// 轮询期间网络请求会让出主进程，期间并发的设置修改、账号删除或官方用量
// 连接/断开不能被旧快照覆盖：只把轮询拥有的字段合并进最新状态。
// 身份类字段仅在本次轮询确实改写、且最新值未被并发修改时才带回。
const mergePolledAccounts = (latestAccounts, polled, originals = []) => {
  const byId = new Map((polled || []).map((account) => [account.id, account]));
  const originalById = new Map((originals || []).map((account) => [account.id, account]));
  return (latestAccounts || []).map((latestAccount) => {
    const polledAccount = byId.get(latestAccount.id);
    if (!polledAccount) return latestAccount;
    const original = originalById.get(latestAccount.id);
    const merged = { ...latestAccount };
    for (const key of ['windows', 'status', 'authStatus', 'lastError', 'lastChecked', 'lastTestAt']) {
      if (Object.prototype.hasOwnProperty.call(polledAccount, key)) merged[key] = polledAccount[key];
    }
    if (original) {
      for (const key of ['identity', 'cliFingerprint', 'cliAuthSource']) {
        if (polledAccount[key] !== original[key] && latestAccount[key] === original[key]) merged[key] = polledAccount[key];
      }
    }
    return merged;
  });
};

// MiMo 额度轮询的会话续期兜底：平台会话 Cookie 官方政策 24 小时过期，轮询抛
// reauth_required 时先用隐藏窗口静默重走登录链路（通行证 Cookie 仍在即可无感
// 换发，见 PROVIDER_USAGE_CONFIGS.mimo），成功后带着新 Cookie 重试一次。续期
// 失败（通行证也失效）才标记 reauth_required 交还错误，由界面提示重新连接。
// 续期尝试按账号节流：通行证已死时避免每轮巡检都空开 15 秒隐藏窗口。
const MIMO_SILENT_RENEWAL_INTERVAL_MS = 30 * 60 * 1000;
const queryAccountWithSilentRenewal = async (account, provider, options = {}) => {
  const agyProxy = (provider?.requestConfig?.adapterMode || provider?.adapter) === 'antigravity'
    ? await resolveAgyProxyConfig()
    : undefined;
  const run = () => {
    const secrets = store.getSecrets(account.id);
    return queryAccount(account, provider, secrets.credential, net.fetch, secrets.variables, {
      onCliAuth: ({ kind, next, previous, source }) => persistCliAuthUpdate(account.id, { kind, next, previous, source }),
      // 网络重试时重新读凭据：上一次尝试可能已续期并轮换 refresh_token，继续用旧值会被判复用
      getSecretVariables: () => store.getSecrets(account.id).variables,
      proxyConfig: agyProxy,
      manual: Boolean(options.manual),
    });
  };
  try {
    return await run();
  } catch (error) {
    if (error?.authStatus !== 'reauth_required' || account.providerId !== 'mimo') throw error;
    const config = PROVIDER_USAGE_CONFIGS.mimo;
    // 从未连接过官方账号：没有可续期的登录态，直接交还可行动的错误
    if (!readProviderUsageAuth(account.id)) throw error;
    const lastAttempt = Number(mimoRenewalAttempts.get(account.id) || 0);
    if (Date.now() - lastAttempt < MIMO_SILENT_RENEWAL_INTERVAL_MS) throw error;
    mimoRenewalAttempts.set(account.id, Date.now());
    let renewed = null;
    try { renewed = await recoverBrowserUsageAuth(config, account.id, providerUsageEpoch(account.id)); }
    catch { renewed = null; }
    if (!renewed) {
      markProviderUsageExpired(account.id, config);
      throw error;
    }
    // 续期成功：清掉节流记录，下一次过期立即续期
    mimoRenewalAttempts.delete(account.id);
    return await run();
  }
};

async function pollState(accountIds = null, options = {}) {
  const current = migrateState(store.loadState());
  if (!current) throw new Error('桌面状态尚未初始化');
  pollInProgress = true;
  sendState(current);
  const ids = accountIds ? new Set(accountIds) : null;
  // 各账号独立并发查询；等待全部完成后统一合并，单个账号失败不影响其他账号。
  const polled = await Promise.all((current.accounts || []).filter((account) => {
    // 定时巡检跳过停用账号（数据冻结、不产生新历史点与提醒）；点名轮询不受限，
    // 「测试连接」与启用后的立即补拉都靠它验证停用中的账号
    if (account.disabled && !ids) return false;
    return !ids || ids.has(account.id);
  }).map(async (account) => {
    const provider = (current.providers || []).find((item) => item.id === account.providerId);
    if (!provider) {
      return { ...account, status: 'warning', lastError: '找不到厂商配置', lastChecked: new Date().toISOString() };
    }
    try {
      const windows = await queryAccountWithSilentRenewal(account, provider, options);
      const checkedAt = new Date().toISOString();
      // 查询成功后刷新身份信息（续期后的最新凭据重新解析一次）
      const identityPatch = cliIdentityPatch(account, provider.requestConfig?.adapterMode, store.getSecrets(account.id));
      const updated = { ...account, ...(identityPatch || {}), windows, status: 'active', authStatus: null, lastError: null, lastChecked: checkedAt, lastTestAt: checkedAt };
      store.appendHistory(account.id, windows, historyRetentionDays());
      // 周期浪费归档：从该账号历史中提取已结束的周期（周/月等厂商预设窗口 +
      // 账号实际出现的周期键——Antigravity 的动态特例池），永久保存
      store.archiveCycles(account.id, resolveWasteWindows(provider.requestConfig, windows.map((item) => item.key)));
      notifyWaste(current, updated, provider);
      return updated;
    } catch (error) {
      const checkedAt = new Date().toISOString();
      return { ...account, status: 'warning', authStatus: authStatusForPollError(error), lastError: error.message, lastChecked: checkedAt, lastTestAt: checkedAt };
    }
  }));
  const latest = migrateState(store.loadState()) || current;
  const next = cleanState({
    ...latest,
    accounts: mergePolledAccounts(latest.accounts, polled, current.accounts),
    lastSync: new Date().toISOString(),
  });
  store.saveState(next);
  pollInProgress = false;
  refreshLiveIdentities();
  sendState(next);
  scheduleResetAlignedPoll(next);
  return next;
}

// ── 窗口重置对齐的点名轮询 ─────────────────────────────────────────────────
// 固定间隔轮询感知不到 resetAt：窗口重置后旧数据最多再挂 pollMinutes 分钟才翻新。
// 在最近一个窗口重置点后约一分钟（见 reset-aligned.cjs）单独拉一次「刚重置」的账号，
// 新周期数据、悬浮窗显示与浪费统计的周期归档都能在重置点后第一时间落位。调度只认
// 「未来」的重置点：点名拉过之后新数据的 resetAt 指向下一周期，不会形成轮询循环。
// Node setTimeout 延迟上限为 32 位有符号整数（约 24.8 天）；包年窗口重置点超出该值会溢出回退成 1ms 死循环
const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;
let resetAlignedTimer = null;
const scheduleResetAlignedPoll = (stateSnapshot = null) => {
  if (resetAlignedTimer) { clearTimeout(resetAlignedTimer); resetAlignedTimer = null; }
  const next = nextResetAlignedAt(stateSnapshot || store.loadState());
  if (!next) return;
  resetAlignedTimer = setTimeout(() => {
    resetAlignedTimer = null;
    if (pollInProgress) { scheduleResetAlignedPoll(); return; } // 常规轮询进行中，新数据马上就来
    const ids = dueResetAlignedAccounts(store.loadState());
    const run = ids.length ? pollState(ids) : Promise.resolve();
    run.catch(() => {}).finally(() => scheduleResetAlignedPoll());
  }, Math.min(MAX_TIMEOUT_DELAY_MS, Math.max(0, next.at - Date.now())));
  resetAlignedTimer.unref?.();
};

function schedulePolling() {
  if (pollTimer) clearInterval(pollTimer);
  const state = store.loadState();
  const minutes = Math.min(30, Math.max(1, Number(state?.settings?.pollMinutes) || 5));
  pollStartedAt ||= new Date().toISOString();
  nextPollAt = new Date(Date.now() + minutes * 60_000).toISOString();
  scheduleResetAlignedPoll(state);
  pollTimer = setInterval(() => {
    pollState().catch(() => {}).finally(() => {
      nextPollAt = new Date(Date.now() + minutes * 60_000).toISOString();
      // 其他置顶程序后来激活可能压到浮窗，每次轮询后顺手补一次置顶
      ensureWidgetOnTop();
    });
  }, minutes * 60_000);
}

// 上次会话的主窗口尺寸/位置与最大化状态：显示器已拔掉（窗口落在屏幕外）时视为无效
const savedMainWindowState = () => {
  const saved = store?.loadMainWindowState?.();
  if (!saved) return null;
  const raw = saved.bounds && typeof saved.bounds === 'object' ? saved.bounds : saved; // 兼容只存过 bounds 的旧格式
  const x = Math.round(Number(raw.x));
  const y = Math.round(Number(raw.y));
  const width = Math.round(Number(raw.width));
  const height = Math.round(Number(raw.height));
  if (![x, y, width, height].every(Number.isFinite) || width < MAIN_WINDOW_MIN.width || height < MAIN_WINDOW_MIN.height) return null;
  const reachable = screen.getAllDisplays().some((display) => {
    const area = display.workArea;
    return x < area.x + area.width - 60 && x + width > area.x + 60 && y < area.y + area.height - 30 && y + height > area.y + 30;
  });
  return reachable ? { bounds: { x, y, width, height }, maximized: saved.maximized === true } : null;
};

// 用户拖拽边缘/移动/最大化后记住窗口状态，下次启动恢复；getNormalBounds 在最大化时也返回普通尺寸
let saveMainWindowBoundsTimer = null;
const persistMainWindowBounds = () => {
  if (saveMainWindowBoundsTimer) clearTimeout(saveMainWindowBoundsTimer);
  saveMainWindowBoundsTimer = setTimeout(() => {
    saveMainWindowBoundsTimer = null;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try { store.saveMainWindowState({ bounds: mainWindow.getNormalBounds(), maximized: mainWindow.isMaximized() }); } catch { /* 磁盘异常时放弃本次记忆 */ }
  }, 600);
};

// 从托盘/二次启动唤起窗口：最小化状态下要先还原再显示
function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// F12 / Ctrl+Shift+I 切换 DevTools，不随启动自动弹出；打包版同样可用，方便现场排障。
// 设置里的「打开调试面板」走 devtools:toggle，行为与此一致
function enableDevToolsShortcut(window) {
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key !== 'F12' && !(input.control && input.shift && input.key.toLowerCase() === 'i')) return;
    event.preventDefault();
    toggleDevTools(window);
  });
}

function toggleDevTools(window) {
  if (!window || window.isDestroyed()) return false;
  if (window.webContents.isDevToolsOpened()) window.webContents.closeDevTools();
  else window.webContents.openDevTools({ mode: 'detach' });
  return true;
}

function createMainWindow() {
  const area = screen.getPrimaryDisplay().workArea;
  const saved = savedMainWindowState();
  const width = saved?.bounds.width ?? MAIN_WINDOW_MIN.width;
  const height = saved?.bounds.height ?? MAIN_WINDOW_MIN.height;
  mainWindow = new BrowserWindow({
    width, height, minWidth: MAIN_WINDOW_MIN.width, minHeight: MAIN_WINDOW_MIN.height,
    resizable: true, maximizable: true, minimizable: true, movable: true, show: false,
    frame: false,
    x: saved?.bounds.x ?? area.x + area.width - width,
    y: saved?.bounds.y ?? area.y + area.height - height,
    backgroundColor: themeColors(savedTheme()).main, title: 'Quota Desk', icon: loadAppIcon(), autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: preloadPath },
  });
  if (saved?.maximized) mainWindow.maximize();
  loadAppPage(mainWindow, process.argv.includes('--onboard') ? { onboard: '1' } : {})
    .catch((error) => startupLog('加载主页面失败', String(error)));
  enableDevToolsShortcut(mainWindow);
  // Windows 上只有一个真正生效的置顶层,主窗口置顶后与浮窗同层、激活即会盖到浮窗上;
  // 主窗口显示/被激活时把浮窗压回自己上方,保证自家浮窗永不被主界面挡住
  mainWindow.on('show', () => {
    if (!mainWindow.isAlwaysOnTop()) return;
    mainWindow.setAlwaysOnTop(true, 'screen-saver');
    mainWindow.moveTop();
    ensureWidgetOnTop();
  });
  mainWindow.on('focus', () => { if (mainWindow.isAlwaysOnTop()) ensureWidgetOnTop(); });
  mainWindow.webContents.on('did-finish-load', () => { rendererCrashCount = 0; startupLog('renderer: did-finish-load'); });
  mainWindow.webContents.on('did-fail-load', (_event, code, description, url) => startupLog('renderer: did-fail-load', code, description, url));
  // 渲染进程崩溃自愈:白屏的根因多半是环境性崩溃(缓存损坏/DLL 注入/GPU 驱动),
  // 原实现崩了就永久白屏且实例占锁,后续双击只唤醒死窗口。
  // 恢复阶梯:1 次 → 忽略缓存 reload;2 次 → 销毁重建窗口;3 次 → 禁 GPU 重启。
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    startupLog('renderer: render-process-gone', details?.reason, JSON.stringify(details?.exitCode ?? null));
    if (quitting) return;
    rendererCrashCount += 1;
    const currentWindow = mainWindow;
    if (rendererCrashCount >= 3) {
      startupLog('renderer: 连续崩溃 3 次,带 --qd-no-gpu 重启应用');
      app.relaunch({ args: [...process.argv.slice(1), '--qd-no-gpu'] });
      app.exit(0);
      return;
    }
    setTimeout(() => {
      try {
        if (rendererCrashCount >= 2 && currentWindow && !currentWindow.isDestroyed()) {
          startupLog('renderer: 二次崩溃,销毁并重建主窗口');
          currentWindow.destroy();
          createMainWindow();
        } else if (currentWindow && !currentWindow.isDestroyed()) {
          startupLog('renderer: 尝试 reloadIgnoringCache 恢复');
          currentWindow.webContents.reloadIgnoringCache();
        }
      } catch (error) { startupLog('renderer: 恢复动作失败', String(error)); }
    }, 1000);
  });
  mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    if (level >= 2) startupLog('renderer: console-error', String(message).slice(0, 300), sourceId || '', line || '');
  });
  mainWindow.once('ready-to-show', () => {
    startupLog('renderer: ready-to-show, GPU=', JSON.stringify(app.getGPUFeatureStatus()));
    mainWindow.show();
  });
  mainWindow.on('close', (event) => { if (!quitting) { event.preventDefault(); mainWindow.hide(); } });
  mainWindow.on('closed', () => { mainWindow = null; });
  // 窗口尺寸/位置变化 → 记住窗口状态（内容布局由渲染层响应式适配，标题栏大小恒定）
  mainWindow.on('resize', persistMainWindowBounds);
  mainWindow.on('move', persistMainWindowBounds);
  // 最大化状态同步给标题栏按钮（双击标题栏/Aero 吸附等系统途径变化也要刷新图标）
  const sendMaximizedState = () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('window:maximized', mainWindow.isMaximized());
  };
  mainWindow.on('maximize', () => { sendMaximizedState(); persistMainWindowBounds(); });
  mainWindow.on('unmaximize', () => { sendMaximizedState(); persistMainWindowBounds(); });
}

// Electron 43 回归：alwaysOnTop 构造参数与默认 'floating' 级别的 setAlwaysOnTop(true)
// 均不再真正生效，必须显式给非默认级别（'screen-saver'，Windows 上同为 HWND_TOPMOST）。
// 另外浮窗经 hide() 后再显示、Win+D 显示桌面等场景也可能丢失置顶，展示后统一补一次。
function ensureWidgetOnTop() {
  if (!widgetWindow || widgetWindow.isDestroyed() || !widgetWindow.isVisible()) return;
  widgetWindow.setAlwaysOnTop(true, 'screen-saver');
  widgetWindow.moveTop();
}

function createWidgetWindow() {
  const display = screen.getPrimaryDisplay();
  const { width, height } = display.workAreaSize;
  widgetScale = savedWidgetScale();
  widgetLength = savedWidgetLength();
  const size = widgetWindowSize(widgetScale, widgetLength);
  widgetWindow = new BrowserWindow({
    width: size.width, height: size.height, x: Math.max(0, width - size.width - 16), y: Math.max(0, height - size.height - 14),
    minWidth: widgetWindowSize(0.8, WIDGET_MIN_LENGTH).width, maxWidth: widgetWindowSize(3, WIDGET_MAX_LENGTH).width, minHeight: widgetWindowSize(0.8).height, maxHeight: widgetWindowSize(1.5).height,
    frame: false, resizable: false, movable: true, skipTaskbar: true, alwaysOnTop: true, show: false,
    backgroundColor: themeColors(savedTheme()).widget, title: 'Quota Desk 浮窗',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: preloadPath },
  });
  loadAppPage(widgetWindow, { widget: '1' });
  enableDevToolsShortcut(widgetWindow);
  widgetWindow.once('ready-to-show', () => { widgetWindow.showInactive(); ensureWidgetOnTop(); });
  // 系统恢复可见（显示桌面还原等）时同样补一次置顶
  widgetWindow.on('show', ensureWidgetOnTop);
  widgetWindow.on('restore', ensureWidgetOnTop);
  // 浮窗右键弹出与托盘一致的菜单
  widgetWindow.webContents.on('context-menu', (event) => {
    event.preventDefault();
    buildTrayMenu().popup({ window: widgetWindow });
  });
  widgetWindow.on('closed', () => { widgetWindow = null; });
}

// 浮窗大小/长度调整：接收缩放比例与长度比例，窗口像素尺寸按基准尺寸换算，右下角保持不动
function applyWidgetSize(scale, length) {
  widgetScale = clampWidgetScale(scale);
  widgetLength = clampWidgetLength(length ?? widgetLength);
  const size = widgetWindowSize(widgetScale, widgetLength);
  if (!widgetWindow || widgetWindow.isDestroyed()) return widgetScale;
  const bounds = widgetWindow.getBounds();
  // 按窗口当前所在显示器钳制，副屏上的浮窗调整大小时不会被拽回主屏
  const area = screen.getDisplayMatching(bounds).workArea;
  const x = Math.max(area.x, Math.min(area.x + area.width - size.width, bounds.x + bounds.width - size.width));
  const y = Math.max(area.y, Math.min(area.y + area.height - size.height, bounds.y + bounds.height - size.height));
  widgetWindow.setBounds({ x, y, width: size.width, height: size.height });
  return widgetScale;
}

function applyTheme(theme) {
  const colors = themeColors(theme === 'light' ? 'light' : 'dark');
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setBackgroundColor(colors.main);
  if (widgetWindow && !widgetWindow.isDestroyed()) widgetWindow.setBackgroundColor(colors.widget);
  return true;
}

function setWidgetVisible(visible) {
  if (!widgetWindow || widgetWindow.isDestroyed()) { if (visible) createWidgetWindow(); return visible; }
  if (visible) { widgetWindow.showInactive(); ensureWidgetOnTop(); } else widgetWindow.hide();
  return visible;
}

function createTrayIcon() {
  const fallbackSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" rx="16" fill="#202c2e"/><rect x="13" y="36" width="9" height="16" rx="4" fill="#91d4ad"/><rect x="28" y="24" width="9" height="28" rx="4" fill="#d8f2df"/><rect x="43" y="12" width="9" height="40" rx="4" fill="#ed8b73"/></svg>`;
  const svgImage = () => nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(fallbackSvg).toString('base64')}`).resize({ width: 16, height: 16 });
  if (fs.existsSync(appIconPngPath)) return nativeImage.createFromPath(appIconPngPath).resize({ width: 16, height: 16 });
  if (fs.existsSync(appIconSvgPath)) return nativeImage.createFromPath(appIconSvgPath).resize({ width: 16, height: 16 });
  return svgImage();
}

function loadAppIcon() {
  if (fs.existsSync(appIconPngPath)) return nativeImage.createFromPath(appIconPngPath);
  if (fs.existsSync(appIconSvgPath)) return nativeImage.createFromPath(appIconSvgPath);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" rx="8" fill="#202c2e"/><circle cx="16" cy="16" r="10" fill="none" stroke="#d8f2df" stroke-width="2"/><path d="M11 20h3V14h3v6h3V9h3v11" fill="none" stroke="#ed8b73" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  return nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`);
}

function buildTrayMenu() {
  const autoUpdate = store?.loadState()?.settings?.autoUpdate !== false;
  return Menu.buildFromTemplate([
    { label: '打开 Quota Desk', click: () => showMainWindow() },
    { label: '立即刷新额度', click: () => pollState().catch(() => {}) },
    { label: '显示 / 隐藏浮窗', click: () => setWidgetVisible(!widgetWindow?.isVisible()) },
    { type: 'separator' },
    { label: '开机自启', type: 'checkbox', checked: getAutoLaunch(), click: (item) => { setAutoLaunch(item.checked); refreshTray(); } },
    { label: '自动检查更新', type: 'checkbox', checked: autoUpdate, click: (item) => setAutoUpdateEnabled(item.checked) },
    { label: '检查更新', click: () => checkForUpdates(true) },
    { type: 'separator' },
    { label: '退出', click: () => { quitting = true; app.quit(); } },
  ]);
}

function refreshTray() {
  if (tray) tray.setContextMenu(buildTrayMenu());
}

function createTray() {
  tray = new Tray(createTrayIcon());
  tray.setToolTip('Quota Desk');
  refreshTray();
  tray.on('double-click', () => showMainWindow());
}

const windowSummaryLabels = { five_hour: '5小时', daily: '1天', weekly: '7天', monthly: '1个月', balance: '余额' };
const formatWindowSummary = (windows) => (windows || [])
  .map((item) => `${windowSummaryLabels[item.key] || item.key} ${item.unit === '%' ? `${Math.round(Number(item.remaining) || 0)}%` : `${item.amount ?? item.remaining}${item.unit ? ` ${item.unit}` : ''}`}`)
  .join(' · ') || '没有可用额度窗口';

// 数据备份只把用户新增的厂商写入文件；内置厂商会由当前版本迁移逻辑自动补齐。
const builtinProviderIds = new Set([...Object.keys(builtinConfigs), ...Object.keys(builtinLogos), 'wlb']);
const exportFileStamp = () => new Date().toISOString().replace(/[:.]/g, '-').replace(/Z$/, '');
const dataDialogOwner = () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined);
const accountSecretMap = (accounts) => {
  const stored = store.loadCredentials();
  return Object.fromEntries((accounts || [])
    .filter((account) => Object.prototype.hasOwnProperty.call(stored, account.id))
    .map((account) => [account.id, store.getSecrets(account.id)]));
};
const restoredUsageConnections = (accounts, importedIds) => (accounts || []).map((account) => {
  if (!importedIds.has(account.id) || account.usageConnection || !PROVIDER_USAGE_CONFIGS[account.providerId]) return account;
  const auth = readProviderUsageAuth(account.id);
  if (!auth) return account;
  return {
    ...account,
    usageConnection: {
      provider: account.providerId,
      mode: 'official-account',
      status: 'connected',
      connectedAt: auth.connectedAt || new Date().toISOString(),
      checkedAt: null,
      lastError: null,
      revision: 1,
    },
  };
});
const importStatsText = (stats = {}) => [
  `新增账号 ${Number(stats.importedAccounts ?? stats.accounts ?? 0)} 个`,
  `跳过重复账号 ${Number(stats.duplicateAccounts || 0)} 个`,
  `新增厂商 ${Number(stats.importedProviders ?? stats.providers ?? 0)} 个`,
  `跳过重复厂商 ${Number(stats.duplicateProviders || 0)} 个`,
  `合并历史点 ${Number(stats.importedHistory ?? stats.history ?? 0)} 条`,
  `合并周期档案 ${Number(stats.importedCycles ?? stats.cycles ?? 0)} 条`,
].join('，');

function registerIpc() {
  ipcMain.handle('state:load', () => {
    const state = migrateState(store.loadState());
    if (state) store.saveState(cleanState(state));
    return state ? { ...state, runtime: runtimeStatus() } : null;
  });
  ipcMain.handle('state:save', async (_event, state) => {
    // 记录保存前的开关状态：只在“自动检查更新”从关闭切换为开启时补一次立即检查，避免每次保存设置都请求 GitHub
    const previous = migrateState(store.loadState());
    const autoUpdateWasDisabled = previous?.settings?.autoUpdate === false;
    const saved = store.saveState(cleanState(mergeMainOwnedUsageConnections(state, previous)));
    // 本机用量后台增量跟随设置开关启停
    cliUsage?.applySettings(saved?.settings);
    const savedIds = new Set((saved.accounts || []).map((account) => account.id));
    const removedIds = (previous?.accounts || []).filter((account) => !savedIds.has(account.id)).map((account) => account.id);
    // 账号被删除时连同凭据、官方网页登录分区、额度历史与周期档案一起清掉。
    // 这也覆盖没有先调用 credential:delete 的调用方。
    const removalCleanup = Promise.all(removedIds.map((accountId) => deleteAccountLocalData(accountId)));
    store.pruneHistoryAccounts([...savedIds], historyRetentionDays());
    store.pruneCyclesAccounts([...savedIds]);
    applyProxySetting();
    schedulePolling();
    sendState(saved);
    refreshTray();
    if (autoUpdateWasDisabled && saved?.settings?.autoUpdate && backgroundUpdateCheckAllowed()) checkForUpdates();
    await removalCleanup;
    return saved;
  });
  ipcMain.handle('credential:save', (_event, { accountId, credential = '', variables }) => {
    const hasVariables = variables && Object.values(variables).some((value) => String(value || '').trim());
    if (!accountId) throw new Error('缺少账号 ID');
    if (!String(credential).trim() && !hasVariables) return true;
    return store.saveCredential(accountId, String(credential).trim(), variables);
  });
  ipcMain.handle('credential:delete', (_event, accountId) => deleteAccountLocalData(String(accountId || '')));
  ipcMain.handle('quota:poll-all', () => pollState(null, { manual: true }));
  ipcMain.handle('quota:poll-account', (_event, accountId) => pollState([accountId], { manual: true }));
  ipcMain.handle('history:get', (_event, accountId) => store.getHistory(String(accountId || ''), historyRetentionDays()));
  ipcMain.handle('remote:get-status', () => remoteViewStatus());
  ipcMain.handle('remote:set-enabled', async (_event, enabled) => {
    const previous = store.loadRemoteAccess();
    const pairingKey = previous.pairingKey || crypto.randomBytes(32).toString('base64url');
    const next = { ...previous, enabled: Boolean(enabled), pairingKey };
    store.saveRemoteAccess(next);
    if (next.enabled) {
      await startRemoteView();
      if (!remoteViewServer) {
        const failure = remoteViewError || '局域网服务启动失败';
        store.saveRemoteAccess({ ...next, enabled: false });
        throw new Error(failure);
      }
    }
    else {
      if (remoteViewServer) await new Promise((resolve) => remoteViewServer.close(resolve));
      remoteViewServer = null;
      remoteViewError = '';
      await stopDiscoveryResponder();
    }
    return remoteViewStatus();
  });
  ipcMain.handle('remote:set-port', async (_event, value) => {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('访问端口必须是 1024–65535 之间的整数');
    const previous = store.loadRemoteAccess();
    if (port === previous.port) return remoteViewStatus();
    const next = { ...previous, port };
    store.saveRemoteAccess(next);
    if (remoteViewServer) await new Promise((resolve) => remoteViewServer.close(resolve));
    remoteViewServer = null;
    remoteViewError = '';
    if (next.enabled) await startRemoteView();
    if (next.enabled && !remoteViewServer) {
      const failure = remoteViewError || '局域网服务启动失败';
      store.saveRemoteAccess(previous);
      remoteViewError = '';
      await startRemoteView();
      const recovery = remoteViewServer ? `已恢复到原端口 ${previous.port}` : `恢复原端口 ${previous.port} 也失败：${remoteViewError}`;
      throw new Error(`端口 ${port} 无法启动：${failure}；${recovery}`);
    }
    return remoteViewStatus();
  });
  ipcMain.handle('remote:rotate-pairing-key', async () => {
    const previous = store.loadRemoteAccess();
    store.saveRemoteAccess({ ...previous, pairingKey: crypto.randomBytes(32).toString('base64url') });
    return remoteViewStatus();
  });
  // 手机 App 4 位配对码：电脑版界面输码确认（准入凭据就是这次人工输入，无需配对密钥）
  ipcMain.handle('remote:pair-confirm', (_event, code) => {
    if (!remoteViewServer?.confirmPairingCode) throw new Error('局域网服务未启动，请先启用远程查看');
    const result = remoteViewServer.confirmPairingCode(code);
    return { ...result, devices: store.listRemoteDevices() };
  });
  ipcMain.handle('remote:remove-device', (_event, deviceId) => {
    if (typeof deviceId !== 'string' || !deviceId) throw new Error('缺少设备标识');
    store.removeRemoteDevice(deviceId);
    return remoteViewStatus();
  });
  const archivesChanged = () => mainWindow?.webContents.send('archives:changed');
  ipcMain.handle('usage-sync:status', () => usageSync.status());
  ipcMain.handle('usage-sync:save', (_event, config) => usageSync.saveConfig(config));
  ipcMain.handle('usage-sync:test', (_event, config) => usageSync.testConnection(config));
  ipcMain.handle('usage-sync:run', async () => { await usageSync.run({ manual: true }); return usageSync.status(); });
  ipcMain.handle('usage-sync:restore', (_event, sourceId) => usageSync.restoreSource(sourceId));
  ipcMain.handle('archives:info', () => cliUsage.getArchiveInfo());
  ipcMain.handle('archives:update', async (_event, options) => {
    const info = await cliUsage.updateArchiveSource(options);
    archivesChanged();
    return info;
  });
  ipcMain.handle('archives:delete', async (_event, sourceId) => {
    const current = await cliUsage.getArchiveInfo();
    const source = current.imported.find((item) => item.sourceId === sourceId);
    if (!source) throw new Error('导入来源不存在，不能删除本机档案');
    const choice = await dialog.showMessageBox(dataDialogOwner(), {
      type: 'warning', title: '删除导入档案', message: `删除“${source.label}”的导入档案？`,
      detail: '该来源将从用量汇总中移除，并暂停从 WebDAV 接收。本机采集记录和导入历史会保留；可手动重新导入，或在云同步设置中恢复接收。云端文件不会被删除。',
      buttons: ['取消', '删除档案'], defaultId: 0, cancelId: 0, noLink: true,
    });
    if (choice.response !== 1) return { canceled: true };
    usageSync.ignoreSource(sourceId, source.label);
    const info = await cliUsage.deleteArchiveSource(sourceId);
    archivesChanged();
    return { info };
  });
  ipcMain.handle('archives:export', async (_event, options = {}) => {
    const scope = options?.scope || 'local';
    if (!['local', 'all'].includes(scope)) throw new Error('未知的档案导出范围');
    const choice = await dialog.showSaveDialog(dataDialogOwner(), {
      title: scope === 'all' ? '导出全部来源档案' : '导出本机用量档案',
      defaultPath: path.join(app.getPath('documents'), `Quota-Desk-Usage-${exportFileStamp()}.json`),
      filters: [{ name: '用量档案', extensions: ['json'] }],
    });
    if (choice.canceled || !choice.filePath) return { canceled: true };
    const payload = await cliUsage.exportArchives(scope);
    const temporary = `${choice.filePath}.${crypto.randomUUID()}.tmp`;
    let fd;
    try {
      fd = fs.openSync(temporary, 'wx');
      fs.writeFileSync(fd, JSON.stringify(payload));
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(temporary, choice.filePath);
    } catch (error) {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
      try { fs.rmSync(temporary, { force: true }); } catch {}
      throw new Error(`用量档案导出失败：${error.message}`);
    }
    return { sources: payload.archives.length, records: payload.archives.reduce((total, source) => total + source.records.length, 0) };
  });
  ipcMain.handle('archives:import', async () => {
    const choice = await dialog.showOpenDialog(dataDialogOwner(), {
      title: '导入用量档案', properties: ['openFile'], filters: [{ name: '用量档案', extensions: ['json'] }],
    });
    if (choice.canceled || !choice.filePaths?.length) return { canceled: true };
    const filePath = choice.filePaths[0];
    if (fs.statSync(filePath).size > 256 * 1024 * 1024) throw new Error('档案文件超过 256 MB，请按来源分别导出');
    let payload;
    try { payload = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')); }
    catch { throw new Error('无法读取用量档案，请选择完整的 JSON 档案文件'); }
    const preview = await cliUsage.previewArchiveImport(payload);
    const applicable = preview.filter((source) => ['added', 'updated'].includes(source.status));
    const summary = `新增 ${preview.filter((s) => s.status === 'added').length} 个来源，更新 ${preview.filter((s) => s.status === 'updated').length} 个来源，跳过 ${preview.length - applicable.length} 个来源`;
    const confirmed = await dialog.showMessageBox(dataDialogOwner(), {
      type: 'info', title: '用量档案导入预览', message: summary,
      detail: `${preview.slice(0, 20).map((source) => `${source.label} · v${source.revision} · ${source.records.toLocaleString()} 条：${source.message}`).join('\n')}${preview.length > 20 ? '\n其余结果可在导入历史中查看。' : ''}\n\n新版会替换对应来源的完整档案，来源名称和计入汇总的选择保留。本机来源始终跳过。`,
      buttons: applicable.length ? ['取消', '导入档案'] : ['完成'], defaultId: applicable.length ? 1 : 0, cancelId: 0, noLink: true,
    });
    if (applicable.length && confirmed.response !== 1) return { canceled: true };
    const result = await cliUsage.importArchives(payload, path.basename(filePath));
    archivesChanged();
    return result;
  });
  ipcMain.handle('data:export', async (_event, options = {}) => {
    const state = migrateState(store.loadState());
    if (!state) throw new Error('桌面状态尚未初始化');
    const includeCredentials = options?.includeCredentials !== false;
    const pkg = buildExportPackage(
      cleanState(state),
      store.loadHistory(),
      store.loadCycles(),
      includeCredentials ? accountSecretMap(state.accounts) : null,
      { includeCredentials, builtinProviderIds },
    );
    const result = await dialog.showSaveDialog(dataDialogOwner(), {
      title: '导出 Quota Desk 数据',
      defaultPath: path.join(app.getPath('documents'), `Quota-Desk-backup-${exportFileStamp()}.json`),
      filters: [{ name: 'Quota Desk 数据', extensions: ['json'] }, { name: '所有文件', extensions: ['*'] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    try {
      const tempPath = `${result.filePath}.tmp`;
      fs.writeFileSync(tempPath, JSON.stringify(pkg, null, 2), 'utf8');
      fs.renameSync(tempPath, result.filePath);
    } catch (error) {
      try { fs.rmSync(`${result.filePath}.tmp`, { force: true }); } catch {}
      throw new Error(`导出数据失败：${error.message}`);
    }
    const accounts = (pkg.state?.accounts || []).length;
    const providers = (pkg.state?.providers || []).length;
    const historyPoints = Object.values(pkg.history || {}).reduce((sum, points) => sum + (Array.isArray(points) ? points.length : 0), 0);
    return { ok: true, path: result.filePath, counts: { accounts, providers, historyPoints, includesCredentials: Boolean(pkg.credentials) } };
  });
  ipcMain.handle('data:import', async () => {
    const result = await dialog.showOpenDialog(dataDialogOwner(), {
      title: '导入 Quota Desk 数据',
      properties: ['openFile'],
      filters: [{ name: 'Quota Desk 数据', extensions: ['json'] }, { name: '所有文件', extensions: ['*'] }],
    });
    if (result.canceled || !result.filePaths?.[0]) return { canceled: true };
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(result.filePaths[0], 'utf8'));
    } catch (error) {
      throw new Error(`无法读取数据文件：${error.message}`);
    }
    const validation = validateExportPackage(payload, { builtinProviderIds });
    if (!validation.ok) throw new Error(`数据文件无效：${validation.errors.join('；')}`);
    const current = migrateState(store.loadState()) || { accounts: [], providers: [], settings: {}, lastSync: new Date().toISOString() };
    const merged = mergeImportPackage(
      cleanState(current),
      store.loadHistory(),
      store.loadCycles(),
      payload,
      { builtinProviderIds, currentCredentials: accountSecretMap(current.accounts) },
    );
    const credentialIdsBeforeImport = new Set(Object.keys(store.loadCredentials()));
    const stats = merged.stats || {};
    const confirm = await dialog.showMessageBox(dataDialogOwner(), {
      type: 'question',
      title: '确认导入数据',
      message: '将合并 Quota Desk 数据',
      detail: `${importStatsText(stats)}。当前数据会保留，重复项目不会覆盖。${payload.credentials ? '\n文件包含账号凭据，请确认文件来源可信。' : ''}`,
      buttons: ['导入', '取消'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (confirm.response !== 0) return { canceled: true, stats };
    const importedCredentials = payload.credentials || {};
    let credentialsFailed = 0;
    for (const [sourceId, secret] of Object.entries(importedCredentials)) {
      const accountId = merged.accountIdMap?.[sourceId];
      if (!accountId || credentialIdsBeforeImport.has(accountId)) continue;
      if (!secret || (!String(secret.credential || '').trim() && !Object.values(secret.variables || {}).some((value) => String(value || '').trim()))) continue;
      try { store.saveCredential(accountId, secret.credential || '', secret.variables || {}); credentialIdsBeforeImport.add(accountId); }
      catch (error) { credentialsFailed += 1; console.warn('[Quota Desk] 导入账号凭据失败', accountId, error.message); }
    }
    store.saveHistory(merged.history);
    store.saveCycles(merged.cycles);
    const importedIds = new Set((payload.state?.accounts || []).map((account) => merged.accountIdMap?.[account.id]).filter(Boolean));
    const saved = store.saveState(cleanState({
      ...merged.state,
      accounts: restoredUsageConnections(merged.state.accounts, importedIds).map((account) => importedIds.has(account.id) && !current.accounts.some((item) => item.id === account.id)
        ? { ...account, status: 'warning', lastError: '等待首次刷新', lastChecked: null }
        : account),
      settings: current.settings,
      lastSync: new Date().toISOString(),
    }));
    const savedIds = new Set((saved.accounts || []).map((account) => account.id));
    store.pruneCyclesAccounts([...savedIds]);
    applyProxySetting();
    schedulePolling();
    refreshLiveIdentities();
    sendState(saved);
    refreshTray();
    return { ok: true, path: result.filePaths[0], stats: { ...stats, credentialsFailed }, state: { ...saved, runtime: runtimeStatus() } };
  });
  ipcMain.handle('usage:get', async (_event, accountId, options = {}) => queryProviderUsage(String(accountId || ''), options));
  ipcMain.handle('usage:connect', async (_event, accountId) => connectProviderUsage(String(accountId || '')));
  ipcMain.handle('usage:disconnect', (_event, accountId) => {
    const id = String(accountId || '');
    const state = migrateState(store.loadState());
    const account = (state?.accounts || []).find((item) => item.id === id);
    if (!account) throw new Error('找不到要断开连接的账号');
    if (!PROVIDER_USAGE_CONFIGS[account.providerId]) throw new Error('该厂商没有可断开的官方账号登录');
    return disconnectProviderUsage(id);
  });
  ipcMain.handle('history:clear', () => { store.clearHistory(); return store.clearCycles(); });
  // 周期浪费档案：永久保留，不受历史保留时长影响
  ipcMain.handle('cycles:get', (_event, accountId) => store.getCycles(String(accountId || '')));
  ipcMain.handle('quota:test-account', async (_event, accountId) => {
    // 手动测试 / 刷新是用户的明确意愿：清掉该账号的限流冷却，立即真试一次
    const current = migrateState(store.loadState());
    const currentAccount = (current?.accounts || []).find((item) => item.id === accountId);
    const currentProvider = currentAccount && (current?.providers || []).find((item) => item.id === currentAccount.providerId);
    const cliKind = currentAccount && (currentProvider?.requestConfig?.adapterMode || currentProvider?.adapter || currentProvider?.id);
    if (cliKind && CLI_KINDS.includes(cliKind)) {
      const resolvedAuth = resolveCliAuth(cliKind, store.getSecrets(accountId).variables)?.auth;
      clearCooldownForAuth(cliKind, resolvedAuth);
      if (cliKind === 'antigravity') clearAntigravitySignInHold(resolvedAuth);
    }
    const state = await pollState([accountId], { manual: true });
    const account = state.accounts.find((item) => item.id === accountId);
    if (!account) throw new Error('找不到要测试的账号');
    return {
      ok: account.status === 'active',
      message: account.status === 'active' ? formatWindowSummary(account.windows) : account.lastError,
      checkedAt: account.lastChecked,
      state: { ...state, runtime: runtimeStatus() },
    };
  });
  // 表单草稿连通性测试：不保存账号/凭据，直接按草稿跑一次查询；留空的凭据/密钥回退到已存值
  ipcMain.handle('quota:test-draft', async (_event, { accountId, account, providerId, credential, secretVariables }) => {
    const state = migrateState(store.loadState());
    const provider = (state?.providers || []).find((item) => item.id === providerId);
    if (!provider) throw new Error('找不到厂商配置');
    let secret = String(credential || '').trim();
    const secrets = { ...(secretVariables || {}) };
    if (accountId) {
      const stored = store.getSecrets(accountId);
      if (!secret) secret = stored.credential || '';
      for (const [key, value] of Object.entries(stored.variables || {})) {
        if (!String(secrets[key] || '').trim()) secrets[key] = value;
      }
    }
    const checkedAt = new Date().toISOString();
    try {
      const agyProxy = (provider?.requestConfig?.adapterMode || provider?.adapter) === 'antigravity'
        ? await resolveAgyProxyConfig()
        : undefined;
      const windows = await queryAccount({ ...(account || {}), providerId }, provider, secret, net.fetch, secrets, {
        // 已保存的账号在草稿测试中续期成功也要落盘，避免白白消耗一次 refresh；
        // 重试时同样重取凭据，防止用已轮换的旧 refresh_token 二次续期
        onCliAuth: accountId ? ({ kind, next, previous, source }) => persistCliAuthUpdate(accountId, { kind, next, previous, source }) : undefined,
        getSecretVariables: accountId ? () => ({ ...store.getSecrets(accountId).variables, ...Object.fromEntries(Object.entries(secrets).filter(([, value]) => String(value || '').trim())) }) : undefined,
        proxyConfig: agyProxy,
        manual: true,
      });
      return { ok: true, message: formatWindowSummary(windows), checkedAt };
    } catch (error) {
      return { ok: false, message: error.message, checkedAt };
    }
  });
  ipcMain.handle('widget:set-visible', (_event, visible) => setWidgetVisible(Boolean(visible)));
  ipcMain.handle('widget:get-visible', () => Boolean(widgetWindow?.isVisible()));
  ipcMain.handle('window:open-main', () => { showMainWindow(); return true; });
  // Electron 43 默认级别的 setAlwaysOnTop 不生效，置顶/取消固定都要显式传级别（见 ensureWidgetOnTop 注释）
  ipcMain.handle('window:toggle-pin', () => { if (!mainWindow) return false; const next = !mainWindow.isAlwaysOnTop(); mainWindow.setAlwaysOnTop(next, 'screen-saver'); if (next) ensureWidgetOnTop(); return next; });
  ipcMain.handle('window:get-pin', () => Boolean(mainWindow?.isAlwaysOnTop()));
  ipcMain.handle('window:close-main', () => { mainWindow?.hide(); return true; });
  ipcMain.handle('window:toggle-maximize', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    if (mainWindow.isMaximized()) mainWindow.unmaximize(); else mainWindow.maximize();
    return mainWindow.isMaximized();
  });
  ipcMain.handle('window:get-maximized', () => Boolean(mainWindow?.isMaximized()));
  // 恢复默认窗口大小：退出最大化后回到 520×470 并锚回工作区右下角（与首次启动一致）
  ipcMain.handle('window:reset-size', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    const area = screen.getPrimaryDisplay().workArea;
    mainWindow.setBounds({
      x: area.x + area.width - MAIN_WINDOW_MIN.width,
      y: area.y + area.height - MAIN_WINDOW_MIN.height,
      width: MAIN_WINDOW_MIN.width,
      height: MAIN_WINDOW_MIN.height,
    });
    return true;
  });
  // 测试版在版本号上带 -test 后缀,设置页里肉眼就能分清当前跑的是哪个构建
  ipcMain.handle('app:get-version', () => {
    const label = require('../package.json').qdTestBuildLabel;
    return IS_TEST_BUILD ? `${app.getVersion()}-test${label ? ` (${label})` : ''}` : app.getVersion();
  });
  ipcMain.handle('devtools:toggle', () => toggleDevTools(mainWindow));
  ipcMain.handle('app:get-auto-launch', () => getAutoLaunch());
  ipcMain.handle('app:set-auto-launch', (_event, enabled) => { const result = setAutoLaunch(enabled); refreshTray(); return result; });
  ipcMain.handle('app:set-auto-update', (_event, enabled) => { setAutoUpdateEnabled(Boolean(enabled)); return true; });
  // 从本机 CLI 登录导入：把当前 live 登录快照为独立账号（多账号监控的基础）。
  // 只下发指纹/展示名，token 全程留在主进程；force: true 绕过 60 秒凭据管理器缓存，刚切号立刻可见
  ipcMain.handle('cli:read-live', () => Object.fromEntries(CLI_KINDS.map((kind) => {
    const auth = readLiveAuth(kind, { force: true });
    const identity = auth && cliIdentity(kind, auth);
    return [kind, identity ? { ok: true, display: identity.display, fingerprint: identity.fingerprint } : { ok: false }];
  })));
  ipcMain.handle('cli:import-live', async (_event, kind, options = {}) => {
    if (!CLI_KINDS.includes(kind)) throw new Error('不支持的 CLI 类型');
    const state = migrateState(store.loadState());
    if (!state) throw new Error('桌面状态尚未初始化');
    const provider = (state.providers || []).find((item) => item.id === kind);
    if (!provider) throw new Error(`找不到厂商配置：${kind}`);
    const auth = readLiveAuth(kind, { force: true });
    const identity = auth && cliIdentity(kind, auth);
    if (!identity) {
      throw new Error(kind === 'codex'
        ? '本机没有可导入的 Codex ChatGPT 登录（当前可能切到了中转 profile，请先切回官方登录再导入）'
        : `本机没有可导入的 ${provider.name} 登录，请先在对应 CLI 登录`);
    }
    if (kind === 'antigravity') clearAntigravitySignInHold(auth);
    const reloginId = String(options?.accountId || '').trim();
    if (reloginId) {
      const target = (state.accounts || []).find((account) => account.id === reloginId && account.providerId === kind);
      if (!target) throw new Error(`找不到要重新导入的 ${provider.name} 账号`);
      const conflict = (state.accounts || []).find((account) => account.id !== reloginId
        && account.providerId === kind && account.cliAuthSource === 'snapshot' && account.cliFingerprint === identity.fingerprint);
      if (conflict) return { imported: 0, duplicate: true, name: conflict.name, state: migrateState(store.loadState()) };
      store.saveCredential(reloginId, '', { [SNAPSHOT_KEY]: JSON.stringify(auth) });
      const customName = String(options?.name || '').trim();
      const customTags = Array.isArray(options?.tags) ? options.tags.map((tag) => String(tag).trim()).filter(Boolean) : null;
      const switchedAccount = Boolean(identity.fingerprint && target.cliFingerprint && identity.fingerprint !== target.cliFingerprint);
      const nextIdentity = (switchedAccount || !target.identity || target.identity.startsWith('…'))
        ? (identity.display || target.identity)
        : target.identity;
      const updatedAccounts = (state.accounts || []).map((account) => account.id === reloginId
        ? {
          ...account,
          identity: nextIdentity,
          ...(switchedAccount ? { identityLocked: false } : {}),
          ...(customName ? { name: customName } : {}),
          ...(customTags ? { tags: customTags } : {}),
          cliAuthSource: 'snapshot',
          cliFingerprint: identity.fingerprint,
          status: 'active',
          authStatus: null,
          lastError: null,
        }
        : account);
      const saved = store.saveState(cleanState({ ...state, accounts: updatedAccounts }));
      sendState(saved);
      await pollState([reloginId], { manual: true }).catch(() => {});
      return { imported: 1, duplicate: false, relogin: true, name: customName || target.name, display: identity.display || '', state: migrateState(store.loadState()) };
    }
    // 指纹去重：同一登录已收录为独立账号时不重复导入；若存在同指纹的本机 live 镜像账号（如历史 Antigravity），原地升级为快照
    const existing = (state.accounts || []).find((account) => account.providerId === kind && account.cliAuthSource === 'snapshot' && account.cliFingerprint === identity.fingerprint);
    if (existing) return { imported: 0, duplicate: true, name: existing.name, state: migrateState(store.loadState()) };
    const existingMirror = kind === 'antigravity'
      ? (state.accounts || []).find((account) => account.providerId === kind && account.cliAuthSource === 'live' && account.cliFingerprint === identity.fingerprint)
      : null;
    if (existingMirror) {
      store.saveCredential(existingMirror.id, '', { [SNAPSHOT_KEY]: JSON.stringify(auth) });
      const customName = String(options?.name || '').trim();
      const customTags = Array.isArray(options?.tags) && options.tags.length ? options.tags.map((tag) => String(tag).trim()).filter(Boolean) : null;
      const updatedAccounts = (state.accounts || []).map((account) => account.id === existingMirror.id
        ? {
          ...account,
          ...(customName ? { name: customName } : {}),
          ...(customTags ? { tags: customTags } : {}),
          identity: account.identity || identity.display || '',
          cliAuthSource: 'snapshot',
          cliFingerprint: identity.fingerprint,
          status: 'active',
          authStatus: null,
          lastError: null,
        }
        : account);
      const saved = store.saveState(cleanState({ ...state, accounts: updatedAccounts }));
      sendState(saved);
      await pollState([existingMirror.id], { manual: true }).catch(() => {});
      return { imported: 1, duplicate: false, upgraded: true, name: customName || existingMirror.name, display: identity.display || '', state: migrateState(store.loadState()) };
    }
    const id = `cli-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    store.saveCredential(id, '', { [SNAPSHOT_KEY]: JSON.stringify(auth) });
    const windowKeys = provider.requestConfig?.windows?.length ? provider.requestConfig.windows : ['five_hour', 'weekly'];
    // 账号信息来自导入表单：账号名默认就是渠道名（如 Codex），标识固定为登录邮箱，标签用户可编辑
    const customName = String(options?.name || '').trim();
    const customTags = (Array.isArray(options?.tags) ? options.tags : []).map((tag) => String(tag).trim()).filter(Boolean);
    const account = {
      id,
      providerId: kind,
      name: customName || provider.name,
      identity: identity.display || '',
      tags: customTags,
      cliAuthSource: 'snapshot',
      cliFingerprint: identity.fingerprint,
      windowKeys,
      windows: [],
      status: 'active',
      lastError: null,
      lastChecked: null,
      lastTestAt: null,
    };
    const saved = store.saveState(cleanState({ ...state, accounts: [...(state.accounts || []), account] }));
    sendState(saved);
    await pollState([id], { manual: true }).catch(() => {});
    return { imported: 1, duplicate: false, name: account.name, display: identity.display || '', state: migrateState(store.loadState()) };
  });
  // ── Antigravity 独立 Google 账号登录（隔离 HOME + agy acp --login）──
  // 无需在 Antigravity 桌面版切换账号即可直接收录第 2 个及更多 Google 账号；
  // 令牌全程只留在主进程，渲染层只拿到 Google 登录链接与邮箱展示名。
  const agyLoginCleaner = setInterval(() => {
    for (const [key, entry] of antigravityPendingLogins) {
      if (Date.now() - entry.createdAt > 15 * 60_000) {
        entry.cancel?.().catch?.(() => {});
        antigravityPendingLogins.delete(key);
      }
    }
  }, 60_000);
  agyLoginCleaner.unref?.();

  ipcMain.handle('antigravity:login-start', async () => {
    const proxyConfig = await resolveAgyProxyConfig();
    const session = await startAntigravityCliLogin({ proxyConfig });
    const key = crypto.randomBytes(12).toString('hex');
    antigravityPendingLogins.set(key, { ...session, createdAt: Date.now() });
    return { key, url: session.url };
  });
  ipcMain.handle('antigravity:login-submit', async (_event, key, code) => {
    const k = String(key || '');
    const entry = antigravityPendingLogins.get(k);
    if (!entry || !entry.finish) throw new Error('登录会话已失效，请重新获取登录链接');
    let result;
    try {
      result = await entry.finish(code);
    } catch (error) {
      antigravityPendingLogins.delete(k);
      throw error;
    }
    const identity = result?.auth && cliIdentity('antigravity', result.auth);
    if (!identity) {
      antigravityPendingLogins.delete(k);
      throw new Error('Google 授权信息不完整，请重新登录');
    }
    entry.auth = result.auth;
    entry.display = identity.display;
    entry.fingerprint = identity.fingerprint;
    entry.finish = null;
    entry.cancel = null;
    return { ok: true, display: identity.display || '', fingerprint: identity.fingerprint };
  });
  ipcMain.handle('antigravity:login-cancel', async (_event, key) => {
    const k = String(key || '');
    const entry = antigravityPendingLogins.get(k);
    antigravityPendingLogins.delete(k);
    if (entry?.cancel) await entry.cancel().catch(() => {});
    return true;
  });
  ipcMain.handle('antigravity:login-import', async (_event, key, options = {}) => {
    const k = String(key || '');
    const entry = antigravityPendingLogins.get(k);
    antigravityPendingLogins.delete(k);
    if (!entry?.auth) throw new Error('授权会话已失效，请重新获取登录链接');
    const state = migrateState(store.loadState());
    if (!state) throw new Error('桌面状态尚未初始化');
    const provider = (state.providers || []).find((item) => item.id === 'antigravity');
    if (!provider) throw new Error('找不到厂商配置：antigravity');
    const identity = cliIdentity('antigravity', entry.auth);
    if (!identity) throw new Error('Antigravity 授权信息不完整，请重新登录');
    clearAntigravitySignInHold(entry.auth);
    const reloginId = String(options?.accountId || '').trim();
    if (reloginId) {
      const target = (state.accounts || []).find((account) => account.id === reloginId && account.providerId === 'antigravity');
      if (!target) throw new Error('找不到要重新登录的 Antigravity 账号');
      const conflict = (state.accounts || []).find((account) => account.id !== reloginId
        && account.providerId === 'antigravity' && account.cliAuthSource === 'snapshot' && account.cliFingerprint === identity.fingerprint);
      if (conflict) return { imported: 0, duplicate: true, name: conflict.name, state: migrateState(store.loadState()) };
      store.saveCredential(reloginId, '', { [SNAPSHOT_KEY]: JSON.stringify(entry.auth) });
      const customName = String(options?.name || '').trim();
      const customTags = Array.isArray(options?.tags) ? options.tags.map((tag) => String(tag).trim()).filter(Boolean) : null;
      const switchedAccount = Boolean(identity.fingerprint && target.cliFingerprint && identity.fingerprint !== target.cliFingerprint);
      const nextIdentity = (switchedAccount || !target.identity || target.identity.startsWith('…'))
        ? (identity.display || target.identity)
        : target.identity;
      const updatedAccounts = (state.accounts || []).map((account) => account.id === reloginId
        ? {
          ...account,
          identity: nextIdentity,
          ...(switchedAccount ? { identityLocked: false } : {}),
          ...(customName ? { name: customName } : {}),
          ...(customTags ? { tags: customTags } : {}),
          cliAuthSource: 'snapshot',
          cliFingerprint: identity.fingerprint,
          status: 'active',
          authStatus: null,
          lastError: null,
        }
        : account);
      const saved = store.saveState(cleanState({ ...state, accounts: updatedAccounts }));
      sendState(saved);
      await pollState([reloginId], { manual: true }).catch(() => {});
      return { imported: 1, duplicate: false, relogin: true, name: customName || target.name, display: identity.display || '', state: migrateState(store.loadState()) };
    }
    const existing = (state.accounts || []).find((account) => account.providerId === 'antigravity' && account.cliAuthSource === 'snapshot' && account.cliFingerprint === identity.fingerprint);
    if (existing) return { imported: 0, duplicate: true, name: existing.name, state: migrateState(store.loadState()) };
    const existingMirror = (state.accounts || []).find((account) => account.providerId === 'antigravity' && account.cliAuthSource === 'live' && account.cliFingerprint === identity.fingerprint);
    if (existingMirror) {
      store.saveCredential(existingMirror.id, '', { [SNAPSHOT_KEY]: JSON.stringify(entry.auth) });
      const customName = String(options?.name || '').trim();
      const customTags = Array.isArray(options?.tags) && options.tags.length ? options.tags.map((tag) => String(tag).trim()).filter(Boolean) : null;
      const updatedAccounts = (state.accounts || []).map((account) => account.id === existingMirror.id
        ? {
          ...account,
          ...(customName ? { name: customName } : {}),
          ...(customTags ? { tags: customTags } : {}),
          identity: account.identity || identity.display || '',
          cliAuthSource: 'snapshot',
          cliFingerprint: identity.fingerprint,
          status: 'active',
          authStatus: null,
          lastError: null,
        }
        : account);
      const saved = store.saveState(cleanState({ ...state, accounts: updatedAccounts }));
      sendState(saved);
      await pollState([existingMirror.id], { manual: true }).catch(() => {});
      return { imported: 1, duplicate: false, upgraded: true, name: customName || existingMirror.name, display: identity.display || '', state: migrateState(store.loadState()) };
    }
    const id = `cli-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    store.saveCredential(id, '', { [SNAPSHOT_KEY]: JSON.stringify(entry.auth) });
    const windowKeys = provider.requestConfig?.windows?.length ? provider.requestConfig.windows : ['agy_gemini_5h', 'agy_gemini_7d', 'agy_claudegpt_5h', 'agy_claudegpt_7d'];
    const customName = String(options?.name || '').trim();
    const customTags = (Array.isArray(options?.tags) ? options.tags : []).map((tag) => String(tag).trim()).filter(Boolean);
    const account = {
      id,
      providerId: 'antigravity',
      name: customName || provider.name,
      identity: identity.display || '',
      tags: customTags,
      cliAuthSource: 'snapshot',
      cliFingerprint: identity.fingerprint,
      windowKeys,
      windows: [],
      status: 'active',
      lastError: null,
      lastChecked: null,
      lastTestAt: null,
    };
    const saved = store.saveState(cleanState({ ...state, accounts: [...(state.accounts || []), account] }));
    sendState(saved);
    await pollState([id], { manual: true }).catch(() => {});
    return { imported: 1, duplicate: false, name: account.name, display: identity.display || '', state: migrateState(store.loadState()) };
  });
  // ── GitHub Copilot 设备码登录（github.com OAuth Device Flow）──
  // VS Code Copilot 同款 client：用户在浏览器打开 github.com/login/device 输入设备码授权。
  // 换取的 OAuth user token（ghu_）长期有效、无 refresh_token，快照为独立账号；令牌全程
  // 只留在主进程，渲染层只拿设备码与登录名。设备码有效期约 15 分钟，过期作废重发。
  const copilotPendingDevices = new Map(); // device_code → { userCode, verificationUri, interval, auth?, createdAt }
  const copilotDeviceCleaner = setInterval(() => {
    for (const [code, entry] of copilotPendingDevices) {
      if (Date.now() - entry.createdAt > 15 * 60_000) copilotPendingDevices.delete(code);
    }
  }, 60_000);
  copilotDeviceCleaner.unref?.();

  const postGithubDeviceAuth = async (url, form) => {
    const response = await net.fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'User-Agent': 'quota-desk-copilot-login' },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(15_000),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`GitHub 授权接口返回 HTTP ${response.status}`);
    return payload;
  };

  ipcMain.handle('copilot:device-start', async () => {
    let payload;
    try {
      payload = await postGithubDeviceAuth(COPILOT_DEVICE_CODE_URL, { client_id: COPILOT_CLIENT_ID, scope: COPILOT_SCOPE });
    } catch (error) { throw new Error(`创建 GitHub 设备码失败：${error.message}`); }
    const key = typeof payload?.device_code === 'string' ? payload.device_code : '';
    const userCode = typeof payload?.user_code === 'string' ? payload.user_code : '';
    if (!key || !userCode) throw new Error('GitHub 设备码响应不完整');
    const verificationUri = /^https:\/\/github\.com\//.test(String(payload?.verification_uri || '')) ? payload.verification_uri : 'https://github.com/login/device';
    const interval = Math.min(30, Math.max(1, Math.round(Number(payload?.interval) || 5)));
    copilotPendingDevices.set(key, { userCode, verificationUri, interval, createdAt: Date.now() });
    return { key, userCode, verificationUri, interval };
  });
  ipcMain.handle('copilot:device-poll', async (_event, key) => {
    const entry = copilotPendingDevices.get(String(key || ''));
    if (!entry) return { status: 'expired' };
    let payload;
    try {
      payload = await postGithubDeviceAuth(COPILOT_TOKEN_URL, { client_id: COPILOT_CLIENT_ID, device_code: String(key || ''), grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
    } catch (error) {
      // 轮询请求本身失败（超时/连接被重置等）：按 pending 返回并带上可读错误，
      // 由面板显示在状态行——授权码仍有效，网络恢复后自动继续轮询
      const raw = String(error?.message || error || '');
      const text = /abort|timeout/i.test(raw) ? '请求 github.com 超时' : /failed|fetch|reset|ERR_/i.test(raw) ? '连接 github.com 失败' : raw.slice(0, 80);
      return { status: 'pending', error: text };
    }
    const token = typeof payload?.access_token === 'string' ? payload.access_token : '';
    if (token) {
      // 授权成功：顺手读一次 GitHub 用户信息作为账号标识（read:user 已授权），失败不阻塞
      const auth = { oauth_token: token };
      try {
        const userResponse = await net.fetch('https://api.github.com/user', {
          headers: { Authorization: `token ${token}`, Accept: 'application/json', 'User-Agent': 'quota-desk-copilot-login' },
          signal: AbortSignal.timeout(15_000),
        });
        if (userResponse.ok) {
          const user = await userResponse.json();
          if (typeof user?.login === 'string' && user.login) auth.login = user.login;
          if (user?.id !== undefined && user?.id !== null) auth.userId = String(user.id);
        }
      } catch {}
      entry.auth = auth;
      const identity = cliIdentity('copilot', auth);
      return { status: 'success', display: identity?.display || '' };
    }
    if (payload?.error === 'slow_down') return { status: 'pending', error: 'slow_down' };
    if (payload?.error === 'authorization_pending') return { status: 'pending' };
    if (payload?.error === 'access_denied') return { status: 'denied' };
    if (payload?.error === 'expired_token') { copilotPendingDevices.delete(String(key || '')); return { status: 'expired' }; }
    return { status: 'pending', error: payload?.error || '' };
  });
  ipcMain.handle('copilot:device-import', async (_event, key, options = {}) => {
    const entry = copilotPendingDevices.get(String(key || ''));
    copilotPendingDevices.delete(String(key || ''));
    if (!entry?.auth) throw new Error('授权会话已失效，请重新获取设备码');
    const state = migrateState(store.loadState());
    if (!state) throw new Error('桌面状态尚未初始化');
    const provider = (state.providers || []).find((item) => item.id === 'copilot');
    if (!provider) throw new Error('找不到厂商配置：copilot');
    const identity = cliIdentity('copilot', entry.auth);
    if (!identity) throw new Error('GitHub 授权信息不完整，请重新登录');
    // 重新授权已有账号（令牌吊销后的「重新授权」）：新快照写回原账号，配置全部保留；
    // 授权的 GitHub 账号属于另一个已收录账号时拒绝覆盖，避免两个账号共用同一份登录
    const reloginId = String(options?.accountId || '');
    if (reloginId) {
      const target = (state.accounts || []).find((account) => account.id === reloginId && account.providerId === 'copilot');
      if (!target) throw new Error('找不到要重新授权的 GitHub Copilot 账号');
      const conflict = (state.accounts || []).find((account) => account.id !== reloginId && account.providerId === 'copilot' && account.cliAuthSource === 'snapshot' && account.cliFingerprint === identity.fingerprint);
      if (conflict) return { imported: 0, duplicate: true, name: conflict.name, state: migrateState(store.loadState()) };
      store.saveCredential(reloginId, '', { [SNAPSHOT_KEY]: JSON.stringify(entry.auth) });
      const customName = String(options?.name || '').trim();
      const customTags = Array.isArray(options?.tags) ? options.tags.map((tag) => String(tag).trim()).filter(Boolean) : null;
      const nextIdentity = (!target.identity || target.identity.startsWith('…')) ? (identity.display || target.identity) : target.identity;
      const updatedAccounts = (state.accounts || []).map((account) => account.id === reloginId
        ? { ...account, identity: nextIdentity, ...(customName ? { name: customName } : {}), ...(customTags ? { tags: customTags } : {}), cliAuthSource: 'snapshot', cliFingerprint: identity.fingerprint, status: 'active', lastError: null }
        : account);
      const saved = store.saveState(cleanState({ ...state, accounts: updatedAccounts }));
      sendState(saved);
      await pollState([reloginId]).catch(() => {});
      return { imported: 1, duplicate: false, relogin: true, name: customName || target.name, display: identity.display || '', state: migrateState(store.loadState()) };
    }
    // 指纹去重：同一 GitHub 账号已收录时不重复导入
    const existing = (state.accounts || []).find((account) => account.providerId === 'copilot' && account.cliAuthSource === 'snapshot' && account.cliFingerprint === identity.fingerprint);
    if (existing) return { imported: 0, duplicate: true, name: existing.name, state: migrateState(store.loadState()) };
    const id = `copilot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    store.saveCredential(id, '', { [SNAPSHOT_KEY]: JSON.stringify(entry.auth) });
    const customName = String(options?.name || '').trim();
    const customTags = (Array.isArray(options?.tags) ? options.tags : []).map((tag) => String(tag).trim()).filter(Boolean);
    const account = {
      id,
      providerId: 'copilot',
      name: customName || provider.name,
      identity: identity.display || '',
      tags: customTags,
      cliAuthSource: 'snapshot',
      cliFingerprint: identity.fingerprint,
      windowKeys: provider.requestConfig?.windows?.length ? provider.requestConfig.windows : ['monthly'],
      windows: [],
      status: 'active',
      lastError: null,
      lastChecked: null,
      lastTestAt: null,
    };
    const saved = store.saveState(cleanState({ ...state, accounts: [...(state.accounts || []), account] }));
    sendState(saved);
    await pollState([id]).catch(() => {});
    return { imported: 1, duplicate: false, name: account.name, display: identity.display || '', state: migrateState(store.loadState()) };
  });
  // ── Kimi 订阅扫码登录（auth.kimi.com account.gateway.v1.AuthService，connect-rpc + JSON）──
  // 二维码内容是 kimi.com 的网页链接（微信 / Kimi App 扫码确认），登录成功后网页会话的
  // token bundle 快照为独立账号；与 CLI 导入一致，token 全程只留在主进程，不进渲染层。
  const KIMI_QR_REGIONS = [
    { authHost: 'https://auth.kimi.com', site: 'https://www.kimi.com' },
    { authHost: 'https://auth.kimi.ai', site: 'https://www.kimi.ai' },
  ];
  const KIMI_BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36';
  // code → { authHost, site, auth?, createdAt }；扫码会话只保留 10 分钟
  const kimiPendingQr = new Map();
  const kimiQrCleaner = setInterval(() => {
    for (const [code, entry] of kimiPendingQr) {
      if (Date.now() - entry.createdAt > 10 * 60_000) kimiPendingQr.delete(code);
    }
  }, 60_000);
  kimiQrCleaner.unref?.();

  const postKimiConnect = async (authHost, servicePath, body) => {
    const response = await net.fetch(`${authHost.replace(/\/$/, '')}${servicePath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': KIMI_BROWSER_UA },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(15_000),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`Kimi 登录接口返回 HTTP ${response.status}`);
    return payload;
  };
  const kimiDeviceId = () => Array.from(crypto.randomBytes(10)).map((byte) => byte % 10).join('');

  ipcMain.handle('kimi:qr-start', async () => {
    let lastError = null;
    for (const region of KIMI_QR_REGIONS) {
      try {
        const payload = await postKimiConnect(region.authHost, '/api/account.gateway.v1.AuthService/CreateLoginQRCode', {});
        const code = typeof payload?.code === 'string' ? payload.code : '';
        if (!code) throw new Error('二维码响应中没有 code');
        kimiPendingQr.set(code, { ...region, createdAt: Date.now() });
        return { code, qr: `${region.site}/wechat/mp/auth?id=${encodeURIComponent(code)}&device_id=${kimiDeviceId()}` };
      } catch (error) { lastError = error; }
    }
    throw new Error(`创建 Kimi 登录二维码失败：${lastError?.message || '网络错误'}`);
  });
  ipcMain.handle('kimi:qr-poll', async (_event, code) => {
    const entry = kimiPendingQr.get(String(code || ''));
    if (!entry) return { status: 'expired' };
    let payload;
    try { payload = await postKimiConnect(entry.authHost, '/api/account.gateway.v1.AuthService/GetLoginQRCodeStatus', { code }); }
    catch (error) { return { status: 'pending', error: error.message }; }
    const raw = String(payload?.status || '');
    if (raw === 'STATUS_SUCCESS' && payload?.accessToken && payload?.refreshToken) {
      // 登录成功：令牌暂存主进程内存，等渲染层带着账号名/标签来导入
      entry.auth = { accessToken: payload.accessToken, refreshToken: payload.refreshToken, userId: String(payload.userId || ''), authHost: entry.authHost };
      const identity = cliIdentity('kimi', entry.auth);
      return { status: 'success', display: identity?.display || '' };
    }
    if (raw === 'STATUS_EXPIRED') { kimiPendingQr.delete(String(code)); return { status: 'expired' }; }
    return { status: raw === 'STATUS_SCANNED' ? 'scanned' : 'pending' };
  });
  ipcMain.handle('kimi:qr-import', async (_event, code, options = {}) => {
    const entry = kimiPendingQr.get(String(code || ''));
    kimiPendingQr.delete(String(code || ''));
    if (!entry?.auth) throw new Error('登录会话已失效，请重新扫码');
    const state = migrateState(store.loadState());
    if (!state) throw new Error('桌面状态尚未初始化');
    const provider = (state.providers || []).find((item) => item.id === 'kimi-subscription');
    if (!provider) throw new Error('找不到厂商配置：kimi-subscription');
    const identity = cliIdentity('kimi', entry.auth);
    if (!identity) throw new Error('Kimi 登录信息不完整，请重新扫码');
    // 重新登录已有账号（token 失效后的「重新扫码」）：新快照写回原账号，配置全部保留；
    // 扫出来的登录属于另一个已收录账号时拒绝覆盖，避免两个账号共用同一份登录
    const reloginId = String(options?.accountId || '');
    if (reloginId) {
      const target = (state.accounts || []).find((account) => account.id === reloginId && account.providerId === 'kimi-subscription');
      if (!target) throw new Error('找不到要重新登录的 Kimi 订阅账号');
      const conflict = (state.accounts || []).find((account) => account.id !== reloginId && account.providerId === 'kimi-subscription' && account.cliAuthSource === 'snapshot' && account.cliFingerprint === identity.fingerprint);
      if (conflict) return { imported: 0, duplicate: true, name: conflict.name, state: migrateState(store.loadState()) };
      store.saveCredential(reloginId, '', { [SNAPSHOT_KEY]: JSON.stringify(entry.auth) });
      // 账号名 / 标签允许在重登弹窗里顺手改（留空 / 未传则保留原值）
      const customName = String(options?.name || '').trim();
      const customTags = Array.isArray(options?.tags) ? options.tags.map((tag) => String(tag).trim()).filter(Boolean) : null;
      // 自动生成的标识（… 尾号）跟随新登录更新，用户手填的标识不动
      const nextIdentity = (!target.identity || target.identity.startsWith('…')) ? (identity.display || target.identity) : target.identity;
      // API Key 账号扫码升级为订阅模式：补上月订阅窗口（API Key 保留用于 cc-switch 导入去重）
      const upgradedWindowKeys = target.cliAuthSource !== 'snapshot' && !(target.windowKeys || []).includes('monthly')
        ? [...(target.windowKeys?.length ? target.windowKeys : ['five_hour', 'weekly']), 'monthly']
        : null;
      const updatedAccounts = (state.accounts || []).map((account) => account.id === reloginId
        ? { ...account, ...(upgradedWindowKeys ? { windowKeys: upgradedWindowKeys } : {}), identity: nextIdentity, ...(customName ? { name: customName } : {}), ...(customTags ? { tags: customTags } : {}), cliAuthSource: 'snapshot', cliFingerprint: identity.fingerprint, status: 'active', lastError: null }
        : account);
      const saved = store.saveState(cleanState({ ...state, accounts: updatedAccounts }));
      sendState(saved);
      await pollState([reloginId]).catch(() => {});
      return { imported: 1, duplicate: false, relogin: true, name: customName || target.name, display: identity.display || '', state: migrateState(store.loadState()) };
    }
    // 指纹去重：同一登录已收录为独立账号时不重复导入
    const existing = (state.accounts || []).find((account) => account.providerId === 'kimi-subscription' && account.cliAuthSource === 'snapshot' && account.cliFingerprint === identity.fingerprint);
    if (existing) return { imported: 0, duplicate: true, name: existing.name, state: migrateState(store.loadState()) };
    const id = `kimi-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    store.saveCredential(id, '', { [SNAPSHOT_KEY]: JSON.stringify(entry.auth) });
    const customName = String(options?.name || '').trim();
    const customTags = (Array.isArray(options?.tags) ? options.tags : []).map((tag) => String(tag).trim()).filter(Boolean);
    const account = {
      id,
      providerId: 'kimi-subscription',
      name: customName || provider.name,
      identity: identity.display || '',
      tags: customTags,
      cliAuthSource: 'snapshot',
      cliFingerprint: identity.fingerprint,
      windowKeys: provider.requestConfig?.windows?.length ? provider.requestConfig.windows : ['five_hour', 'weekly', 'monthly'],
      windows: [],
      status: 'active',
      lastError: null,
      lastChecked: null,
      lastTestAt: null,
    };
    const saved = store.saveState(cleanState({ ...state, accounts: [...(state.accounts || []), account] }));
    sendState(saved);
    await pollState([id]).catch(() => {});
    return { imported: 1, duplicate: false, name: account.name, state: migrateState(store.loadState()) };
  });

  // ── MiMo 官方账号登录（Kimi 扫码同款两步模式）─────────────────────────────
  // 第一步 login-start：弹浏览器窗口实际登录小米账号，捕获的 Cookie 只暂存主进程
  // 内存（顺手读一次邮箱做标识）；第二步 login-import：用户确认账号名/标签后，
  // 由主进程原子建号/回写并立即巡检。账号指纹 = 会话里的 userId Cookie。
  const mimoPendingLogins = new Map();
  const mimoActiveLogins = new Map();
  const mimoUserIdOf = (cookies) => {
    const userId = (Array.isArray(cookies) ? cookies : []).find((cookie) => cookie?.name === 'userId');
    return typeof userId?.value === 'string' ? userId.value.trim().slice(0, 64) : '';
  };
  const mimoLoginDisplay = (entry) => entry.display || (() => {
    const userId = mimoUserIdOf(entry.cookies);
    return userId ? `…${userId.slice(-4)}` : '';
  })();
  const mimoLoginKey = (event, flowId) => {
    const id = String(flowId || '');
    if (!/^[a-z0-9-]{8,100}$/i.test(id)) throw new Error('MiMo 登录流程标识无效');
    return `${event.sender.id}:${id}`;
  };

  ipcMain.handle('mimo:login-start', async (event, flowId) => {
    const ownerKey = mimoLoginKey(event, flowId);
    mimoActiveLogins.get(ownerKey)?.controller.abort();
    const controller = new AbortController();
    const active = { controller };
    mimoActiveLogins.set(ownerKey, active);
    const onDestroyed = () => controller.abort();
    event.sender.once('destroyed', onDestroyed);
    try {
      const config = PROVIDER_USAGE_CONFIGS.mimo;
      // 登录窗口用一次性 draft id：分区是内存态、窗口关闭即清理，不落任何账号数据
      const loginId = `mimo-login-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
      const result = await captureBrowserUsageLogin(config, { accountId: loginId, interactive: true, signal: controller.signal });
      if (!result || controller.signal.aborted) return { cancelled: true };
      let display = '';
      try {
        const profile = await fetchMimoProfile(net.fetch, { cookieHeader: mimoCookieHeader(result.cookies), timeoutMs: 10_000, signal: controller.signal });
        display = profile?.email || '';
      } catch {}
      if (controller.signal.aborted) return { cancelled: true };
      const code = crypto.randomBytes(12).toString('hex');
      mimoPendingLogins.set(code, { cookies: result.cookies, connectedAt: result.validatedAt || new Date().toISOString(), display, createdAt: Date.now(), ownerKey });
      return { code, display };
    } finally {
      event.sender.removeListener('destroyed', onDestroyed);
      if (mimoActiveLogins.get(ownerKey) === active) mimoActiveLogins.delete(ownerKey);
    }
  });

  ipcMain.handle('mimo:login-cancel', (event, { flowId, code } = {}) => {
    const ownerKey = mimoLoginKey(event, flowId);
    const active = mimoActiveLogins.get(ownerKey);
    active?.controller.abort();
    if (active) mimoActiveLogins.delete(ownerKey);
    const pendingCode = String(code || '');
    const pending = mimoPendingLogins.get(pendingCode);
    if (pending?.ownerKey === ownerKey) mimoPendingLogins.delete(pendingCode);
    return { cancelled: Boolean(active || pending?.ownerKey === ownerKey) };
  });

  ipcMain.handle('mimo:login-import', async (_event, code, options = {}) => {
    const entry = mimoPendingLogins.get(String(code || ''));
    mimoPendingLogins.delete(String(code || ''));
    if (!entry?.cookies?.length) throw new Error('登录会话已失效，请重新登录');
    const config = PROVIDER_USAGE_CONFIGS.mimo;
    const state = migrateState(store.loadState());
    if (!state) throw new Error('桌面状态尚未初始化');
    const provider = (state.providers || []).find((item) => item.id === 'mimo');
    if (!provider) throw new Error('找不到厂商配置：mimo');
    const fingerprint = mimoUserIdOf(entry.cookies);
    const display = mimoLoginDisplay(entry);
    // 重新登录已有账号（静默续期失败后的「重新登录」）：新 Cookie 写回原账号，
    // 配置全部保留；账号名 / 标签允许在重登面板里顺手改
    const reloginId = String(options?.accountId || '');
    if (reloginId) {
      const target = (state.accounts || []).find((account) => account.id === reloginId && account.providerId === 'mimo');
      if (!target) throw new Error('找不到要重新登录的 MiMo 账号');
      if (fingerprint) {
        const conflict = (state.accounts || []).find((account) => account.id !== reloginId && account.providerId === 'mimo'
          && mimoUserIdOf(readProviderUsageAuth(account.id)?.cookies || []) === fingerprint);
        if (conflict) return { imported: 0, duplicate: true, name: conflict.name, state: migrateState(store.loadState()) };
      }
      const previous = readProviderUsageAuth(reloginId);
      saveProviderUsageAuth(reloginId, config, null, previous?.connectedAt, entry.cookies);
      clearProviderUsageCache(reloginId);
      const customName = String(options?.name || '').trim();
      const customTags = Array.isArray(options?.tags) ? options.tags.map((tag) => String(tag).trim()).filter(Boolean) : null;
      // 自动生成的标识（邮箱 / …尾号）跟随新登录更新，用户手填的标识不动
      const nextIdentity = (!target.identity || target.identity.startsWith('…') || /.+@.+\..+/.test(target.identity || '')) ? (display || target.identity) : target.identity;
      const updatedAccounts = (state.accounts || []).map((account) => account.id === reloginId
        ? { ...account, identity: nextIdentity, ...(customName ? { name: customName } : {}), ...(customTags ? { tags: customTags } : {}), status: 'active', authStatus: null, lastError: null }
        : account);
      const saved = store.saveState(cleanState({ ...state, accounts: updatedAccounts }));
      sendState(saved);
      markProviderUsageConnected(reloginId, config, previous?.connectedAt, true);
      await pollState([reloginId]).catch(() => {});
      return { imported: 1, duplicate: false, relogin: true, name: customName || target.name, display, state: migrateState(store.loadState()) };
    }
    // 指纹去重：同一小米账号已收录为独立账号时不重复导入
    if (fingerprint) {
      const existing = (state.accounts || []).find((account) => account.providerId === 'mimo'
        && mimoUserIdOf(readProviderUsageAuth(account.id)?.cookies || []) === fingerprint);
      if (existing) return { imported: 0, duplicate: true, name: existing.name, state: migrateState(store.loadState()) };
    }
    const id = `mimo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    saveProviderUsageAuth(id, config, null, entry.connectedAt, entry.cookies);
    const customName = String(options?.name || '').trim();
    const customTags = (Array.isArray(options?.tags) ? options.tags : []).map((tag) => String(tag).trim()).filter(Boolean);
    const account = {
      id,
      providerId: 'mimo',
      name: customName || provider.name,
      identity: display,
      tags: customTags,
      windowKeys: provider.requestConfig?.windows?.length ? provider.requestConfig.windows : ['monthly', 'yearly'],
      windows: [],
      status: 'active',
      lastError: null,
      lastChecked: null,
      lastTestAt: null,
    };
    const saved = store.saveState(cleanState({ ...state, accounts: [...(state.accounts || []), account] }));
    sendState(saved);
    markProviderUsageConnected(id, config, entry.connectedAt, true);
    await pollState([id]).catch(() => {});
    return { imported: 1, duplicate: false, name: account.name, display, state: migrateState(store.loadState()) };
  });
  // 从 cc-switch 导入：扫描结果不含 API key / OAuth token，应用时主进程重新提取并写凭据
  ipcMain.handle('import:scan-ccswitch', () => {
    const state = migrateState(store.loadState());
    const providers = state?.providers || [];
    const result = scanCcswitch(providers);
    if (result.error) return result;
    for (const candidate of result.candidates) {
      candidate.providerName = providers.find((item) => item.id === candidate.providerId)?.name || candidate.providerId;
    }
    // 已有账号凭据去重：同一把 key 或同一份 OAuth 登录（指纹）已存在于任一账号时标记「已存在」
    const existingKeys = new Set();
    const existingFingerprints = new Set();
    for (const account of state.accounts || []) {
      const credential = store.getCredential(account.id);
      if (credential) existingKeys.add(credential);
      if (account.cliFingerprint) existingFingerprints.add(account.cliFingerprint);
    }
    for (const candidate of result.candidates) {
      if (candidate.kind === 'oauth') {
        candidate.duplicateOfExisting = existingFingerprints.has(candidate.fingerprint);
        candidate.bundle = undefined;
      } else {
        candidate.duplicateOfExisting = existingKeys.has(candidate.apiKey);
        delete candidate.apiKey;
      }
    }
    return result;
  });
  ipcMain.handle('import:apply-ccswitch', async (_event, selectedIds) => {
    const state = migrateState(store.loadState());
    const providers = state?.providers || [];
    const scan = scanCcswitch(providers);
    if (scan.error) throw new Error(scan.error);
    const selected = new Set(selectedIds || []);
    const usedKeys = new Set();
    const usedFingerprints = new Set();
    for (const account of state.accounts || []) {
      const credential = store.getCredential(account.id);
      if (credential) usedKeys.add(credential);
      if (account.cliFingerprint) usedFingerprints.add(account.cliFingerprint);
    }
    const nextAccounts = [...(state.accounts || [])];
    const importedIds = [];
    let kimiApiKeyImported = 0;
    for (const candidate of scan.candidates) {
      if (!selected.has(candidate.key)) continue;
      const provider = providers.find((item) => item.id === candidate.providerId);
      if (!provider) continue;
      const id = `ccs-${Date.now().toString(36)}-${importedIds.length}-${Math.random().toString(36).slice(2, 7)}`;
      if (candidate.kind === 'oauth') {
        // 官方 OAuth 条目：完整 token bundle 快照进加密凭据，之后由应用自动续期
        if (!candidate.bundle || usedFingerprints.has(candidate.fingerprint)) continue;
        usedFingerprints.add(candidate.fingerprint);
        store.saveCredential(id, '', { [SNAPSHOT_KEY]: JSON.stringify(candidate.bundle) });
        importedIds.push(id);
        nextAccounts.push({
          id,
          providerId: candidate.providerId,
          name: candidate.name,
          identity: candidate.oauthDisplay || '',
          tags: [],
          cliAuthSource: 'snapshot',
          cliFingerprint: candidate.fingerprint,
          windowKeys: provider.requestConfig?.windows?.length ? provider.requestConfig.windows : ['five_hour', 'weekly', 'monthly', 'balance'],
          windows: [],
          status: 'active',
          lastError: null,
          lastChecked: null,
        });
        continue;
      }
      if (usedKeys.has(candidate.apiKey)) continue;
      usedKeys.add(candidate.apiKey);
      // Kimi API Key 账号：usages 接口只有 5 小时 / 7 天窗口，不给月订阅留空窗口
      const isKimiKey = candidate.providerId === 'kimi-subscription';
      if (isKimiKey) kimiApiKeyImported += 1;
      const windows = isKimiKey ? ['five_hour', 'weekly'] : (provider.requestConfig?.windows?.length ? provider.requestConfig.windows : ['five_hour', 'weekly', 'monthly', 'balance']);
      store.saveCredential(id, candidate.apiKey);
      importedIds.push(id);
      nextAccounts.push({
        id,
        providerId: candidate.providerId,
        name: candidate.name,
        identity: '',
        tags: [],
        windowKeys: windows,
        windows: [],
        status: 'active',
        lastError: null,
        lastChecked: null,
      });
    }
    const saved = store.saveState(cleanState({ ...state, accounts: nextAccounts }));
    sendState(saved);
    if (importedIds.length) await pollState(importedIds).catch(() => {});
    // kimiApiKeyImported：本次导入的 Kimi API Key 账号数，前端据此提示「无法获取月额度」
    return { imported: importedIds.length, kimiApiKeyImported, state: migrateState(store.loadState()) };
  });
  ipcMain.handle('update:get-status', () => updateStatus);
  ipcMain.handle('update:check', () => checkForUpdates(true));
  ipcMain.handle('update:download', () => {
    if (MANUAL_DOWNLOAD_ONLY) {
      // macOS 未签名、Windows 便携版都无法在应用内完成升级，直接引导到 Release 页手动下载
      shell.openExternal(RELEASES_URL);
      return true;
    }
    if (!autoUpdater) return false;
    lastReportedUpdateError = null;
    // 先进入下载中状态，让按钮立即反馈，也让下载阶段的报错能按“下载失败”归类
    sendUpdateStatus({ status: 'downloading', percent: 0, message: '', manual: true });
    autoUpdater.downloadUpdate().catch(reportUpdateError);
    return true;
  });
  ipcMain.handle('update:install', () => { autoUpdater?.quitAndInstall(true, true); return true; });
  ipcMain.handle('widget:set-size', (_event, size) => (size && typeof size === 'object' ? applyWidgetSize(size.scale, size.length) : applyWidgetSize(size)));
  ipcMain.handle('app:set-theme', (_event, theme) => applyTheme(theme));
  // 厂商官网等外部链接一律走系统默认浏览器，不在应用窗口内导航
  ipcMain.handle('app:open-external', (_event, url) => {
    const target = String(url || '');
    if (!/^https?:\/\//i.test(target)) throw new Error('仅支持打开 http/https 链接');
    shell.openExternal(target);
    return true;
  });
  ipcMain.on('widget:move', (_event, { deltaX, deltaY, pointerX, pointerY }) => {
    if (!widgetWindow || widgetWindow.isDestroyed()) return;
    const dx = Math.round(Number(deltaX) || 0);
    const dy = Math.round(Number(deltaY) || 0);
    if (!dx && !dy) return;
    const size = widgetWindowSize(widgetScale, widgetLength);
    const bounds = widgetWindow.getBounds();
    // 钳制目标取鼠标指针所在显示器而非窗口所在显示器：按窗口 bounds 会形成死锁（窗口永远越不过
    // 当前屏幕边界，getDisplayMatching 也就永远返回同一块屏），导致浮窗无法跨显示器拖动。
    const area = Number.isFinite(pointerX) && Number.isFinite(pointerY)
      ? screen.getDisplayNearestPoint({ x: Math.round(pointerX), y: Math.round(pointerY) }).workArea
      : screen.getDisplayMatching(bounds).workArea;
    const x = Math.max(area.x, Math.min(area.x + area.width - size.width, bounds.x + dx));
    const y = Math.max(area.y, Math.min(area.y + area.height - size.height, bounds.y + dy));
    widgetWindow.setBounds({ x, y, width: size.width, height: size.height });
  });
  // 本机 CLI 用量:handler 只转给 cli-usage facade,不在这里解析任何文件
  cliUsage.registerIpc(ipcMain);
}

if (!app.requestSingleInstanceLock()) {
  // 已有实例(常驻托盘)持有锁:本次双击的进程直接退出,由旧实例接管显示。
  // 白屏排查时这条日志用于区分"新进程没起来"还是"旧实例窗口空白"。
  startupLog('single-instance: 已有实例持锁,本进程退出');
  app.quit();
} else {
  app.on('second-instance', async () => {
    startupLog('second-instance: 唤醒已有实例窗口');
    if (!mainWindow) return;
    showMainWindow();
    try {
      // 空白判定:root 无子节点,或整页没有可渲染文本(有 DOM 但没画出来),都强制 reload
      const probe = await mainWindow.webContents.executeJavaScript('`${document.getElementById("root")?.childElementCount || 0}:${(document.body?.innerText || "").trim().length}`');
      startupLog('second-instance: root/text =', probe);
      const [rootCount, textLength] = probe.split(':').map(Number);
      if (!rootCount || !textLength) mainWindow.webContents.reload();
    } catch (error) { startupLog('second-instance: 检查失败,强制 reload', String(error)); mainWindow.webContents.reload(); }
  });
  app.whenReady().then(async () => {
    startupLog('ready: 初始化开始');
    store = new DesktopStore();
    cliUsage = createCliUsageService({ dbPath: path.join(app.getPath('userData'), 'cli-usage.sqlite') });
    usageSync = new UsageSyncService({
      storage: store, archives: cliUsage, fetcher: (...args) => net.fetch(...args),
      onStatus: (status) => mainWindow?.webContents.send('usage-sync:changed', status),
      onArchivesChanged: () => mainWindow?.webContents.send('archives:changed'),
    });
    store.purgeAllCycles();
    // 一次性修复被旧版 mergeCycles 改写的周期档案（详见 storage.repairCyclesOnce）
    const cycleRepair = store.repairCyclesOnce();
    if (cycleRepair.repaired?.length) startupLog('ready: 周期档案修复', `${cycleRepair.repaired.length} 条失真记录已从备份恢复`);
    else if (cycleRepair.error) startupLog('ready: 周期档案修复失败', cycleRepair.error);
    await scrubLegacyProviderUsagePartitions();
    sweepStaleUsageHomes().catch(() => {});
    applyProxySetting();
    refreshLiveIdentities();
    registerIpc();
    startupLog('ready: IPC 已注册,创建主窗口');
    createMainWindow();
    // Windows 图标缓存按 exe 路径缓存位图,任何覆盖安装/更新都可能让缓存停在旧图标
    // 甚至空白(exe 先被卸载删除再写入,空窗期被 Explorer 缓存了无图标)。安装器侧已
    // 在 customInstall 里刷新,这里做兜底:版本号与上次运行不一致(自动更新、手动覆盖
    // 安装、降级都算)时,启动后异步重建一次图标缓存。不每次启动都刷——ie4uinit 刷新
    // 的是全系统外壳缓存,会引起桌面/任务栏图标闪烁,而两次更新之间缓存本就是对的。
    if (process.platform === 'win32' && app.isPackaged) {
      const versionStampPath = path.join(app.getPath('userData'), 'last-run-version');
      let lastRunVersion = null;
      try { lastRunVersion = fs.readFileSync(versionStampPath, 'utf8').trim(); } catch { /* 首次运行 */ }
      if (lastRunVersion !== null && lastRunVersion !== app.getVersion()) {
        setTimeout(() => {
          try { require('node:child_process').exec('ie4uinit.exe -show', () => {}); } catch { /* 刷新失败不影响使用 */ }
        }, 3000);
      }
      try { fs.writeFileSync(versionStampPath, app.getVersion()); } catch { /* 写失败则下次启动再补刷 */ }
    }
    const state = store.loadState();
    for (const notice of store.consumeRecoveryNotices()) console.warn(`[storage] ${notice}`);
    cliUsage?.applySettings(state?.settings);
    usageSync.start();
    if (state?.settings?.widget !== false) createWidgetWindow();
    createTray();
    schedulePolling();
    await startRemoteView();
    setupAutoUpdater();
    if (state?.settings?.autoUpdate !== false) checkForUpdates();
    scheduleUpdateChecks();
    startupLog('ready: 启动流程完成');
    pollState().catch((error) => console.error('[Quota Desk] initial poll failed', error.message));
    app.on('activate', () => showMainWindow());
  });
}

app.on('before-quit', () => {
  quitting = true;
  startupLog('quit: before-quit');
  remoteViewServer?.close();
  discoveryResponder?.close();
  if (pollTimer) clearInterval(pollTimer);
  if (updateCheckTimer) clearInterval(updateCheckTimer);
  usageSync?.dispose();
  cliUsage?.dispose();
  for (const [key, entry] of antigravityPendingLogins) {
    entry.cancelSync?.();
    entry.cancel?.().catch?.(() => {});
    antigravityPendingLogins.delete(key);
  }
  const usageAccountIds = new Set([
    ...providerUsageWindows.keys(),
    ...providerUsageSessions.keys(),
    ...providerUsageRequests.keys(),
  ]);
  for (const accountId of usageAccountIds) {
    bumpProviderUsageEpoch(accountId);
    abortProviderUsageRequests(accountId);
    closeProviderUsageWindows(accountId);
  }
});
app.on('window-all-closed', () => {});
