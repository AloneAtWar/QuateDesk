import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AlertCircle, ArrowUpRight, Clock3, KeyRound, LockKeyhole, Moon, RefreshCw, ShieldCheck, Sun, WifiOff } from 'lucide-react';
import { closeAccountHistory, formatChecked, HistoryView, Logo, openAccountHistory, StatusView, UpcomingRefreshBar } from './main.jsx';
import StatisticsView from './statistics/StatisticsView';
import { AppShell } from './app-shell';
import { useBoardPullRefresh } from './use-board-pull-refresh';
import { BoardPullRefreshIndicator } from './board-pull-refresh-indicator';
import { accountRefreshFeedback, TransientToast, useTransientToast } from './transient-toast';
import { MAIN_VIEW_ITEMS, ViewMenu } from './view-menu';
import ErrorBoundary from './error-boundary';
import { initialAccounts, providerCatalog } from './data';
import { isCycleWindowKey } from './waste-statistics';
import './styles.css';
import './remote.css';

document.documentElement.classList.add('remote-page');
document.body.classList.add('remote-page');

const TOKEN_KEY = 'quota-desk-remote-token-v1';
const DEVICE_ID_KEY = 'quota-desk-remote-device-id-v1';
const DEVICE_NAME_KEY = 'quota-desk-remote-device-name-v1';
const THEME_KEY = 'quota-desk-remote-theme-v1';
const MODE_KEY = 'quota-desk-remote-mode-v1';
const SNAPSHOT_REFRESH_MS = 15_000;
// 电脑本机打开远程页(设置 → 远程查看 → 预览):免配对码、免设备信息
const IS_LOOPBACK = ['127.0.0.1', '::1', 'localhost'].includes(location.hostname);

function defaultDeviceName() {
  const userAgent = navigator.userAgent || '';
  if (/Android/i.test(userAgent)) return 'Android 手机';
  if (/iPhone|iPad|iPod/i.test(userAgent)) return 'iOS 设备';
  return '浏览器设备';
}

function readInitialConnection() {
  const params = new URLSearchParams(location.hash.slice(1));
  const pairingKey = params.get('pair') || '';
  // 安卓 App 会把当前主题拼在链接里(#theme=light|dark),页面启动时直接应用,避免进入后再翻转闪烁
  const themeParam = params.get('theme');
  // 安卓 App 原生配对后把令牌存在手机本地,每次连接通过 #access= 注入:换 IP/端口不丢会话。
  // fragment 不随 HTTP 请求发送,首帧前写入 localStorage 并立即清掉地址栏
  const accessToken = params.get('access') || '';
  if (accessToken) {
    localStorage.setItem(TOKEN_KEY, accessToken);
    const deviceId = params.get('did') || '';
    const deviceName = params.get('dname') || '';
    if (deviceId) localStorage.setItem(DEVICE_ID_KEY, deviceId);
    if (deviceName) localStorage.setItem(DEVICE_NAME_KEY, deviceName);
  }
  if (pairingKey || accessToken || params.has('theme')) history.replaceState(null, '', location.pathname + location.search);
  return {
    pairingKey,
    theme: themeParam === 'light' || themeParam === 'dark' ? themeParam : null,
    token: pairingKey ? '' : (localStorage.getItem(TOKEN_KEY) || (import.meta.env.DEV ? 'demo' : '')),
  };
}

function parsePairingInput(value) {
  const input = String(value || '').trim();
  if (/^https?:\/\//i.test(input)) {
    let url;
    try { url = new URL(input); }
    catch { throw new Error('配对链接格式无效，请重新扫描电脑端二维码'); }
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || !['', '/', '/remote.html'].includes(url.pathname)) {
      throw new Error('配对链接格式无效，请重新扫描电脑端二维码');
    }
    const pairingKey = new URLSearchParams(url.hash.slice(1)).get('pair') || '';
    if (!pairingKey) throw new Error('配对链接中没有配对密钥，请扫描电脑端当前的二维码');
    return { pairingKey };
  }
  if (/^[A-Za-z0-9_-]{32,128}$/.test(input)) return { pairingKey: input };
  throw new Error('配对信息格式无效，请扫描电脑端二维码或粘贴配对密钥');
}

const initialConnection = readInitialConnection();

async function requestJson(url, token, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { ...options.headers, Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  if (response.status === 401) throw Object.assign(new Error('此设备的配对已失效或已被电脑移除，请重新扫描电脑端的配对信息'), { unauthorized: true });
  if (!response.ok) {
    let body = {};
    try { body = await response.json(); } catch { /* The HTTP status still identifies the failure. */ }
    const message = body.error === 'read_only' ? '远程查看固定为只读，无法保存这些设置'
      : body.error === 'invalid_settings' ? '设置格式不正确，请检查后重试'
        : body.error === 'settings_unavailable' ? '电脑端暂不支持远程保存设置'
          : `读取失败（HTTP ${response.status}）`;
    throw new Error(message);
  }
  return response.json();
}

const demoSnapshot = {
  readOnly: true,
  lastSync: new Date().toISOString(),
  pollMinutes: 5,
  settings: { alerts: true, showUpcomingRefresh: true, pollMinutes: 5, reminderRules: [{ id: 'soon', label: '即将刷新且额度充足', beforeMinutes: 120, minRemaining: 50 }] },
  providers: providerCatalog,
  accounts: initialAccounts.map((account) => ({
    ...account,
    provider: providerCatalog.find((provider) => provider.id === account.providerId)?.name || account.providerId,
    usageSupported: ['deepseek', 'zai', 'codex', 'minimax'].includes(account.providerId),
    usageStatus: account.providerId === 'zai' ? 'connected' : 'disconnected',
    wasteWindows: (account.windows || []).map((window) => window.key).filter(isCycleWindowKey),
  })),
};

const demoHistory = (account) => ({ points: Array.from({ length: 76 }, (_, index) => {
  const progress = index / 75;
  return {
    at: new Date(Date.now() - (1 - progress) * 30 * 86_400_000).toISOString(),
    windows: Object.fromEntries((account.windows || []).map((meter) => [meter.key, {
      remaining: Math.min(100, Math.max(3, (Number(meter.remaining) || 50) + Math.sin(index * .28) * 13 + Math.cos(index * .11) * 8 + (1 - progress) * 14)),
      amount: meter.amount ?? null,
      unit: meter.unit,
    }])),
  };
}) });

const demoUsage = (account) => {
  const today = new Date();
  const days = Array.from({ length: 365 }, (_, index) => {
    const date = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - (364 - index))).toISOString().slice(0, 10);
    const tokens = Math.round((8 + (Math.sin(index * .17) + 1) * 13 + (Math.cos(index * .037) + 1) * 10) * 1_000_000);
    return { date, cost: Number((tokens / 1_000_000 * .72).toFixed(2)), tokens, requests: Math.round(tokens / 7200), currency: '¥' };
  });
  return {
    provider: account.providerId,
    metric: 'cost',
    currency: '¥',
    summary: { totalCost: days.reduce((sum, day) => sum + day.cost, 0), totalTokens: days.reduce((sum, day) => sum + day.tokens, 0), peakDailyCost: Math.max(...days.map((day) => day.cost)), peakDailyTokens: Math.max(...days.map((day) => day.tokens)), currentStreakDays: 4, longestStreakDays: 27 },
    coverage: { timezoneOffsetSec: 8 * 60 * 60, cost: { complete: true }, tokens: { complete: true } },
    days,
  };
};

// dev 演示态的本机用量桩:只够看布局,不发起请求
const demoLocalCliSources = [
  { agent: 'zcode', displayName: 'ZCode', colorToken: 'cyan', status: 'ok', records: 312 },
  { agent: 'claude', displayName: 'Claude Code', colorToken: 'coral', status: 'ok', records: 96 },
];
const demoLocalCliSummary = () => {
  const today = new Date();
  const days = Array.from({ length: 300 }, (_, index) => {
    const date = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - (299 - index))).toISOString().slice(0, 10);
    const totalTokens = Math.random() > 0.15 ? Math.round((0.3 + Math.random() * 2.2) * 1_000_000) : 0;
    return { date, totalTokens, sessions: totalTokens ? 1 + Math.floor(Math.random() * 6) : 0 };
  });
  return { days, summary: { totalTokens: days.reduce((sum, day) => sum + day.totalTokens, 0), peakTokens: Math.max(...days.map((day) => day.totalTokens)), currentStreakDays: 5, longestStreakDays: 42, activeDays: days.filter((day) => day.totalTokens > 0).length }, matchedModels: [], recordsByAgent: null };
};

function Pairing({ onConnect, pairingKey, message, theme, setTheme }) {
  const [input, setInput] = useState('');
  const [deviceName, setDeviceName] = useState(() => localStorage.getItem(DEVICE_NAME_KEY) || defaultDeviceName());
  return <main className="remote-pair-page">
    <div className="remote-pair-card">
      <div className="remote-pair-top"><div className="remote-pair-icon"><LockKeyhole size={26} strokeWidth={1.7} /></div><button type="button" className="remote-pair-theme" onClick={() => setTheme((old) => old === 'dark' ? 'light' : 'dark')} aria-label={theme === 'dark' ? '切换亮色主题' : '切换暗色主题'}>{theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}</button></div>
      <div className="remote-eyebrow">QUOTA DESK · 额度查看</div>
      <h1>在这里查看你的额度</h1>
      <p>{pairingKey ? '已读取电脑端配对信息。给这台设备起个名称，然后完成配对。' : '在电脑端打开「设置 → 远程查看 → 配对信息」，扫描二维码；也可以粘贴配对信息。'}</p>
      <form onSubmit={(event) => { event.preventDefault(); const value = pairingKey || input.trim(); if (value) onConnect(value, deviceName.trim()); }}>
        {!pairingKey && <><label htmlFor="pair-token">配对信息</label><div className="remote-pair-input"><KeyRound size={17} /><input id="pair-token" value={input} onChange={(event) => setInput(event.target.value)} placeholder="粘贴电脑端二维码内容或配对密钥" autoComplete="off" spellCheck="false" /></div></>}
        <label htmlFor="pair-device-name">设备名称</label>
        <div className="remote-pair-input"><input id="pair-device-name" value={deviceName} onChange={(event) => setDeviceName(event.target.value)} maxLength={60} placeholder="例如：我的手机" autoComplete="off" /></div>
        {message && <div className="remote-inline-error" role="alert"><AlertCircle size={15} />{message}</div>}
        <button type="submit" className="remote-primary-button" disabled={(!pairingKey && !input.trim()) || !deviceName.trim()}>配对并连接 <ArrowUpRight size={16} /></button>
      </form>
      <div className="remote-pair-foot"><ShieldCheck size={15} />电脑授权后，此设备会获得独立的只读访问权限</div>
    </div>
  </main>;
}

function App() {
  const [token, setToken] = useState(initialConnection.token);
  const [pairingKey, setPairingKey] = useState(initialConnection.pairingKey);
  const [pairError, setPairError] = useState('');
  const [snapshot, setSnapshot] = useState(null);
  const [loading, setLoading] = useState(Boolean(initialConnection.token));
  const [toast, setToast] = useTransientToast();
  const lastConnectionErrorRef = useRef('');
  const [selectedAccountId, setSelectedAccountId] = useState(null);
  // 与桌面端共用同一套主视图(看板/额度浪费/本机用量);旧版本可能存过 rows/periods,落到看板
  const [mode, setMode] = useState(() => {
    const saved = localStorage.getItem(MODE_KEY);
    return MAIN_VIEW_ITEMS.some(([key]) => key === saved) ? saved : 'rings';
  });
  const localUsageApiRef = useRef(null);
  const wasteApiRef = useRef(null);
  const [localUsageMeta, setLocalUsageMeta] = useState(null);
  const [wasteMeta, setWasteMeta] = useState(null);
  const [statisticsLoading, setStatisticsLoading] = useState(false);
  const [boardRefreshing, setBoardRefreshing] = useState(false);
  const boardRefreshingRef = useRef(false);
  const reloadSnapshotRef = useRef(null);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [theme, setTheme] = useState(() => initialConnection.theme || localStorage.getItem(THEME_KEY) || 'dark');
  // 本机用量在远程页是只读会话:设置不落库,仅本页生效(合并同名模型开关等)
  const [localCliSettings, setLocalCliSettings] = useState({ localCliUsage: { enabled: true, mergeSameModels: true } });
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  // 回环访问(设置 → 远程查看 → 预览):直接换取本机预览令牌,跳过配对表单;
  // 已存令牌失效(401)时也回到这里自动重换,而不是让本机用户填配对表单
  const [previewConnecting, setPreviewConnecting] = useState(IS_LOOPBACK && !initialConnection.token && !initialConnection.pairingKey);
  useEffect(() => {
    if (!previewConnecting) return undefined;
    let active = true;
    fetch('/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store', body: JSON.stringify({ localPreview: true }) })
      .then(async (response) => {
        const result = await response.json().catch(() => ({}));
        if (!active) return;
        if (!response.ok) throw new Error(result.message || '本机预览连接失败');
        setLoading(true);
        setToken(result.token);
        setPreviewConnecting(false);
      })
      .catch((error) => {
        if (!active) return;
        setPairError(error.message || '本机预览连接失败,请确认 Quota Desk 正在运行');
        setPreviewConnecting(false);
        setLoading(false);
      });
    return () => { active = false; };
  }, [previewConnecting]);

  useEffect(() => { document.documentElement.dataset.theme = theme; localStorage.setItem(THEME_KEY, theme); }, [theme]);
  // 安卓 App 的主题监听器在发现页面与 App 不一致时通过它直接校正主题(走 React 状态,
  // localStorage 与 data-theme 随上面的 effect 一并更新);旧版 App 仍回退到点击切换按钮
  useEffect(() => {
    window.__qdSetTheme = (value) => { if (value === 'light' || value === 'dark') setTheme(value); };
    return () => { delete window.__qdSetTheme; };
  }, []);
  useEffect(() => { localStorage.setItem(MODE_KEY, mode); }, [mode]);
  // 用量视图(本机用量/额度浪费)与账号详情页锁定整页为视口高度,接上桌面端那套有界高度链:
  // 弹性区域吃余量、拖拽上限按余量收敛、趋势图按容器高度绘制;看板保持内容驱动、整页滚动。
  // 详情页不锁时高度链没有上限,趋势图"容器高 − 其它行"量出的高度会自己撑住自己,
  // 手机竖屏转横屏后图表按旧比例被拉到上千像素。用布局 effect 且排在下面的滚动恢复之前:
  // 返回看板时先解除锁定、文档恢复原高度,才能滚回原来的位置
  const usageViewActive = !selectedAccountId && (mode === 'local-usage' || mode === 'waste');
  const historyViewActive = Boolean(selectedAccountId && snapshot?.accounts?.some((account) => account.id === selectedAccountId));
  useLayoutEffect(() => {
    document.body.classList.toggle('remote-usage-bounded', usageViewActive);
    document.body.classList.toggle('remote-history-bounded', historyViewActive);
    return () => document.body.classList.remove('remote-usage-bounded', 'remote-history-bounded');
  }, [usageViewActive, historyViewActive]);
  // 远程页是整页滚动，详情页比看板短：打开时滚动位置会被压回顶部，返回后点过的卡片可能落在屏幕外。
  // 打开时记下看板滚动位置并回到顶部，返回时恢复；放在布局 effect 里，打开账号过渡在 flushSync 提交后、
  // 截取新状态前就已滚到位，卡片才能缩回原处。从视图菜单切走详情页不恢复（那是另一个视图）
  const boardScrollRef = useRef(null);
  useLayoutEffect(() => {
    if (selectedAccountId) { window.scrollTo({ top: 0, behavior: 'instant' }); return; }
    if (boardScrollRef.current == null) return;
    window.scrollTo({ top: boardScrollRef.current, behavior: 'instant' });
    boardScrollRef.current = null;
  }, [selectedAccountId]);
  useEffect(() => {
    if (!token) return undefined;
    let active = true;
    let requestVersion = 0;
    boardRefreshingRef.current = false;
    setBoardRefreshing(false);
    const load = async (force = false) => {
      if (boardRefreshingRef.current && !force) return;
      const version = ++requestVersion;
      try {
        const data = import.meta.env.DEV && token === 'demo' ? { ...demoSnapshot, lastSync: new Date().toISOString() }
          : await requestJson(force ? '/api/refresh' : '/api/snapshot', token, force ? { method: 'POST' } : {});
        if (!active || version !== requestVersion) return;
        setSnapshot(data); lastConnectionErrorRef.current = ''; setPairError(''); setNow(Date.now());
        if (force) setToast(accountRefreshFeedback(data.accounts));
      } catch (error) {
        if (!active || version !== requestVersion) return;
        if (error.unauthorized) {
          localStorage.removeItem(TOKEN_KEY);
          setToken('');
          setSnapshot(null);
          if (IS_LOOPBACK) { setPreviewConnecting(true); return; }
          setPairError(error.message);
        }
        else {
          const feedback = force ? accountRefreshFeedback(snapshotRef.current?.accounts, { allFailed: true })
            : { id: Date.now(), ok: false, message: '暂时无法连接电脑' };
          const { message } = feedback;
          if (force || lastConnectionErrorRef.current !== message) setToast(feedback);
          lastConnectionErrorRef.current = message;
        }
      } finally { if (active && version === requestVersion) setLoading(false); }
    };
    reloadSnapshotRef.current = load;
    load();
    const timer = setInterval(load, SNAPSHOT_REFRESH_MS);
    const onVisible = () => { if (document.visibilityState === 'visible') load(); };
    const onOnline = () => load();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    return () => {
      active = false;
      if (reloadSnapshotRef.current === load) reloadSnapshotRef.current = null;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
    };
  }, [token]);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(timer); }, []);

  const isDemo = import.meta.env.DEV && token === 'demo';
  const bridge = useMemo(() => ({
    getHistory: (accountId) => {
      const account = snapshotRef.current?.accounts?.find((item) => item.id === accountId);
      if (isDemo && account) return Promise.resolve(demoHistory(account).points);
      return requestJson(`/api/history?accountId=${encodeURIComponent(accountId)}&days=0`, token).then((result) => result.points || []);
    },
    getCycles: (accountId) => isDemo
      ? Promise.resolve([])
      : requestJson(`/api/cycles?accountId=${encodeURIComponent(accountId)}`, token).then((result) => result.cycles || []),
    getProviderUsage: (accountId) => {
      const account = snapshotRef.current?.accounts?.find((item) => item.id === accountId);
      if (isDemo && account) return Promise.resolve(demoUsage(account));
      return requestJson(`/api/usage?accountId=${encodeURIComponent(accountId)}`, token);
    },
    // 本机用量:与桌面端 preload 相同的四个 API,走远程服务只读镜像
    getLocalCliUsageSources: () => (isDemo ? Promise.resolve(demoLocalCliSources) : requestJson('/api/cli-usage/sources', token)),
    getLocalCliUsageSummary: (query) => {
      if (isDemo) return Promise.resolve(demoLocalCliSummary());
      const params = new URLSearchParams({
        agent: query?.agent || 'all',
        timezone: query?.timezone || '',
        ...(query?.modelRules ? { modelRules: JSON.stringify(query.modelRules) } : {}),
        ...(query?.excludedModels?.length ? { excludedModels: JSON.stringify(query.excludedModels) } : {}),
      });
      return requestJson(`/api/cli-usage/summary?${params}`, token);
    },
    getLocalCliUsageModels: (query) => {
      if (isDemo) return Promise.resolve({ models: [] });
      const params = new URLSearchParams({
        agent: query?.agent || 'all',
        timezone: query?.timezone || '',
        merge: query?.mergeSameModels === false ? 'false' : 'true',
        kind: query?.scope?.kind === 'range' ? 'range' : 'day',
        ...(query?.scope?.kind === 'range' ? { days: String(query.scope.days ?? 30) } : { date: query?.scope?.date || '' }),
        ...(query?.modelRules ? { modelRules: JSON.stringify(query.modelRules) } : {}),
        ...(query?.excludedModels?.length ? { excludedModels: JSON.stringify(query.excludedModels) } : {}),
      });
      return requestJson(`/api/cli-usage/models?${params}`, token);
    },
    scanLocalCliUsage: () => (isDemo ? Promise.resolve(demoLocalCliSources) : requestJson('/api/cli-usage/scan', token, { method: 'POST' })),
  }), [token, isDemo]);
  window.quotaDesk = bridge;

  const connect = async (value, deviceName) => {
    const parsed = parsePairingInput(value);
    setPairError('');
    try {
      const deviceId = localStorage.getItem(DEVICE_ID_KEY) || (crypto.randomUUID ? crypto.randomUUID() : `device-${Date.now()}-${Math.random().toString(36).slice(2)}`);
      const response = await fetch('/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store', body: JSON.stringify({ pairingKey: parsed.pairingKey, id: deviceId, name: deviceName }) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.message || (result.error === 'pairing_key_invalid' ? '配对信息已重置或失效，请重新扫描电脑端当前的配对信息' : `配对失败（HTTP ${response.status}）`));
      localStorage.setItem(TOKEN_KEY, result.token);
      localStorage.setItem(DEVICE_ID_KEY, result.deviceId);
      localStorage.setItem(DEVICE_NAME_KEY, result.deviceName || deviceName);
      setPairingKey(''); setLoading(true); setToken(result.token);
    } catch (error) { setPairError(error.message || '配对失败，请确认电脑端服务正在运行'); }
  };
  const lastSync = snapshot?.lastSync;
  const accounts = (snapshot?.accounts || []).map((account) => ({
    ...account,
    usageConnection: {
      ...(account.usageConnection || {}),
      status: account.usageStatus ?? account.usageConnection?.status ?? 'disconnected',
      supported: account.usageSupported ?? account.usageConnection?.supported,
    },
  }));
  const providers = snapshot?.providers || providerCatalog;
  const selectedAccount = accounts.find((account) => account.id === selectedAccountId);
  const selectedProvider = providers.find((provider) => provider.id === selectedAccount?.providerId);
  // 与桌面端同一套打开账号过渡：卡片放大成额度趋势、返回时缩回原卡片（远程页无动画设置，固定开启、标准速度）
  const openHistory = (account, sourceEl) => {
    boardScrollRef.current = window.scrollY;
    openAccountHistory(account, sourceEl, { setAccountId: setSelectedAccountId });
  };
  const closeHistory = () => closeAccountHistory(selectedAccountId, { setAccountId: setSelectedAccountId });
  const readOnly = true;
  const inLocalUsageView = mode === 'local-usage' && !selectedAccountId;
  const inWasteView = mode === 'waste' && !selectedAccountId;
  const inUsageView = inLocalUsageView || inWasteView;
  const refreshAccounts = async () => {
    const reload = reloadSnapshotRef.current;
    if (!reload || boardRefreshingRef.current) return;
    boardRefreshingRef.current = true;
    setBoardRefreshing(true);
    try { await reload(true); }
    finally {
      if (reloadSnapshotRef.current === reload) {
        boardRefreshingRef.current = false;
        setBoardRefreshing(false);
      }
    }
  };
  const pullEnabled = Boolean(token && !pairingKey && !previewConnecting && snapshot && accounts.length && !selectedAccountId && !inUsageView && !viewMenuOpen);
  const boardPull = useBoardPullRefresh({ enabled: pullEnabled, refreshing: boardRefreshing, onRefresh: refreshAccounts, pageScroll: true });
  useEffect(() => {
    document.documentElement.classList.toggle('remote-board-pull', pullEnabled);
    return () => document.documentElement.classList.remove('remote-board-pull');
  }, [pullEnabled]);

  if (previewConnecting) return <AppShell variant="remote">
    <main className="main-shell content-area remote-main">
      <div className="remote-loading"><RefreshCw size={23} className="spinning" /><span>正在连接本机预览…</span></div>
    </main>
  </AppShell>;
  if (!token || pairingKey) return <Pairing pairingKey={pairingKey} onConnect={connect} message={pairError} theme={theme} setTheme={setTheme} />;
  const refreshStatistics = async () => {
    setStatisticsLoading(true);
    const api = inLocalUsageView ? localUsageApiRef.current : wasteApiRef.current;
    try {
      await api?.refresh?.();
      setToast({ id: Date.now(), ok: true, message: '数据已刷新' });
    }
    catch { setToast({ id: Date.now(), ok: false, message: '刷新失败，请稍后重试' }); }
    finally { setStatisticsLoading(false); }
  };
  const shellControls = <>
    <span className="last-checked" title={inLocalUsageView ? '最后一次本机用量扫描时间' : inWasteView ? '最后一次历史周期读取时间' : '最后一次额度检查时间'}><Clock3 size={11} />{inLocalUsageView ? (localUsageMeta?.lastScannedAt ? formatChecked(localUsageMeta.lastScannedAt) : '未扫描') : inWasteView ? (wasteMeta?.loadedAt ? formatChecked(wasteMeta.loadedAt) : '未读取') : lastSync ? formatChecked(lastSync) : '尚未检查'}</span>
    <button type="button" className="control-solo" onClick={inUsageView ? refreshStatistics : refreshAccounts} disabled={boardRefreshing || statisticsLoading || (inWasteView && wasteMeta?.loading)} title={inLocalUsageView ? '重新扫描本机用量' : inWasteView ? '重新读取历史浪费' : '立即刷新全部账号'} aria-label={inLocalUsageView ? '重新扫描本机用量' : inWasteView ? '重新读取历史浪费' : '立即刷新全部账号'}><RefreshCw size={13} className={boardRefreshing || statisticsLoading || (inLocalUsageView && localUsageMeta?.scanning) || (inWasteView && wasteMeta?.loading) ? 'spinning' : ''} /></button>
    <ViewMenu current={mode} open={viewMenuOpen} onOpenChange={setViewMenuOpen} onChange={(key) => { boardScrollRef.current = null; setSelectedAccountId(null); setMode(key); }} />
    <button type="button" className="remote-title-theme" onClick={() => setTheme((old) => old === 'dark' ? 'light' : 'dark')} aria-label={theme === 'dark' ? '切换亮色主题' : '切换暗色主题'}>{theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}</button>
  </>;
  return <AppShell variant="remote" controls={shellControls}>
    <TransientToast toast={toast} />
    <main ref={boardPull.ref} className={`main-shell content-area remote-main${inUsageView ? ' local-usage-mode' : ''}${selectedAccount ? ' history-mode' : ''}`}>
      <BoardPullRefreshIndicator pull={boardPull} hint="继续下拉刷新" />
      {loading && !snapshot ? <div className="remote-loading"><RefreshCw size={23} className="spinning" /><span>正在读取电脑上的额度</span></div> : snapshot ? <>
        {selectedAccount ? <HistoryView key={selectedAccount.id} account={selectedAccount} provider={selectedProvider} onBack={closeHistory} settings={localCliSettings} setSettings={setLocalCliSettings} onToast={setToast} readOnly wasteWindowsOverride={selectedAccount.wasteWindows} /> : inUsageView ? <StatisticsView mode={inWasteView ? 'waste' : 'local-usage'} showNavigation={false} accounts={accounts} providers={providers} settings={localCliSettings} setSettings={setLocalCliSettings} Logo={Logo} api={bridge} onLocalApi={(api) => { localUsageApiRef.current = api; }} onLocalMeta={setLocalUsageMeta} onWasteApi={(api) => { wasteApiRef.current = api; }} onWasteMeta={setWasteMeta} /> : <>
          <StatusView accounts={accounts} providers={providers} mode={mode} readOnly onOpenHistory={openHistory} lastSync={lastSync} reminderRules={snapshot.settings?.alerts === false ? [] : snapshot.settings?.reminderRules || []} testResults={{}} />
        </>}
      </> : !loading && <div className="remote-empty"><WifiOff size={23} /><strong>暂时无法读取额度</strong><span>请确认电脑正在运行并可通过配对地址访问</span></div>}
    </main>
    {snapshot && !selectedAccount && !inUsageView && accounts.length > 0 && snapshot.settings?.showUpcomingRefresh !== false && <UpcomingRefreshBar accounts={accounts} providers={providers} onOpenHistory={openHistory} />}
  </AppShell>;
}

const root = document.getElementById('remote-root');
if (root) createRoot(root).render(<ErrorBoundary page><App /></ErrorBoundary>);
