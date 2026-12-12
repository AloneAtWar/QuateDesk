import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createPortal, flushSync } from 'react-dom';
import {
  AppWindow, AlertCircle, Bell, BellOff, CalendarDays, ChartNoAxesCombined, Check, ChevronDown, ChevronLeft, ChevronRight, CircleGauge, CircleStop, Clock3, Cloud, Copy, Database, Download, Eye, ExternalLink, Globe, HelpCircle, History, LayoutGrid,
  Ellipsis, Flame, KeyRound, Monitor, Play, Plus, Power, RefreshCw, Rows3, Settings2, ShieldCheck, SlidersHorizontal, Square, Bot,
  Pencil, Pin, QrCode, Sparkles, SquareTerminal, SunMoon, Tag, Trash2, TrendingUp, Trophy, UploadCloud, X, Zap, Bug,
} from 'lucide-react';
import { builtinLocalAnalysisDefaults, initialAccounts, providerCatalog, windowCatalog } from './data';
import { adapterDefinitions } from './adapters';
import { newApiTemplateScript } from './newapi-template';
import { computeUsageStreaks, formatProviderUsageCost, formatProviderUsageSummaryTokens } from './provider-usage-format';
import LocalCliUsageView from './local-cli-usage/LocalCliUsageView';
import { localDateStringOf } from './local-cli-usage/local-cli-usage-format';
import UsageArchivesSettings from './local-cli-usage/UsageArchivesSettings';
import WebDavSyncSettings from './local-cli-usage/WebDavSyncSettings';
import { computeHeatmapCells, useHeatmapPan } from './heatmap-pan';
import StatisticsView from './statistics/StatisticsView';
import qrcode from 'qrcode-generator';
import { AppShell } from './app-shell';
import { SettingsDisclosure } from './settings-disclosure';
import { ViewMenu } from './view-menu';
import ErrorBoundary from './error-boundary';
import { EmptyWorkspace } from './empty-workspace';
import { useBoardPullRefresh } from './use-board-pull-refresh';
import { BoardPullRefreshIndicator } from './board-pull-refresh-indicator';
import { accountRefreshFeedback, TransientToast, useTransientToast } from './transient-toast';
import { buildRefreshQueues, getUpcomingRefreshItems } from './upcoming-refresh';
import { isCycleWindowKey, wasteWindowLabel } from './waste-statistics';
import './styles.css';

const formatReset = (resetAt) => {
  if (!resetAt) return '不刷新';
  const diff = Math.max(0, new Date(resetAt).getTime() - Date.now());
  const minutes = Math.floor(diff / 60000);
  if (minutes < 60) return `${Math.max(1, minutes)} 分钟后`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分后`;
  return `${Math.floor(minutes / (24 * 60))} 天 ${Math.floor((minutes % (24 * 60)) / 60)} 小时后`;
};

const formatResetCompact = (resetAt) => {
  if (!resetAt) return '—';
  const diff = Math.max(0, new Date(resetAt).getTime() - Date.now());
  const minutes = Math.floor(diff / 60000);
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
  return `${Math.floor(minutes / (24 * 60))}d${Math.floor((minutes % (24 * 60)) / 60)}h`;
};

// 重置时间的悬停小字：正文保持倒计时（多久之后），悬停给出具体时间点（如 2026-09-22 15:38）
const formatResetAbsolute = (resetAt) => {
  if (!resetAt) return '不刷新';
  const d = new Date(resetAt);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export const formatChecked = (date) => {
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(date).getTime()) / 60000));
  if (minutes < 1) return '刚刚更新';
  if (minutes < 60) return `${minutes} 分钟前更新`;
  return `${Math.floor(minutes / 60)} 小时前更新`;
};

// ── 账号停用 ──
// 停用时间精确到分钟：停用往往发生在具体某个时刻，只到日期看不出“今天刚停”还是“早上停的”
const formatDisabledDate = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
// 停用账号的档案行：绝对日期 + 相对时长（“凉了多久”一眼可见）；卡片较窄，两段分两行避免拆词换行
const formatDisabledDuration = (iso) => {
  if (!iso) return '一段时间';
  const elapsed = Math.max(0, Date.now() - new Date(iso).getTime());
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)} 分钟`;
  const days = Math.floor(minutes / 1440);
  if (days >= 30) return `${Math.floor(days / 30)} 个月`;
  if (days >= 1) return `${days} 天`;
  return `${Math.floor(minutes / 60)} 小时`;
};

const formatAmount = (meter) => meter.key === 'balance' || meter.unit !== '%' ? `${meter.unit === 'CNY' ? '¥' : meter.unit}${Number(meter.amount ?? meter.remaining).toFixed(2)}` : `${Math.round(meter.remaining)}%`;
// 百分比窗口只有带真实总量时才展示“剩 X / Y”；总量缺失、为 0 或就是 100 的纯百分比占位不算
const hasRealQuotaNumbers = (amount, limit, unit = '%') => {
  const a = Number(amount);
  const l = Number(limit);
  if (!Number.isFinite(a) || !Number.isFinite(l) || l <= 0) return false;
  if ((unit || '%') === '%' && l === 100) return false;
  return true;
};
// “已用 / 总量”明细只在窗口真的带有具体数值时展示
const formatQuotaDetail = (meter) => {
  if (meter.unit !== '%' || !hasRealQuotaNumbers(meter.amount, meter.limitAmount, meter.unit)) return '';
  const amount = Number(meter.amount);
  const limit = Number(meter.limitAmount);
  return `已用 ${Math.max(0, limit - amount).toFixed(2)} / ${limit.toFixed(2)}`;
};
const reorderById = (list, fromId, toId) => {
  if (!fromId || !toId || fromId === toId) return list;
  const from = list.findIndex((item) => item.id === fromId);
  const to = list.findIndex((item) => item.id === toId);
  if (from < 0 || to < 0) return list;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
};

const defaultEndpoint = (provider) => {
  const endpoint = provider?.requestConfig?.endpoint || adapterDefinitions[provider?.adapter]?.endpoint || '';
  if (/^https?:\/\//i.test(endpoint)) return endpoint;
  const base = provider?.baseUrl || '';
  return `${base.replace(/\/$/, '')}/${endpoint.replace(/^\//, '')}`;
};
// Kept for the legacy component definitions below; all rendered forms use full endpoints.
const defaultBaseUrl = (provider) => {
  if (provider?.baseUrl) return provider.baseUrl;
  try { return new URL(defaultEndpoint(provider)).origin; } catch { return ''; }
};
const providerWindowKeys = (provider) => {
  if (provider?.requestConfig?.windows?.length) return provider.requestConfig.windows;
  const rules = Array.isArray(provider?.requestConfig?.responseRules) ? provider.requestConfig.responseRules : [];
  const mapped = [...new Set(rules.flatMap((rule) => [rule.defaultWindow, ...Object.values(rule.windowMap || {})]).filter(Boolean))];
  return mapped.length ? mapped : adapterDefinitions[provider?.adapter]?.windows || ['five_hour', 'weekly', 'monthly', 'balance'];
};
// 厂商参与浪费统计的周期窗口：与主进程 electron/waste.cjs 的 resolveWasteWindows 保持一致。
// 周期键 = 周 / 月 + Antigravity 的 7 天池；trackedKeys（账号实际窗口）让动态特例池也自动纳入
const resolveWasteWindows = (requestConfig, trackedKeys = null) => {
  if (Array.isArray(requestConfig?.wasteWindows)) return requestConfig.wasteWindows;
  const configured = (requestConfig?.windows || []).filter(isCycleWindowKey);
  const tracked = (trackedKeys || []).filter(isCycleWindowKey);
  return [...new Set([...configured, ...tracked])];
};
// CLI 官方订阅（Claude / Codex / Gemini / Antigravity / Kimi / Grok 订阅 / GitHub Copilot / Grok Bot）：账号统一走「导入订阅登录」收录，不走普通添加表单
const CLI_ADAPTER_MODES = ['claude', 'codex', 'gemini', 'antigravity', 'kimi', 'grok', 'copilot', 'grokbot'];
const isCliProvider = (provider) => CLI_ADAPTER_MODES.includes(provider?.requestConfig?.adapterMode || provider?.adapter);
const BUILTIN_API_KEY_PROVIDERS = new Set(['zai', 'deepseek', 'minimax']);
// Kimi 渠道双登录（kimi-subscription 同一渠道）：API Key 模式的账号没有扫码快照
// （cliAuthSource !== 'snapshot'），凭据就是 API Key，只查得到 5 小时 / 7 天窗口、
// 拿不到月订阅额度；表单 / 编辑弹窗按此特例展示
const isKimiApiKeyProvider = (provider) => provider?.id === 'kimi-subscription';
const isKimiApiKeyAccount = (provider, account) => provider?.id === 'kimi-subscription' && account?.cliAuthSource !== 'snapshot';
const KIMI_API_KEY_WINDOWS = ['five_hour', 'weekly'];
const providerFormWindows = (provider) => (isKimiApiKeyProvider(provider) ? KIMI_API_KEY_WINDOWS : providerWindowKeys(provider));

const cloneLocalAnalysis = (value) => ({
  enabled: value?.enabled === true,
  modelRules: (Array.isArray(value?.modelRules) ? value.modelRules : [])
    .filter((rule) => ['exact', 'regex'].includes(rule?.mode) && String(rule?.value || '').trim())
    .map((rule) => ({ mode: rule.mode, value: String(rule.value).trim() })),
});

// 存量 state 没有 localAnalysis 时采用当前内置预设；一旦用户保存过（包括关闭），
// 就只认显式配置，避免升级时把用户关闭的入口再次打开。
const resolveProviderLocalAnalysis = (provider) => {
  if (!provider) return cloneLocalAnalysis(null);
  if (Object.prototype.hasOwnProperty.call(provider, 'localAnalysis')) return cloneLocalAnalysis(provider.localAnalysis);
  return cloneLocalAnalysis(builtinLocalAnalysisDefaults[provider.id]);
};

// 令牌失效后可一键重新登录的订阅渠道：返回重登弹窗类型与入口文案（Kimi 扫码 / Grok 导入 / Copilot 设备码）。
// Kimi 渠道双登录：API Key 账号（无扫码快照）失效时入口是「扫码登录」（可顺手升级为订阅模式）
const reloginChannel = (provider, account = null) => {
  const mode = provider?.requestConfig?.adapterMode || provider?.adapter;
  if (provider?.id === 'kimi-subscription' || mode === 'kimi') {
    if (account && !account.cliAuthSource) return { kind: 'kimi', action: '扫码登录', title: 'Kimi API Key 已失效：点击扫码登录，或编辑该账号更换 API Key' };
    return { kind: 'kimi', action: '重新扫码', title: 'Kimi 订阅令牌已失效，点击重新扫码登录' };
  }
  if (provider?.id === 'grok' || mode === 'grok') return { kind: 'grok', action: '重新导入', title: 'Grok 令牌已失效，点击重新导入本机 CLI 登录' };
  if (provider?.id === 'grokbot' || mode === 'grokbot') return { kind: 'grok', action: '重新导入', title: 'Grok Bot 登录已失效，点击重新导入本机客户端登录' };
  // Claude / Codex / Gemini 快照失效：续期被拒（多为在其它设备登录同一账号轮换了凭据），
  // 在本机 CLI 重新登录该账号后点击「重新导入」回写快照即可恢复
  if (provider?.id === 'claude' || mode === 'claude') return { kind: 'cli', action: '重新导入', title: 'Claude 登录已失效（官方登录不支持多设备同时保活，其它设备登录会轮换掉这里的凭据），在本机重新登录后点击重新导入' };
  if (provider?.id === 'codex' || mode === 'codex') return { kind: 'cli', action: '重新导入', title: 'Codex 登录已失效，在本机重新登录后点击重新导入本机 CLI 登录' };
  if (provider?.id === 'gemini' || mode === 'gemini') return { kind: 'cli', action: '重新导入', title: 'Gemini 登录已失效，在本机重新登录后点击重新导入本机 CLI 登录' };
  if (provider?.id === 'antigravity' || mode === 'antigravity') return { kind: 'cli', action: '重新登录', title: 'Antigravity 登录已失效，点击重新导入本机登录或独立登录 Google 账号' };
  if (provider?.id === 'copilot' || mode === 'copilot') return { kind: 'copilot', action: '重新授权', title: 'GitHub 授权已失效，点击重新设备码登录' };
  if (provider?.id === 'mimo' || mode === 'mimo') return { kind: 'mimo', action: '重新登录', title: 'Xiaomi MiMo 登录已失效，点击重新登录小米账号' };
  return null;
};
const providerVariableRequired = (provider, variable) => Boolean(variable?.required
  || (variable?.key === 'apiKey' && BUILTIN_API_KEY_PROVIDERS.has(provider?.id)));
const providerVariableDefinitions = (provider) => {
  const config = provider?.requestConfig || {};
  const custom = Array.isArray(config.variables) ? config.variables : [];
  if (config.adapterMode !== 'script') return custom;
  const system = [
    { key: 'endpoint', label: '额度接口路径', defaultValue: config.endpoint || '', required: true, secret: false, system: true },
    { key: 'apiKey', label: 'API Key', defaultValue: '', required: false, secret: true, system: true },
  ];
  const merged = [...system, ...custom];
  return merged
    .filter((item, index, list) => list.findIndex((candidate) => candidate.key === item.key) === index)
    .map((item) => providerVariableRequired(provider, item) ? { ...item, required: true } : item);
};
const defaultVariableValues = (provider, existing = {}) => Object.fromEntries(providerVariableDefinitions(provider).map((item) => [item.key, existing[item.key] ?? item.defaultValue ?? '']).filter(([key]) => key));
const splitVariableValues = (provider, values) => {
  const publicVariables = {};
  const secretVariables = {};
  providerVariableDefinitions(provider).forEach((item) => {
    const value = values[item.key] ?? '';
    if (item.secret) { if (String(value).length > 0) secretVariables[item.key] = value; }
    else publicVariables[item.key] = value;
  });
  return { publicVariables, secretVariables };
};

const ruleMatches = (meter, rule) => {
  const resetMs = meter.resetAt ? new Date(meter.resetAt).getTime() - Date.now() : Infinity;
  return Number(meter.remaining) >= Number(rule.minRemaining || 0) && resetMs <= Number(rule.beforeMinutes || 0) * 60_000;
};
const defaultReminderRules = [{ id: 'soon', label: '即将刷新且额度充足', beforeMinutes: 120, minRemaining: 50 }];
// 浮窗整体等比缩放：窗口尺寸和内容（字体/图标/间距）按同一个比例放大缩小
// 基准宽度保证默认大小下名称 + 标签 + 全部额度窗口（含 1M）都能完整放下，不做任何隐藏
const WIDGET_BASE_SIZE = { width: 350, height: 52 };
const clampWidgetScale = (value) => {
  const scale = Math.round(Number(value) * 20) / 20;
  return Number.isFinite(scale) ? Math.min(3, Math.max(0.8, scale)) : 1;
};
// 浮窗长度：只拉伸/压缩横向长度，高度跟随“大小”不变；最短保证额度芯片完整显示
const WIDGET_MIN_LENGTH = 0.6;
const WIDGET_MAX_LENGTH = 1.5;
const clampWidgetLength = (value) => {
  const length = Math.round(Number(value) * 20) / 20;
  return Number.isFinite(length) ? Math.min(WIDGET_MAX_LENGTH, Math.max(WIDGET_MIN_LENGTH, length)) : 1;
};
// 账号请求超时（秒）：5–120 收敛，缺省 15（与主进程 poller 的 accountTimeoutMs 保持一致）
const clampAccountTimeout = (value) => {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(120, Math.max(5, Math.round(seconds))) : 15;
};
const normalizeSettings = (value = {}) => {
  const legacySize = { small: 240, medium: 280, large: 336 }[value.widgetSize];
  const byWidth = Number(value.widgetWidth) ? Number(value.widgetWidth) / WIDGET_BASE_SIZE.width : undefined;
  const pollNumber = Number(value.pollMinutes);
  return {
    alerts: true, pollMinutes: '5', widgetTagLimit: '2', reminderRules: defaultReminderRules,
    widget: true, widgetPreview: false, theme: 'dark', widgetScale: 0.9, widgetLength: 0.9, widgetAutoScroll: true, historyDays: 7,
    // 首次引导完成标记：默认未完成，老用户因已有账号在 App 启动时自动补记
    onboarded: false,
    ...value,
    // 轮询间隔只提供 5–30 分钟；旧配置里更大的值收敛到 30，缺失或非法时回到默认 5
    pollMinutes: [5, 10, 15, 30].includes(pollNumber) ? String(pollNumber) : (pollNumber > 30 ? '30' : '5'),
    reminderRules: Array.isArray(value.reminderRules) ? value.reminderRules : defaultReminderRules,
    theme: value.theme === 'light' ? 'light' : 'dark',
    historyDays: [0, 3, 7, 15, 30, 60, 90].includes(Number(value.historyDays)) ? Number(value.historyDays) : 7,
    widgetScale: clampWidgetScale(value.widgetScale ?? byWidth ?? (legacySize ? legacySize / WIDGET_BASE_SIZE.width : 0.9)),
    widgetLength: clampWidgetLength(value.widgetLength ?? 0.9),
    // 浮窗账号自动轮换默认开启；旧配置没有该字段时视为开启，仅显式存了 false 才关闭
    widgetAutoScroll: value.widgetAutoScroll !== false,
    // 本机 CLI 用量默认不启用，首次进入页面后由用户确认开启。
    localCliUsage: {
      enabled: false,
      mergeSameModels: true,
      // Windows 下默认连同 WSL 发行版内的 CLI 数据一起统计
      scanWsl: true,
      ...(value.localCliUsage && typeof value.localCliUsage === 'object' ? value.localCliUsage : {}),
    },
    proxyMode: ['direct', 'system', 'manual'].includes(value.proxyMode) ? value.proxyMode : 'system',
    proxyUrl: String(value.proxyUrl ?? ''),
    widgetSize: undefined,
    widgetWidth: undefined,
    widgetHeight: undefined,
  };
};

// 动画开关（accountOpenAnimation / historyTabAnimation / widgetSwitchAnimation）默认开启，不跟随系统「动画效果」；
// 只有用户在设置里关掉（存了 false）才不播
const motionAllowed = (setting) => setting !== false;
// 历史页页签切换：内容区按页签顺序左右滑动（往右边的页签切＝新内容从右侧滑入、旧内容向左退出）。
// 只给内容区挂过渡名；页面其余部分（含分段控件的选中块）直接显示新状态，不做整页淡化，避免选中块出现残影。
// 过渡期间 Chromium 把所有点击都交给根元素，连点页签会丢；这里把落在页签按钮上的点击转给按钮，新过渡接替旧过渡
let historyTabTransitionGeneration = 0;
function runHistoryTabTransition(update, { panel, direction, scale = 1 }) {
  if (typeof document.startViewTransition !== 'function' || document.visibilityState === 'hidden' || !panel) { update(); return; }
  const root = document.documentElement;
  const generation = ++historyTabTransitionGeneration;
  const redirectClick = (event) => {
    if (event.target !== root) return;
    const button = [...document.querySelectorAll('.history-tabs[role="tablist"] > button')].find((el) => {
      const rect = el.getBoundingClientRect();
      return event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom;
    });
    if (!button) return;
    event.stopPropagation();
    button.click();
  };
  const cleanup = () => {
    document.removeEventListener('click', redirectClick, true);
    if (generation !== historyTabTransitionGeneration) return;
    panel.style.viewTransitionName = '';
    delete root.dataset.historyTabTransition;
  };
  let transition;
  try {
    panel.style.viewTransitionName = 'qd-history-panel';
    root.dataset.historyTabTransition = '';
    root.style.setProperty('--account-vt-scale', String(scale));
    root.style.setProperty('--tab-dir', String(direction));
    document.addEventListener('click', redirectClick, true);
    transition = document.startViewTransition(() => { flushSync(update); });
  } catch {
    cleanup();
    update();
    return;
  }
  transition.finished.catch(() => {}).finally(cleanup);
}

// 打开账号动画三档速度：时长倍数。标准档＝打开约 .36s、返回约 .29s；快约 .26s / .21s；慢约 .52s / .42s
const ACCOUNT_ANIMATION_SPEEDS = { fast: 0.72, normal: 1, slow: 1.45 };
const accountAnimationScale = (speed) => ACCOUNT_ANIMATION_SPEEDS[speed] ?? 1;

// 打开账号的共享元素过渡（View Transitions）：被点的卡片放大成额度趋势页，账号名与图标原位接力；返回时缩回原卡片。
// 过渡名只在过渡期间挂到前后两个状态里代表同一账号的元素上，结束即清掉，保证同一时刻唯一。
const ACCOUNT_TRANSITION_NAMES = [[null, 'qd-account'], ['.account-identity', 'qd-account-id']];
const accountTransitionState = { tagged: [], titlebar: null, generation: 0 };
const clearAccountTransitionNames = () => {
  accountTransitionState.tagged.forEach((el) => { el.style.viewTransitionName = ''; });
  accountTransitionState.tagged = [];
};
// 标题栏单独成组（桌面 .app-shell 与远程页 .remote-app 两种外壳），看板后退缩小时它保持不动。只在过渡期间挂名：常驻的过渡名会让标题栏自成层叠与磨砂背景的根，
// 视图菜单的下拉层会被趋势页控件盖住、磨砂也取不到下面的画面
const setTitlebarTransitionName = (on) => {
  const prev = accountTransitionState.titlebar;
  if (prev) prev.style.viewTransitionName = '';
  accountTransitionState.titlebar = null;
  if (!on) return;
  const titlebar = document.querySelector('.app-shell > .titlebar, .remote-app > .titlebar');
  if (!titlebar) return;
  titlebar.style.viewTransitionName = 'qd-titlebar';
  accountTransitionState.titlebar = titlebar;
};
const tagAccountTransition = (root) => {
  if (!root) return;
  for (const [selector, name] of ACCOUNT_TRANSITION_NAMES) {
    const el = selector ? root.querySelector(selector) : root;
    if (!el) continue;
    el.style.viewTransitionName = name;
    accountTransitionState.tagged.push(el);
  }
};
// update：同步改状态；from / to：分别返回过渡前、过渡后代表该账号的元素（找不到时只做整页淡化）
function runAccountTransition(update, { from, to, direction, scale = 1 }) {
  clearAccountTransitionNames();
  setTitlebarTransitionName(false);
  const generation = ++accountTransitionState.generation;
  if (typeof document.startViewTransition !== 'function' || document.visibilityState === 'hidden') { update(); return; }
  const root = document.documentElement;
  let transition;
  try {
    tagAccountTransition(from?.());
    setTitlebarTransitionName(true);
    root.dataset.accountTransition = direction;
    root.style.setProperty('--account-vt-scale', String(scale));
    transition = document.startViewTransition(() => {
      clearAccountTransitionNames();
      flushSync(update);
      if (generation === accountTransitionState.generation) tagAccountTransition(to?.());
    });
  } catch {
    clearAccountTransitionNames();
    setTitlebarTransitionName(false);
    delete root.dataset.accountTransition;
    update();
    return;
  }
  transition.finished.catch(() => {}).finally(() => {
    if (generation !== accountTransitionState.generation) return;
    clearAccountTransitionNames();
    setTitlebarTransitionName(false);
    delete root.dataset.accountTransition;
  });
}

// 打开 / 返回额度趋势（桌面主窗口与远程页共用）：开启动画时用共享元素过渡，被点的卡片放大成趋势页，返回时缩回看板上的原卡片。
// setAccountId：同步切换当前账号（null＝回看板）；animate / speed 取自设置，远程页没有这两项设置，按默认开启、标准速度
const historySectionEl = () => document.querySelector('.history-view > .surface-section');
const historySourceEl = (id) => document.querySelector(`[data-history-source="${CSS.escape(id)}"]`);
export function openAccountHistory(account, sourceEl, { setAccountId, animate = true, speed } = {}) {
  if (!animate) { setAccountId(account.id); return; }
  runAccountTransition(() => setAccountId(account.id), {
    direction: 'open',
    scale: accountAnimationScale(speed),
    from: () => (sourceEl?.isConnected ? sourceEl : historySourceEl(account.id)),
    to: historySectionEl,
  });
}
export function closeAccountHistory(accountId, { setAccountId, animate = true, speed } = {}) {
  if (!animate || !accountId) { setAccountId(null); return; }
  runAccountTransition(() => setAccountId(null), {
    direction: 'close',
    scale: accountAnimationScale(speed),
    from: historySectionEl,
    to: () => {
      const el = historySourceEl(accountId);
      // 原卡片不在视口里时先滚到可见，再缩回去
      const rect = el?.getBoundingClientRect();
      if (rect && (rect.bottom < 0 || rect.top > window.innerHeight)) el.scrollIntoView({ block: 'nearest' });
      return el;
    },
  });
}

const providerWebsite = (provider) => {
  const url = String(provider?.website || '').trim();
  return /^https?:\/\//i.test(url) ? url : '';
};
const openProviderWebsite = (provider) => {
  const url = providerWebsite(provider);
  if (!url) return;
  if (window.quotaDesk?.openExternal) window.quotaDesk.openExternal(url).catch(() => {});
  else window.open(url, '_blank', 'noopener,noreferrer');
};

// 厂商服务端历史与本地额度快照是两套独立数据源。每家厂商的接入方式不同：
// DeepSeek/MiniMax 走官方网页登录，Z.ai 复用账号 API Key，Codex 复用本机 CLI 登录；
// 布局保持一致，文案与指标按厂商实际能力有所取舍。这里同时检查 bridge 和后端公开
// 的连接状态，绝不拿本地 getHistory 数据拼装服务端用量。
const PROVIDER_USAGE_COPY = {
  // DeepSeek / MiniMax 需要网页登录（浏览器捕获 Cookie），有独立的连接卡片；
  // Z.ai / Codex 只用账号自身已有的凭据（API Key / CLI 快照），无额外操作——
  // 不显示开关，账号创建时自动连接，详情页直接出用量。
  deepseek: {
    display: 'DeepSeek',
    // 卡片较多，隐藏「当前连续」保持四卡布局
    hideCurrentStreak: true,
    loading: '查询最近 1 年的每日花费与 Token',
    connectHint: '登录 DeepSeek 官方账号后读取每日花费与 Token；登录凭据不会暴露给界面。',
    connectAction: '登录官方账号',
    connecting: '等待登录…',
    reauthLabel: '需要重新登录',
    reauthDetail: 'DeepSeek 官方登录已过期',
    reauthHint: '重新登录后即可继续读取 DeepSeek 服务端历史，不影响 API Key 余额巡检。',
    emptyHint: 'DeepSeek 已连接，但没有返回可绘制的每日金额或 Token。',
    editHint: '保存后打开 DeepSeek 官方登录，用于读取每日金额与 Token 历史',
    connectedToast: '已连接 DeepSeek 官方账号，可在历史详情查看每日用量',
    savedToast: '账号已保存，并已连接 DeepSeek 官方用量',
    saveAction: '保存并登录',
    connectedDetail: '可读取最近 1 年服务端历史',
    disconnectTitle: '断开 DeepSeek 官方账号',
  },
  zai: {
    display: 'Z.ai',
    loading: '查询最近 1 年的每日模型 Token 用量',
    connectHint: '使用当前账号的 API Key 读取每日 Token 用量，无需额外登录。',
    reauthDetail: 'Z.ai API Key 无效或已过期',
    reauthHint: '在账号设置中更新 API Key 后即可继续读取 Z.ai 服务端历史。',
    emptyHint: 'Z.ai 已连接，但没有返回可绘制的每日 Token 用量。',
    savedToast: '账号已保存，并已连接 Z.ai 官方用量',
  },
  codex: {
    display: 'Codex',
    loading: '查询最近 1 年的每日 Token 用量',
    reauthDetail: 'Codex 本机登录已失效',
    reauthHint: '运行一次 Codex CLI 或重新导入登录快照后即可继续读取 Codex 服务端历史。',
    emptyHint: 'Codex 已连接，但暂时没有返回每日 Token 用量。',
    savedToast: '账号已保存，并已连接 Codex 官方用量',
  },
  minimax: {
    display: 'MiniMax',
    loading: '查询最近 1 年的每日账单与 Token',
    connectHint: '登录 MiniMax 开放平台后读取每日账单与 Token 用量；登录凭据不会暴露给界面。',
    connectAction: '登录官方账号',
    connecting: '等待登录…',
    reauthLabel: '需要重新登录',
    reauthDetail: 'MiniMax 官方登录已过期',
    reauthHint: '重新登录后即可继续读取 MiniMax 服务端历史，不影响 API Key 余额巡检。',
    emptyHint: 'MiniMax 已连接，但没有返回可绘制的每日账单或 Token。',
    editHint: '保存后打开 MiniMax 官方登录，用于读取每日账单与 Token 历史',
    connectedToast: '已连接 MiniMax 官方账号，可在历史详情查看每日用量',
    savedToast: '账号已保存，并已连接 MiniMax 官方用量',
    saveAction: '保存并登录',
    connectedDetail: '可读取最近 1 年服务端历史',
    disconnectTitle: '断开 MiniMax 官方账号',
  },
};
const providerUsageCopy = (provider) => PROVIDER_USAGE_COPY[provider?.id] || null;
const providerUsageSupported = (account, provider, { readOnly = false } = {}) => Boolean(providerUsageCopy(provider))
  && account?.usageConnection?.supported !== false
  && Boolean(window.quotaDesk?.getProviderUsage && (readOnly || (window.quotaDesk?.connectProviderUsage && window.quotaDesk?.disconnectProviderUsage)));
const providerUsageStatus = (account) => {
  const connection = account?.usageConnection || {};
  if (connection.status) return connection.status;
  if (connection.connected === true) return 'connected';
  return 'disconnected';
};
const providerUsageHasNumber = (value) => value !== null && value !== undefined && Number.isFinite(Number(value));
const providerUsageHasMetric = (data, metric) => Array.isArray(data?.days)
  && data.days.some((day) => providerUsageHasNumber(day?.[metric]));
const formatProviderUsageCount = (value, compact = true) => {
  if (!providerUsageHasNumber(value)) return '—';
  return new Intl.NumberFormat('zh-CN', compact
    ? { notation: 'compact', maximumFractionDigits: 1 }
    : { maximumFractionDigits: 0 }).format(Number(value));
};
const formatProviderUsageDate = (value) => {
  const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return match ? `${match[2]}/${match[3]}` : String(value || '—');
};
const providerUsageToday = (timezoneOffsetSec = 8 * 60 * 60) => {
  const shifted = new Date(Date.now() + Number(timezoneOffsetSec || 0) * 1000);
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}-${String(shifted.getUTCDate()).padStart(2, '0')}`;
};
// 服务端用量固定展示近 1 年（与主进程 deepSeekDateRange 的上限一致），不提供范围切换
const PROVIDER_USAGE_RANGE_DAYS = 365;

export function Logo({ provider, size = 'md', interactive = true }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [provider?.logo]);
  const site = interactive ? providerWebsite(provider) : '';
  return <span
    className={`provider-logo ${provider?.tone || 'slate'} ${size}${site ? ' linked' : ''}`}
    aria-label={provider?.name}
    title={site ? '进入官网' : undefined}
    role={site ? 'link' : undefined}
    onClick={site ? () => openProviderWebsite(provider) : undefined}
    onKeyDown={site ? (event) => { if (event.key === 'Enter') openProviderWebsite(provider); } : undefined}
  >{provider?.logo && !failed ? <img src={provider.logo} alt="" onError={() => setFailed(true)} /> : provider?.monogram || '?'}</span>;
}

// 动态窗口（Antigravity 的单模型特例池 agy_pool_* 等）不在 windowCatalog 里，
// label 由适配器随 meter 下发；目录条目优先，meter.label 兜底
const windowLabel = (meter) => meter?.label || windowCatalog[meter?.key]?.label || meter?.key || '';

// Antigravity 的池分组展示：同一池的 5h/7d 窗口合并为一行（Gemini 池、Claude/GPT 池、
// Gemini 4 Argon 特例池各一行），行内按周期并列读数——5 个窗口平铺会把卡片撑爆
const agyPoolGroupOf = (key) => {
  if (key.startsWith('agy_gemini')) return 'agy_gemini';
  if (key.startsWith('agy_claudegpt')) return 'agy_claudegpt';
  if (/^agy_pool_.+_(5h|7d)$/.test(key)) return key.replace(/_(5h|7d)$/, '');
  return null;
};
const AGY_POOL_GROUP_LABELS = { agy_gemini: 'Gemini 池', agy_claudegpt: 'Claude/GPT 池' };
const agyPoolGroupRows = (windows) => {
  const rows = [];
  const byPool = new Map();
  for (const meter of windows || []) {
    const pool = agyPoolGroupOf(meter.key);
    if (!pool) continue;
    let row = byPool.get(pool);
    if (!row) {
      row = { pool, label: AGY_POOL_GROUP_LABELS[pool] || String(meter.label || pool).replace(/ · (5 小时|7 天)$/, ''), windows: [] };
      byPool.set(pool, row);
      rows.push(row);
    }
    row.windows.push(meter);
  }
  for (const row of rows) row.windows.sort((a, b) => (durationOrder[a.key] || 9) - (durationOrder[b.key] || 9));
  return rows;
};
const agyCycleShort = (meter) => (/_5h$/.test(meter.key) ? '5h' : /_7d$/.test(meter.key) ? '7d' : windowCatalog[meter.key]?.short || meter.key);
// Antigravity 的环视图：一池一环，优先周窗口（7d）；免费视图回落没有 Gemini 周窗口时用该池 5h
const agyPoolRingWindows = (windows) => agyPoolGroupRows(windows)
  .map((row) => row.windows.find((meter) => /_7d$/.test(meter.key)) || row.windows[0]);
// 「即将刷新」芯片上的池名：同账号的多条池记录会并排出现在同一条周期队列里，必须可区分。
// 展开队列里用完整池名（队列头已标周期，不再带 5h/7d 后缀）——Gemini 池 / Claude/GPT 池 /
// Gemini 4 Argon；特例池从 meter.label 还原
const agyPoolName = (meter) => {
  const pool = agyPoolGroupOf(meter.key);
  if (!pool) return '';
  return AGY_POOL_GROUP_LABELS[pool] || String(meter.label || '').replace(/ · (5 小时|7 天)$/, '') || '池';
};

function MeterBar({ meter, compact = false }) {
  const label = windowLabel(meter);
  return <div className={`meter-line ${compact ? 'compact' : ''} ${meter.available === false ? 'unavailable' : ''}`}>
    <div className="meter-line-head">
      <span className="meter-name">{label}</span>
      <span className="meter-reading">{formatAmount(meter)}{formatQuotaDetail(meter) && <small title={formatQuotaDetail(meter)}>{formatQuotaDetail(meter)}</small>}</span>
    </div>
    <div className="meter-track" role="progressbar" aria-valuenow={meter.remaining} aria-valuemin="0" aria-valuemax={meter.total}>
      <span className="meter-fill" style={{ width: `${Math.max(0, Math.min(100, meter.remaining))}%` }} />
    </div>
    <div className="meter-line-foot">
      <span className="meter-state">{meter.available === false ? <><AlertCircle size={12} /> {meter.error || '不可用'}</> : meter.key === 'balance' ? '可用余额' : '剩余额度'}</span>
      <span className="reset-meta" title={formatResetAbsolute(meter.resetAt)}><Clock3 size={12} /> {formatReset(meter.resetAt)}</span>
    </div>
  </div>;
}

function TagPill({ children, tone = '', title }) { return <span className={`tag-pill ${tone}`} title={title}>{children}</span>; }

function AccountIdentity({ account, provider }) {
  return <div className="account-identity">
    <Logo provider={provider} />
    <div className="account-copy">
      <div className="account-title-line"><strong title={account.name}>{account.name}</strong>{account.tags?.slice(0, 2).map((tag) => <TagPill key={tag}>{tag}</TagPill>)}</div>
      <span title={account.identity ? `${provider?.name} · ${account.identity}` : (provider?.name || '')}>{account.identity ? `${provider?.name} · ${account.identity}` : provider?.name}</span>
    </div>
  </div>;
}

function AccountRuleMarks({ account, rules = [] }) {
  const texts = [...new Set((account.windows || []).flatMap((meter) => rules.filter((rule) => ruleMatches(meter, rule)).map((rule) => rule.label || `${rule.beforeMinutes} 分钟内刷新 · ≥${rule.minRemaining}%`)))];
  return texts.length ? <span className="rule-marks account-rule-marks">{texts.map((text) => <TagPill key={text} tone="warm" title={text}>{text}</TagPill>)}</span> : null;
}

function RuleMarks({ meter, rules = [] }) {
  const matched = rules.filter((rule) => ruleMatches(meter, rule));
  return matched.length ? <span className="rule-marks">{matched.map((rule) => { const text = rule.label || `${rule.beforeMinutes} 分钟内刷新 · ≥${rule.minRemaining}%`; return <TagPill key={rule.id} tone="warm" title={text}>{text}</TagPill>; })}</span> : null;
}

// Antigravity 池窗口排入既有周期序列：5h 池紧跟 five_hour、7d 池紧跟 weekly，
// 环心默认展示最短周期（最先重置的量级）
const durationOrder = { five_hour: 1, daily: 2, weekly: 3, monthly: 4, yearly: 4.6, mimo_plan: 4.5, balance: 5, agy_gemini_5h: 1.1, agy_claudegpt_5h: 1.2, agy_gemini_7d: 3.1, agy_claudegpt_7d: 3.2 };
function ConcentricRings({ account }) {
  // 未知周期 key（Antigravity 的动态特例池等）兜底 99：排在已知周期之后，超 4 环时先被裁
  const meters = [...(account.windows || [])].sort((a, b) => ((durationOrder[b.key] || 99) - (durationOrder[a.key] || 99))).slice(0, 4);
  const smallest = meters.reduce((current, meter) => !current || (durationOrder[meter.key] || 99) < (durationOrder[current.key] || 99) ? meter : current, null);
  const [hoveredKey, setHoveredKey] = useState(null);
  // 触屏没有悬停：点中心读数逐个切换窗口。环本体不挂点击——环盘占卡片大半，
  // 拦截点击会让手机上点卡片打不开趋势页
  const [tappedKey, setTappedKey] = useState(null);
  const unavailable = meters.find((meter) => meter.available === false);
  const active = unavailable || meters.find((meter) => meter.key === hoveredKey) || meters.find((meter) => meter.key === tappedKey) || smallest;
  const cycleWindow = (event) => {
    event.stopPropagation();
    if (meters.length < 2) return;
    const index = active ? meters.findIndex((meter) => meter.key === active.key) : -1;
    const next = meters[(index + 1) % meters.length];
    if (!next) return;
    // 轮回一圈回到默认展示（最短周期窗口）时清除手选，恢复自动展示
    setTappedKey(next.key === smallest?.key ? null : next.key);
  };
  return <div className="concentric-rings" aria-label={`${meters.length} 个额度窗口`}>
    {meters.map((meter, index) => <div className={`quota-ring ring-${index} ${active?.key === meter.key ? 'is-active' : ''}`} key={meter.key} style={{ '--progress': `${Math.max(0, Math.min(100, Number(meter.remaining || 0))) * 3.6}deg` }} onMouseEnter={() => setHoveredKey(meter.key)} onMouseLeave={() => setHoveredKey(null)}><span /></div>)}
    <div className={`ring-core ${unavailable ? 'unavailable' : ''}`} role={meters.length > 1 ? 'button' : undefined} tabIndex={meters.length > 1 ? 0 : undefined} aria-label={meters.length > 1 ? '查看各窗口剩余额度' : undefined} onClick={meters.length > 1 ? cycleWindow : undefined} onKeyDown={meters.length > 1 ? (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); cycleWindow(event); } } : undefined}><strong>{unavailable ? '不可用' : active ? formatAmount(active) : '—'}</strong><small>{active ? windowLabel(active) : '暂无窗口'}</small></div>
  </div>;
}

function ResetTimeline({ accounts, providers }) {
  const scrollRef = useRef(null);
  const dragRef = useRef(null);
  const downRef = useRef(null);
  const pointersRef = useRef(new Set());
  const [hovered, setHovered] = useState(null);
  // 触屏没有悬停：点圆点钉住详情，再点一次或点空白处取消；悬停优先于点击展示
  const [tappedKey, setTappedKey] = useState(null);
  const points = useMemo(() => accounts.flatMap((account) => (account.windows || [])
    .filter((meter) => meter.key !== 'balance' && meter.resetAt)
    .map((meter) => ({ account, meter, at: new Date(meter.resetAt).getTime() }))
    .filter((point) => !Number.isNaN(point.at))), [accounts]);
  const sortedPoints = useMemo(() => [...points].sort((a, b) => a.at - b.at), [points]);
  // 钉住详情期间点到时间轴以外（卡片、页签等）取消钉住
  useEffect(() => {
    if (tappedKey == null) return undefined;
    const onPointerDown = (event) => {
      if (!event.target.closest?.('.reset-timeline')) setTappedKey(null);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [tappedKey]);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    const onWheel = (event) => {
      const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      if (!delta) return;
      el.scrollLeft += delta;
      event.preventDefault();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [points.length]);
  const heading = <div className="section-heading"><div><h2>重置时间轴</h2></div><span className="section-count">{points.length ? `${points.length} 个重置点 · 滚轮或拖动查看` : '暂无重置点'}</span></div>;
  if (!points.length) return <section className="surface-section timeline-section">{heading}<div className="timeline-detail"><span className="timeline-detail-hint">暂无重置时间</span></div></section>;
  const now = Date.now();
  const NEAR_HOURS = 24;
  const NEAR_PX = 30;
  const FAR_PX = 4;
  const NEAR_WIDTH = NEAR_HOURS * NEAR_PX;
  const toX = (at) => {
    const hours = Math.max(0, (at - now) / 3600e3);
    return hours <= NEAR_HOURS ? hours * NEAR_PX : NEAR_WIDTH + (hours - NEAR_HOURS) * FAR_PX;
  };
  const pad = (n) => String(n).padStart(2, '0');
  const maxAt = Math.max(...points.map((point) => point.at), now + 6 * 3600e3);
  const width = Math.max(460, Math.round(toX(maxAt)) + 70);
  const hourStart = new Date(now);
  hourStart.setMinutes(0, 0, 0);
  const nearTicks = [];
  for (let t = hourStart.getTime() + 3600e3; t <= now + NEAR_HOURS * 3600e3; t += 4 * 3600e3) {
    const d = new Date(t);
    nearTicks.push({ at: t, label: pad(d.getHours()) + ':' + pad(d.getMinutes()) });
  }
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const dayTicks = [];
  for (let t = midnight.getTime() + 2 * 864e5; t <= maxAt + 3600e3; t += 864e5) {
    const d = new Date(t);
    dayTicks.push({ at: t, label: (d.getMonth() + 1) + '/' + d.getDate() });
  }
  let lastLabelX = -50;
  const pointKey = (point) => `${point.account.id}:${point.meter.key}:${point.at}`;
  const pointDetail = (point) => {
    const provider = providers.find((item) => item.id === point.account.providerId);
    const d = new Date(point.at);
    return {
      name: point.account.name,
      providerName: provider?.name || '',
      label: windowLabel(point.meter),
      amount: formatAmount(point.meter),
      absolute: (d.getMonth() + 1) + '/' + d.getDate() + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()),
      relative: formatReset(point.meter.resetAt),
    };
  };
  const tappedPoint = tappedKey == null ? null : sortedPoints.find((point) => pointKey(point) === tappedKey) || null;
  const active = hovered || (tappedPoint ? pointDetail(tappedPoint) : null);
  // 拖动平移；未移动就抬起视为点击：命中圆点钉住详情，点空白取消
  const startDrag = (event) => {
    pointersRef.current.add(event.pointerId);
    downRef.current = { x: event.clientX, moved: pointersRef.current.size > 1 };
    dragRef.current = { x: event.clientX, left: scrollRef.current ? scrollRef.current.scrollLeft : 0 };
    if (event.currentTarget.setPointerCapture) event.currentTarget.setPointerCapture(event.pointerId);
  };
  const moveDrag = (event) => {
    const down = downRef.current;
    if (down && Math.abs(event.clientX - down.x) > 5) down.moved = true;
    if (dragRef.current && scrollRef.current) scrollRef.current.scrollLeft = dragRef.current.left - (event.clientX - dragRef.current.x);
  };
  const endDrag = (event) => {
    pointersRef.current.delete(event.pointerId);
    const down = downRef.current;
    dragRef.current = null;
    downRef.current = null;
    if (!down || down.moved || pointersRef.current.size > 0) return;
    const hit = document.elementFromPoint(event.clientX, event.clientY)?.closest?.('.timeline-point');
    const point = hit ? sortedPoints[Number(hit.dataset.index)] : null;
    const key = point ? pointKey(point) : null;
    setTappedKey(key && key !== tappedKey ? key : null);
  };
  const cancelDrag = (event) => {
    if (event.pointerId != null) pointersRef.current.delete(event.pointerId);
    dragRef.current = null;
    downRef.current = null;
  };
  return <section className="surface-section timeline-section">
    {heading}
    <div className="timeline-detail">{active
      ? <><b>{active.name}</b><em>{active.providerName} · {active.label}</em><strong>{active.amount}</strong><small>{active.absolute} · {active.relative}</small></>
      : <span className="timeline-detail-hint">点击或悬停圆点查看账号详情</span>}</div>
    <div className="reset-timeline" ref={scrollRef} onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerLeave={cancelDrag} onPointerCancel={cancelDrag}>
      <div className="timeline-track" style={{ width }}>
        <div className="timeline-axis" />
        <div className="timeline-now"><span>现在</span></div>
        {nearTicks.map((tick) => Math.round(toX(tick.at)) < 34 ? null : <div className="timeline-tick near" key={tick.at} style={{ left: Math.round(toX(tick.at)) }}><span>{tick.label}</span></div>)}
        {dayTicks.map((tick) => <div className="timeline-tick" key={tick.at} style={{ left: Math.round(toX(tick.at)) }}><span>{tick.label}</span></div>)}
        {sortedPoints.map((point, index) => {
          const provider = providers.find((item) => item.id === point.account.providerId);
          const x = Math.max(10, Math.round(toX(point.at)));
          const showLabel = x - lastLabelX >= 72;
          if (showLabel) lastLabelX = x;
          const label = windowLabel(point.meter);
          const d = new Date(point.at);
          const near = point.at - now <= NEAR_HOURS * 3600e3;
          const timeLabel = near ? pad(d.getHours()) + ':' + pad(d.getMinutes()) : (d.getMonth() + 1) + '/' + d.getDate() + ' ' + pad(d.getHours()) + '时';
          return <div key={point.account.id + '-' + point.meter.key} className="timeline-point" data-index={index} style={{ left: x }} onMouseEnter={() => setHovered(pointDetail(point))} onMouseLeave={() => setHovered(null)}>
            <i className={provider?.tone || 'slate'} />{showLabel && <span><b>{point.account.name}</b><em>{label + ' · ' + timeLabel}</em></span>}
          </div>;
        })}
      </div>
    </div>
  </section>;
}

function PriorityRow({ account, meter, provider, reminderRules, onOpenHistory }) {
  return <div className="priority-row clickable" data-history-source={account.id} role="button" tabIndex={0} title="点击查看额度趋势" onClick={(event) => onOpenHistory?.(account, event.currentTarget)} onKeyDown={(event) => { if (event.key === 'Enter') onOpenHistory?.(account, event.currentTarget); }}>
    <AccountIdentity account={account} provider={provider} />
    <div className="priority-meter"><div className="meter-track"><span className="meter-fill" style={{ width: `${meter.remaining}%` }} /></div><b>{formatAmount(meter)}</b></div>
    <div className="priority-reset"><Clock3 size={13} /><span title={formatResetAbsolute(meter.resetAt)}>{formatReset(meter.resetAt)}</span><RuleMarks meter={meter} rules={reminderRules} /></div>
  </div>;
}

function PriorityView({ accounts, providers, reminderRules, onOpenHistory }) {
  const [collapsed, setCollapsed] = useState({});
  const grouped = useMemo(() => {
    const byWindow = new Map();
    accounts.flatMap((account) => (account.windows || []).map((meter) => ({ account, meter }))).forEach((row) => {
      if (!byWindow.has(row.meter.key)) byWindow.set(row.meter.key, []);
      byWindow.get(row.meter.key).push(row);
    });
    // 组内固定按距重置时间从近到远排列，不可用的窗口沉底
    const byReset = (a, b) => {
      if ((a.meter.available === false) !== (b.meter.available === false)) return a.meter.available === false ? 1 : -1;
      const aReset = a.meter.resetAt ? new Date(a.meter.resetAt).getTime() : Infinity;
      const bReset = b.meter.resetAt ? new Date(b.meter.resetAt).getTime() : Infinity;
      if (aReset !== bReset) return aReset - bReset;
      return Number(b.meter.remaining || 0) - Number(a.meter.remaining || 0);
    };
    return [...byWindow.entries()]
      .sort(([a], [b]) => (durationOrder[a] || 9) - (durationOrder[b] || 9))
      .map(([key, rows]) => [key, rows.sort(byReset)]);
  }, [accounts]);
  return <div className="view-stack">
    <ResetTimeline accounts={accounts} providers={providers} />
    {grouped.map(([key, rows]) => <section className="surface-section" key={key}>
      <div className="section-heading"><div><h2>{rows[0]?.meter?.label || windowCatalog[key]?.label || key}</h2></div><span className="section-count">{rows.length} 个账号</span><button type="button" className="icon-button faint section-toggle" title={collapsed[key] ? '展开' : '收起'} onClick={() => setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }))}>{collapsed[key] ? <ChevronRight size={13} /> : <ChevronDown size={13} />}</button></div>
      {!collapsed[key] && <div className="priority-list">{rows.map(({ account, meter }) => <PriorityRow key={`${account.id}-${meter.key}`} account={account} meter={meter} provider={providers.find((item) => item.id === account.providerId)} reminderRules={reminderRules} onOpenHistory={onOpenHistory} />)}</div>}
    </section>)}
  </div>;
}

function WindowsView({ accounts, providers, reminderRules, embedded = false, onOpenHistory, onRelogin }) {
  const sorted = useMemo(() => [...accounts].sort((a, b) => {
    const aReset = Math.min(...a.windows.map((m) => m.resetAt ? new Date(m.resetAt).getTime() : Infinity));
    const bReset = Math.min(...b.windows.map((m) => m.resetAt ? new Date(m.resetAt).getTime() : Infinity));
    return aReset - bReset;
  }), [accounts]);
  return <div className="view-stack">
    {!embedded && <section className="view-intro"><div><h1>所有额度窗口</h1><p>每个账号只占一行，窗口和刷新时间始终放在一起。</p></div><span className="sort-note"><SlidersHorizontal size={15} /> 按最近刷新排序</span></section>}
    <section className="surface-section windows-section">
      <div className="windows-column-head"><span>账号</span><span>剩余进度</span><span>状态</span></div>
      <div className="windows-list">{sorted.map((account) => {
        const provider = providers.find((item) => item.id === account.providerId);
        const relogin = account.authStatus === 'reauth_required' ? reloginChannel(provider, account) : null;
        return <div className="account-window-row clickable" key={account.id} data-history-source={account.id} role="button" tabIndex={0} title="点击查看额度趋势" onClick={(event) => onOpenHistory?.(account, event.currentTarget)} onKeyDown={(event) => { if (event.key === 'Enter') onOpenHistory?.(account, event.currentTarget); }}>
          <div className="account-side"><AccountIdentity account={account} provider={provider} /><div className={`account-status ${account.status}`}><span className="status-dot" />{account.status === 'warning' ? '需处理' : '正常'}<small>{formatChecked(account.lastChecked)}</small></div>{relogin && <button type="button" className="text-button relogin-link" title={relogin.title} onClick={(event) => { event.stopPropagation(); onRelogin?.(account); }}><RefreshCw size={11} />{relogin.action}</button>}<AccountRuleMarks account={account} rules={reminderRules} /></div>
          <div className="account-meters">{account.windows.map((meter) => <MeterBar key={meter.key} meter={meter} />)}</div>
        </div>;
      })}</div>
    </section>
  </div>;
}

// 额度历史折线图：横轴时间、纵轴剩余额度（百分比窗口取 remaining，余额窗口取 amount），每个窗口维度一条线
// Antigravity 池窗口的配色与窗口目录一致（Gemini 池青蓝系、Claude/GPT 池珊瑚琥珀系）
const CHART_COLORS = { five_hour: 'var(--cyan)', daily: 'var(--sky)', weekly: 'var(--violet)', monthly: 'var(--coral)', yearly: 'var(--amber)', balance: 'var(--green)', mimo_plan: 'var(--coral)', gemini_pro: 'var(--sky)', gemini_flash: 'var(--cyan)', gemini_flash_lite: 'var(--green-deep)', agy_gemini_5h: 'var(--cyan)', agy_gemini_7d: 'var(--sky)', agy_claudegpt_5h: 'var(--coral)', agy_claudegpt_7d: 'var(--amber)' };
const CHART_FALLBACK_COLORS = ['var(--cyan)', 'var(--violet)', 'var(--coral)', 'var(--green)', 'var(--sky)'];
const chartColor = (key, index) => CHART_COLORS[key] || CHART_FALLBACK_COLORS[index % CHART_FALLBACK_COLORS.length];
// 动态窗口（agy_pool_*）没有固定配色：按 key 整体哈希取兜底色，同池在浪费图/趋势图间保持稳定
const keyColor = (key) => CHART_COLORS[key] || CHART_FALLBACK_COLORS[[...String(key)].reduce((sum, char) => sum + char.charCodeAt(0), 0) % CHART_FALLBACK_COLORS.length];
const chartValue = (sample) => sample.unit === '%' ? sample.remaining : Number(sample.amount ?? sample.remaining);
const formatChartValue = (sample, value) => sample.unit === '%' ? `${Math.round(value)}%` : `${sample.unit === 'CNY' ? '¥' : sample.unit}${Number(value).toFixed(2)}`;
const formatChartNumber = (value) => Number.isInteger(value) ? String(value) : Number(value).toFixed(2);
// 悬停详情：百分比之外带上具体数值（剩余 / 总量）；与卡片明细同规则，纯百分比窗口（总量缺失、为 0 或就是 100）没有额外数值，不显示
const formatChartDetail = (sample) => {
  const base = formatChartValue(sample, chartValue(sample));
  if (sample.unit !== '%' || !hasRealQuotaNumbers(sample.amount, sample.limit, sample.unit)) return base;
  return `${base} · 剩 ${formatChartNumber(sample.amount)} / ${formatChartNumber(sample.limit)}`;
};
const formatChartStamp = (at) => { const d = new Date(at); return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
// 该快照点的刷新周期：重置的绝对时间 + 相对该点的倒计时
const formatPointReset = (resetAt, pointAt) => {
  if (!resetAt) return '';
  const d = new Date(resetAt);
  const absolute = `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const minutes = Math.round((d.getTime() - new Date(pointAt).getTime()) / 60000);
  if (minutes <= 0) return `重置 ${absolute}`;
  if (minutes < 60) return `重置 ${absolute}（${minutes} 分钟后）`;
  if (minutes < 24 * 60) return `重置 ${absolute}（${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分后）`;
  return `重置 ${absolute}（${Math.floor(minutes / (24 * 60))} 天后）`;
};
// 详情条用的简短版：只要倒计时，保证一行放得下
const formatPointResetShort = (resetAt, pointAt) => {
  if (!resetAt) return '';
  const minutes = Math.round((new Date(resetAt).getTime() - new Date(pointAt).getTime()) / 60000);
  if (minutes <= 0) return '';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hours < 24) return mins ? `${hours}h${mins}m` : `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
};

const DAY_MS = 86_400_000;
const RANGE_PRESETS = [
  { id: 'all', label: '全部', ms: null },
  { id: '1d', label: '1天', ms: DAY_MS },
  { id: '7d', label: '7天', ms: 7 * DAY_MS },
  { id: '1m', label: '1个月', ms: 30 * DAY_MS },
];
const presetView = (rangeMs, fullStart, fullEnd) => {
  const fullSpan = Math.max(1, fullEnd - fullStart);
  if (!rangeMs || fullEnd <= fullStart) return null;
  const span = Math.min(rangeMs, fullSpan);
  if (span >= fullSpan - 1000) return null;
  return { start: fullEnd - span, end: fullEnd };
};
const rangeAvailable = (rangeMs, fullStart, fullEnd) => rangeMs == null || fullEnd - fullStart >= rangeMs - 60_000;
const matchRangeKey = (next, fullStart, fullEnd) => {
  const fullSpan = Math.max(1, fullEnd - fullStart);
  if (!next || next.end - next.start >= fullSpan - 60_000) return 'all';
  const span = next.end - next.start;
  for (const preset of RANGE_PRESETS) {
    if (preset.ms == null || !rangeAvailable(preset.ms, fullStart, fullEnd)) continue;
    if (Math.abs(span - preset.ms) <= Math.max(90_000, preset.ms * 0.03)) return preset.id;
  }
  return null;
};

function UsageChart({ points, hiddenKeys = [], rangeKey = '1d', onRangeKeyChange, fixedRangeLabel = null, onToast }) {
  const [hover, setHover] = useState(null);
  // 断线区间（无数据时段）的悬停提示：{ from, to } 为区间前后两个数据点的时间
  const [hoverGap, setHoverGap] = useState(null);
  // 点击选中：持久标记一个数据点（存时间戳，缩放/平移换视图后仍能对上原点）；
  // 点击图中其它位置取消选中；平移/捏合过的手势不视为点击
  const [selectedAt, setSelectedAt] = useState(null);
  // 自定义窗口：滚轮 / 平移后不再属于任一预设时使用；选中预设时忽略此值
  const [view, setView] = useState(null);
  const chartRootRef = useRef(null);
  const svgRef = useRef(null);
  const dragRef = useRef(null);
  const downRef = useRef(null);
  // 触屏双指捏合：跟踪活动触点坐标与捏合起点距离
  const pointersRef = useRef(new Map());
  const pinchRef = useRef(null);
  // 详情文字条窄窗口放不下时横向滑动看全（范围按钮固定右侧不随滚动）：
  // 触屏走原生横滚，鼠标按住拖动平移，悬停时竖向滚轮转为横向滑动
  const detailRef = useRef(null);
  const detailDragRef = useRef(null);
  useEffect(() => {
    const el = detailRef.current;
    if (!el) return undefined;
    // 与「即将刷新」栏同款：React 合成 wheel 是 passive 的，preventDefault 必须挂原生非 passive 监听；
    // 滑到头后不再拦截，整页继续正常滚动
    const onWheel = (event) => {
      if (Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      if (el.scrollWidth <= el.clientWidth) return;
      const delta = event.deltaMode === 1 ? event.deltaY * 33 : event.deltaMode === 2 ? event.deltaY * el.clientWidth : event.deltaY;
      const before = el.scrollLeft;
      el.scrollLeft = before + delta;
      if (el.scrollLeft !== before) event.preventDefault();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);
  const onDetailPointerDown = (event) => {
    if (event.pointerType !== 'mouse' || event.button !== 0) return;
    const el = detailRef.current;
    if (!el || el.scrollWidth <= el.clientWidth) return;
    event.preventDefault();
    detailDragRef.current = { pointerId: event.pointerId, startX: event.clientX, startScroll: el.scrollLeft };
    el.setPointerCapture?.(event.pointerId);
  };
  const onDetailPointerMove = (event) => {
    const drag = detailDragRef.current;
    const el = detailRef.current;
    if (!drag || !el || drag.pointerId !== event.pointerId) return;
    el.scrollLeft = drag.startScroll - (event.clientX - drag.startX);
  };
  const endDetailDrag = (event) => {
    if (detailDragRef.current && event?.pointerId != null && detailDragRef.current.pointerId !== event.pointerId) return;
    detailDragRef.current = null;
  };
  // 图表同时跟随容器宽、高：小窗保持原来的 470×184 基线，宽屏历史页会获得更高的绘图区，
  // 避免最大化后只把一条很扁的折线横向拉长。
  const [chartSize, setChartSize] = useState({ width: 470, height: 184 });
  useEffect(() => {
    const root = chartRootRef.current;
    const el = svgRef.current;
    if (!root || !el || typeof ResizeObserver === 'undefined') return undefined;
    const measure = () => {
      const width = Math.round(el.getBoundingClientRect().width);
      // 绘图区吃满容器分到的高度：svg 之外的所有子行（详情条、操作提示）按实际占位扣除。
      // 不能用固定估值加阈值（旧实现按 58px 估算、clientHeight>300 才放大）：
      // 字号随窗口密度变化会偏离估值，而容器高在 242~300px 的窗口落在死区里，
      // 图表停在 184px 基线，余量全堆在操作提示与图例之间形成空白带。
      const rootStyle = window.getComputedStyle(root);
      const chrome = parseFloat(rootStyle.paddingTop) + parseFloat(rootStyle.paddingBottom)
        + Array.from(root.children).reduce((sum, node) => {
          if (node === el) return sum;
          const style = window.getComputedStyle(node);
          return sum + node.offsetHeight + parseFloat(style.marginTop) + parseFloat(style.marginBottom);
        }, 0);
      // 下限 120px：桌面窗口与竖屏里趋势区至少 271px，绘图区不会低于 184 基线，这个下限碰不到；
      // 只有手机横屏（远程页去掉了 271px 下限、App 还占着状态栏）才会按更矮的余量绘制，避免图例被挤出卡片
      const height = Math.min(1400, Math.max(120, Math.round(root.clientHeight - chrome)));
      if (!Number.isFinite(width) || width < 300) return;
      setChartSize((old) => {
        const next = { width: Math.min(4000, width), height };
        return old.width === next.width && old.height === next.height ? old : next;
      });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    measure();
    return () => observer.disconnect();
  }, []);
  const W = chartSize.width; const H = chartSize.height;
  const PAD = { l: 36, r: 12, t: 14, b: 24 };
  const innerW = W - PAD.l - PAD.r;
  const innerH = H - PAD.t - PAD.b;
  const { allKeys, samples, allPercent, fullStart, fullEnd, breakGapMs } = useMemo(() => {
    const keys = [...new Set(points.flatMap((point) => Object.keys(point.windows || {})))]
      .sort((a, b) => (durationOrder[a] || 9) - (durationOrder[b] || 9));
    // 抽样上限放宽到 2000，滚轮放大后仍能看清细节
    const stride = Math.max(1, Math.ceil(points.length / 2000));
    const sampled = points.filter((_point, index) => index % stride === 0 || index === points.length - 1);
    const percentOnly = keys.every((key) => sampled.every((point) => !point.windows?.[key] || point.windows[key].unit === '%'));
    // 断线阈值 = 2 倍采样中位间隔且至少 10 分钟：默认 5 分钟轮询时正好 10 分钟，选了更长轮询间隔的账号按自身节奏放宽
    const times = sampled.map((point) => new Date(point.at).getTime());
    const gaps = times.slice(1).map((at, index) => at - times[index]).filter((gap) => gap > 0).sort((a, b) => a - b);
    const medianGap = gaps.length >= 3 ? gaps[Math.floor(gaps.length / 2)] : 5 * 60_000;
    return {
      allKeys: keys, samples: sampled, allPercent: percentOnly,
      fullStart: sampled.length ? new Date(sampled[0].at).getTime() : 0,
      fullEnd: sampled.length ? new Date(sampled[sampled.length - 1].at).getTime() : 0,
      breakGapMs: Math.max(medianGap * 2, 10 * 60_000),
    };
  }, [points]);
  const rangeMs = RANGE_PRESETS.find((item) => item.id === rangeKey)?.ms;
  // 有自定义窗口（滚轮 / 平移）时用它；否则按当前档位贴到最新一端
  const shown = view ?? presetView(rangeMs, fullStart, fullEnd);
  const applyView = (next) => {
    setView(next);
    onRangeKeyChange?.(matchRangeKey(next, fullStart, fullEnd));
  };
  // 滚轮与触屏双指共用的缩放：以锚点（ratio 对应的时刻）为中心收缩/放大时间窗口
  const zoomAt = (ratio, factor) => {
    const fullSpan = Math.max(1, fullEnd - fullStart);
    const cur = shown || { start: fullStart, end: fullEnd };
    const curSpan = cur.end - cur.start;
    const minSpan = Math.min(fullSpan, Math.max(10 * 60_000, fullSpan / 50));
    const nextSpan = Math.min(fullSpan, Math.max(minSpan, curSpan * factor));
    if (Math.abs(nextSpan - curSpan) < 1000) return;
    const anchor = cur.start + curSpan * ratio;
    const nextStart = Math.min(Math.max(fullStart, anchor - nextSpan * ratio), fullEnd - nextSpan);
    applyView(nextSpan >= fullSpan ? null : { start: nextStart, end: nextStart + nextSpan });
  };
  useEffect(() => {
    if (rangeMs != null && !rangeAvailable(rangeMs, fullStart, fullEnd)) onRangeKeyChange?.('all');
  }, [rangeMs, fullStart, fullEnd]);
  // React 根节点上的 wheel 监听是 passive 的，必须自己绑非 passive 监听才能 preventDefault
  useEffect(() => {
    const el = svgRef.current;
    if (!el || samples.length < 2) return undefined;
    const onWheel = (event) => {
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (((event.clientX - rect.left) / rect.width) * W - PAD.l) / innerW));
      zoomAt(ratio, event.deltaY > 0 ? 1.3 : 1 / 1.3);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [fullStart, fullEnd, samples.length, shown?.start, shown?.end, W]);
  // 图例开关：隐藏的线不参与绘制；兜底不允许全部隐藏
  const seriesKeys = allKeys.filter((key) => !hiddenKeys.includes(key));
  const visibleKeys = seriesKeys.length ? seriesKeys : allKeys;
  if (!allKeys.length || !samples.length) return <div className="settings-empty chart-empty">历史记录里没有可绘制的额度窗口</div>;
  const start = shown?.start ?? fullStart;
  const end = shown?.end ?? fullEnd;
  const span = Math.max(1, end - start);
  const ranged = samples.filter((point) => { const at = new Date(point.at).getTime(); return at >= start && at <= end; });
  const drawn = ranged.length ? ranged : samples;
  const single = samples.length === 1;
  const toX = (at) => PAD.l + (single ? innerW / 2 : ((at - start) / span) * innerW);
  const values = drawn.flatMap((point) => visibleKeys.map((key) => point.windows?.[key]).filter(Boolean).map(chartValue));
  // 纵轴随可见折线的实际范围自适应（例如只剩 30% 附近的 5 小时线时不必再顶到 100%）；百分比窗口的上下限夹在 0–100 之间
  const yMin = values.length ? Math.min(...values) : 0;
  const yMax = values.length ? Math.max(...values) : (allPercent ? 100 : 1);
  const yPad = Math.max((yMax - yMin) * 0.15, allPercent ? 5 : Math.max(yMax * 0.02, 1));
  const yLo = allPercent ? Math.max(0, yMin - yPad) : yMin - yPad;
  const yHi = allPercent ? Math.min(100, yMax + yPad) : yMax + yPad;
  const toY = (value) => PAD.t + (1 - (value - yLo) / Math.max(1e-9, yHi - yLo)) * innerH;
  const paths = visibleKeys.map((key) => {
    const segments = [];
    let current = '';
    for (let index = 0; index < drawn.length; index++) {
      const point = drawn[index];
      const sample = point.windows?.[key];
      // 与上一点的间隔超过断线阈值（程序关闭等无数据时段）时断开，不强行连线
      const gapFromPrev = index > 0 ? new Date(point.at).getTime() - new Date(drawn[index - 1].at).getTime() : Infinity;
      if (!sample || gapFromPrev > breakGapMs) { if (current) { segments.push(current); current = ''; } if (!sample) continue; }
      const command = `${current ? 'L' : 'M'}${toX(new Date(point.at).getTime()).toFixed(1)},${toY(chartValue(sample)).toFixed(1)}`;
      current += command;
    }
    if (current) segments.push(current);
    return { key, segments };
  });
  const rangeDays = span / 86_400_000;
  const formatTick = (at) => {
    const d = new Date(at);
    const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    return rangeDays <= 1.5 ? hm : rangeDays <= 10 ? `${d.getMonth() + 1}/${d.getDate()} ${hm}` : `${d.getMonth() + 1}/${d.getDate()}`;
  };
  const xTicks = single ? [start] : [0, 1, 2, 3, 4].map((index) => start + (span * index) / 4);
  const yTicks = [0, 1, 2, 3].map((index) => yLo + ((yHi - yLo) * index) / 3);
  const formatYTick = (value) => allPercent ? `${Math.round(value)}%` : value >= 100 ? String(Math.round(value)) : value.toFixed(1);
  // 悬停：8px 内吸附到最近数据点；落在断线区间（无数据时段）时给出“暂无数据”提示；其余情况沿用最近点
  const moveHover = (clientX) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || !drawn.length) return;
    const x = ((clientX - rect.left) / rect.width) * W;
    const ats = drawn.map((point) => new Date(point.at).getTime());
    let best = 0;
    let bestDistance = Infinity;
    ats.forEach((at, index) => {
      const distance = Math.abs(toX(at) - x);
      if (distance < bestDistance) { bestDistance = distance; best = index; }
    });
    if (bestDistance <= 8) { setHover(best); setHoverGap(null); return; }
    const t = start + ((x - PAD.l) / innerW) * span;
    const gapIndex = ats.findIndex((at, index) => index < ats.length - 1 && t > at && t < ats[index + 1] && ats[index + 1] - at > breakGapMs);
    if (gapIndex >= 0) { setHover(null); setHoverGap({ from: ats[gapIndex], to: ats[gapIndex + 1] }); return; }
    setHover(best); setHoverGap(null);
  };
  // 触屏适配：跟踪活动触点，两根手指时进入捏合缩放，单指沿用平移/悬停
  const startPan = (event) => {
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    event.currentTarget.setPointerCapture?.(event.pointerId);
    downRef.current = { x: event.clientX, y: event.clientY, moved: false };
    if (pointersRef.current.size === 2) {
      // 第二根手指落下：平移转为捏合缩放；捏合不算点击
      if (downRef.current) downRef.current.moved = true;
      const [a, b] = [...pointersRef.current.values()];
      pinchRef.current = { distance: Math.hypot(a.x - b.x, a.y - b.y) };
      dragRef.current = null;
      return;
    }
    const cur = shown;
    if (!cur) return;
    dragRef.current = { x: event.clientX, start: cur.start, end: cur.end };
  };
  const movePan = (event) => {
    if (pointersRef.current.has(event.pointerId)) pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    // 按住并移动超过阈值后本次手势不再是点击（平移/捏合）
    if (downRef.current && (Math.abs(event.clientX - downRef.current.x) > 4 || Math.abs(event.clientY - downRef.current.y) > 4)) downRef.current.moved = true;
    const pinch = pinchRef.current;
    if (pinch && pointersRef.current.size >= 2) {
      // 双指向外拉（距离变大）放大，向里收（距离变小）缩小；以两指中点为缩放锚点
      const [a, b] = [...pointersRef.current.values()];
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      const rect = svgRef.current?.getBoundingClientRect();
      if (rect && distance > 0 && pinch.distance > 0) {
        const factor = pinch.distance / distance;
        if (Math.abs(factor - 1) > 0.02) {
          const ratio = Math.min(1, Math.max(0, ((((a.x + b.x) / 2 - rect.left) / rect.width) * W - PAD.l) / innerW));
          zoomAt(ratio, factor);
          pinch.distance = distance;
        }
      }
      setHover(null);
      setHoverGap(null);
      return;
    }
    const drag = dragRef.current;
    if (!drag) { moveHover(event.clientX); return; }
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return;
    const viewSpan = drag.end - drag.start;
    const shift = ((event.clientX - drag.x) / rect.width) * (W / innerW) * viewSpan;
    const nextStart = Math.min(Math.max(fullStart, drag.start - shift), fullEnd - viewSpan);
    applyView({ start: nextStart, end: nextStart + viewSpan });
    setHover(null);
  };
  const endPan = (event) => {
    if (event?.pointerId != null) pointersRef.current.delete(event.pointerId);
    else pointersRef.current.clear();
    if (pointersRef.current.size < 2) pinchRef.current = null;
    // 捏合结束还剩一根手指时从当前位置接着平移；全部抬起则结束本次手势
    if (pointersRef.current.size === 1) {
      const remaining = [...pointersRef.current.values()][0];
      dragRef.current = shown ? { x: remaining.x, start: shown.start, end: shown.end } : null;
    } else dragRef.current = null;
    // 未移动且全部手指抬起的按下-抬起视为点击：命中数据点则选中，点空白处取消选中
    const down = downRef.current;
    downRef.current = null;
    if (down && !down.moved && pointersRef.current.size === 0) selectAt(down.x, down.y);
  };
  const cancelPan = (event) => {
    downRef.current = null;
    endPan(event);
  };
  // 点击选点：取横纵平面距离最近的数据点（半径 12px 内命中），否则取消选中
  const selectAt = (clientX, clientY) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || !drawn.length) { setSelectedAt(null); return; }
    const x = ((clientX - rect.left) / rect.width) * W;
    const y = ((clientY - rect.top) / rect.height) * H;
    let best = -1;
    let bestDistance = Infinity;
    drawn.forEach((point, index) => {
      const px = toX(new Date(point.at).getTime());
      let distance = Math.abs(px - x);
      for (const key of visibleKeys) {
        const sample = point.windows?.[key];
        if (sample) distance = Math.min(distance, Math.hypot(px - x, toY(chartValue(sample)) - y));
      }
      if (distance < bestDistance) { bestDistance = distance; best = index; }
    });
    setSelectedAt(best >= 0 && bestDistance <= 12 ? new Date(drawn[best].at).getTime() : null);
  };
  const hoverPoint = hover == null ? null : drawn[hover];
  const hoverX = hoverPoint ? toX(new Date(hoverPoint.at).getTime()) : 0;
  // 选中点：当前视图内仍存在时才显示标记（被平移/缩放移出视图时暂时休眠，不移除）
  const selectedPoint = selectedAt == null ? null : (drawn.find((point) => new Date(point.at).getTime() === selectedAt) || null);
  const selectedX = selectedPoint ? toX(new Date(selectedPoint.at).getTime()) : 0;
  // 键盘浏览：方向键逐点移动选中点，Home/End 跳到最早/最新；↑/↓ 与 ←/→ 等效
  // （时间轴上没有上下维度，统一为前一个/后一个点）。有可见时间窗（预设或缩放/
  // 平移出的自定义窗口）时，选中点走到可见边缘会带着窗口平移继续——边缘锚定：
  // 窗口只在越界时滑动且保持跨度，不越界就原地移动；
  // 无选中（或选中点被移出视图休眠）时从当前视图最新的点起步，与热力图一致
  const stepSelection = (index) => {
    const next = samples[Math.max(0, Math.min(samples.length - 1, index))];
    if (!next) return;
    const at = new Date(next.at).getTime();
    if (shown && (at < shown.start || at > shown.end)) {
      const spanKeep = shown.end - shown.start;
      if (at < shown.start) {
        const start = Math.max(fullStart, at - spanKeep * 0.1);
        applyView({ start, end: Math.min(fullEnd, start + spanKeep) });
      } else {
        const end = Math.min(fullEnd, at + spanKeep * 0.1);
        applyView({ start: Math.max(fullStart, end - spanKeep), end });
      }
    }
    setSelectedAt(at);
  };
  const handleChartKey = (event) => {
    if (!samples.length) return;
    const anchor = selectedPoint || drawn[drawn.length - 1];
    const base = anchor ? samples.indexOf(anchor) : samples.length - 1;
    if (event.key === 'Home') { event.preventDefault(); stepSelection(0); return; }
    if (event.key === 'End') { event.preventDefault(); stepSelection(samples.length - 1); return; }
    const delta = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
    if (delta === undefined) return;
    event.preventDefault();
    stepSelection((base < 0 ? samples.length - 1 : base) + delta);
  };
  // 详情条优先级：悬停点 > 断线提示 > 选中点（悬停离开后回落到选中的常驻信息）
  const detailPoint = hoverPoint || (!hoverGap ? selectedPoint : null);
  const pickRange = (preset) => {
    if (!rangeAvailable(preset.ms, fullStart, fullEnd)) {
      // 保留可点击状态而不是 disabled：触屏上点按也有反馈，而不是毫无响应
      onToast?.({ id: Date.now(), ok: false, message: `「${preset.label}」暂不可用：历史记录不足` });
      return;
    }
    setView(presetView(preset.ms, fullStart, fullEnd));
    onRangeKeyChange?.(preset.id);
  };
  return <div ref={chartRootRef} className={`usage-chart ${shown ? 'zoomed' : ''}`}>
    <div className="chart-detail">
      <div
        className="chart-detail-main"
        ref={detailRef}
        onPointerDown={onDetailPointerDown}
        onPointerMove={onDetailPointerMove}
        onPointerUp={endDetailDrag}
        onPointerCancel={endDetailDrag}
      >{detailPoint ? <>
        <b>{formatChartStamp(detailPoint.at)}</b>
        {visibleKeys.map((key, index) => {
          const sample = detailPoint.windows?.[key];
          if (!sample) return null;
          const reset = formatPointResetShort(sample.resetAt, detailPoint.at);
          return <span className="chart-detail-item" key={key} title={[windowCatalog[key]?.label || key, formatChartDetail(sample), reset].filter(Boolean).join(' ')}><i style={{ background: chartColor(key, index) }} />{windowCatalog[key]?.short || key}<b>{formatChartDetail(sample)}</b>{reset && <small>{reset}</small>}</span>;
        })}
      </> : hoverGap ? <span className="chart-detail-hint">{formatChartStamp(hoverGap.from)} – {formatChartStamp(hoverGap.to)} · 该时段暂无数据</span> : <span className="chart-detail-hint">悬停、点击或用方向键选择数据点，查看数值与重置时间</span>}</div>
      <div className="range-control" role="group" aria-label="趋势时间范围" onPointerDown={(event) => event.stopPropagation()}>
        {/* 周期过滤(浪费 → 查看期间趋势)下点集已裁剪,预设范围按钮换成周期标签 */}
        {fixedRangeLabel
          ? <span className="range-control-fixed" title="已按所选周期过滤趋势记录">{fixedRangeLabel}</span>
          : RANGE_PRESETS.map((preset) => {
            const available = rangeAvailable(preset.ms, fullStart, fullEnd);
            return <button type="button" key={preset.id} className={rangeKey === preset.id ? 'active' : ''} aria-disabled={!available || undefined} title={available ? preset.label : `历史不足 ${preset.label}`} onClick={() => pickRange(preset)}>{preset.label}</button>;
          })}
      </div>
    </div>
    <svg ref={svgRef} viewBox={`0 0 ${W} ${H}`} tabIndex={0} role="img" aria-label="额度趋势折线图，方向键选择数据点" onKeyDown={handleChartKey} onPointerDown={startPan} onPointerMove={movePan} onPointerUp={endPan} onPointerCancel={cancelPan} onMouseLeave={() => { setHover(null); setHoverGap(null); downRef.current = null; endPan(); }}>
      {yTicks.map((value) => <g key={value}><line x1={PAD.l} x2={W - PAD.r} y1={toY(value)} y2={toY(value)} className="chart-grid" /><text x={PAD.l - 6} y={toY(value) + 3} className="chart-y-label">{formatYTick(value)}</text></g>)}
      {xTicks.map((at) => <text key={Math.round(at)} x={Math.min(Math.max(toX(at), PAD.l + 16), W - PAD.r - 16)} y={H - 7} className="chart-x-label">{formatTick(at)}</text>)}
      {paths.map((path, index) => path.segments.map((d) => <path key={`${path.key}-${d.slice(0, 12)}`} d={d} fill="none" stroke={chartColor(path.key, index)} strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" />))}
      {/* 点稀疏（放大看细节）时标出每个数据点；缩小看全程时不标，悬停照样有详情 */}
      {drawn.length <= 40 && paths.map((path, index) => drawn.map((point) => {
        const sample = point.windows?.[path.key];
        return sample ? <circle key={`${path.key}-${point.at}`} cx={toX(new Date(point.at).getTime())} cy={toY(chartValue(sample))} r={drawn.length === 1 ? 3 : 2} fill={chartColor(path.key, index)} /> : null;
      }))}
      {/* 点击选中的常驻标记：竖线 + 空心圆环（与悬停的实心点区分）；正悬停在选中点上时由悬停标记覆盖 */}
      {selectedPoint && selectedPoint !== hoverPoint && <g>
        <line x1={selectedX} x2={selectedX} y1={PAD.t} y2={H - PAD.b} className="chart-cursor selected" />
        {visibleKeys.map((key, index) => {
          const sample = selectedPoint.windows?.[key];
          return sample ? <circle key={key} cx={selectedX} cy={toY(chartValue(sample))} r="3.5" fill="none" stroke={chartColor(key, index)} strokeWidth="1.6" /> : null;
        })}
      </g>}
      {hoverPoint && <g>
        <line x1={hoverX} x2={hoverX} y1={PAD.t} y2={H - PAD.b} className="chart-cursor" />
        {visibleKeys.map((key, index) => {
          const sample = hoverPoint.windows?.[key];
          return sample ? <circle key={key} cx={hoverX} cy={toY(chartValue(sample))} r="3" fill={chartColor(key, index)} stroke="var(--surface)" strokeWidth="1.4" /> : null;
        })}
      </g>}
    </svg>
    {samples.length > 1 && <div className="chart-tools"><span className="chart-hint">滚轮 / 双指缩放 · 放大后拖动平移</span></div>}
  </div>;
}

// ── 浪费统计视图 ──
// 周期档案的 from/end/observedAt 都是 ISO 字符串，展示时只取 MM/DD
const formatWasteDay = (iso) => { const d = new Date(iso); return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`; };
// 由重置时间反推周期起点（仅用于展示区间）：周 = 前 7 天，月 = 前一个月，年 = 前一年
const wasteCycleStart = (endIso, windowKey) => {
  const date = new Date(endIso);
  if (windowKey === 'yearly') date.setFullYear(date.getFullYear() - 1);
  else if (windowKey === 'monthly') date.setMonth(date.getMonth() - 1);
  else date.setDate(date.getDate() - 7);
  return date.toISOString();
};
// 失真周期的时间缺口：距重置约 X
const formatWasteGap = (gapMs) => {
  const minutes = Math.round(Number(gapMs) / 60000);
  if (!Number.isFinite(minutes) || minutes < 60) return `${Math.max(1, minutes || 0)} 分钟`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} 小时`;
  return `${Math.round(minutes / (24 * 60))} 天`;
};

// 浪费统计视图：每根柱子是一个周期区间（最新在右），柱高 = 周期末剩余百分比（即浪费率）
// 右键(触屏长按)周期柱可按该周期查看本机消耗 / 官方用量 / 趋势
function WasteView({ account, wasteWindows, onViewLocalUsage, onViewProviderUsage, onViewTrend }) {
  const [cycles, setCycles] = useState(null);
  const [curWindow, setCurWindow] = useState(wasteWindows[0]);
  const [hover, setHover] = useState(null);
  // 触屏没有悬停：点击柱子选中、再点一次或点空白处取消；悬停优先于选中展示
  const [selectedKey, setSelectedKey] = useState(null);
  // 右键 / 触屏长按弹出的周期菜单:{ x, y, cycle }
  const [contextMenu, setContextMenu] = useState(null);
  const [dragging, setDragging] = useState(false);
  const scrollRef = useRef(null);
  const dragRef = useRef(null);
  const downRef = useRef(null);
  const pointersRef = useRef(new Set());
  useEffect(() => {
    let active = true;
    // 网页演示模式没有周期档案接口，直接降级为空状态
    if (!window.quotaDesk?.getCycles) { setCycles([]); return undefined; }
    window.quotaDesk.getCycles(account.id).then((rows) => { if (active) setCycles(rows || []); }).catch(() => { if (active) setCycles([]); });
    return () => { active = false; };
  }, [account.id, account.lastChecked]);
  // 厂商配置变化时收敛到第一个可统计窗口
  useEffect(() => { if (!wasteWindows.includes(curWindow)) setCurWindow(wasteWindows[0]); }, [wasteWindows, curWindow]);
  const windowCycles = useMemo(() => (cycles || []).filter((cycle) => cycle.window === curWindow)
    .sort((a, b) => new Date(a.end).getTime() - new Date(b.end).getTime()), [cycles, curWindow]);
  // 进行中的当前周期：来自实时额度数据，不在周期档案里；停用账号的实时数据冻结在停用时刻，
  // resetAt 已成过去时，不能当成“进行中”展示
  const meter = (account.windows || []).find((item) => item.key === curWindow);
  const nowCycle = useMemo(() => (meter?.resetAt && !account.disabled ? {
    now: true, remaining: Math.max(0, Math.min(100, Math.round(meter.remaining))),
    from: wasteCycleStart(meter.resetAt, curWindow), end: meter.resetAt,
  } : null), [meter, curWindow, account.disabled]);
  const shown = useMemo(() => [...windowCycles, ...(nowCycle ? [nowCycle] : [])], [windowCycles, nowCycle]);
  // 只有可靠的完整自然周期计入统计；失真周期的浪费值只是上界，提前重置的周期不完整
  const good = windowCycles.filter((cycle) => cycle.reliable && cycle.kind === 'natural');
  const avg = good.length ? good.reduce((sum, cycle) => sum + cycle.remaining, 0) / good.length : null;
  const total = good.reduce((sum, cycle) => sum + cycle.remaining, 0) / 100;
  const empty = cycles !== null && windowCycles.length === 0;
  // 周期过多出现横向滚动时，默认停在最右侧（最新周期）
  useEffect(() => { const el = scrollRef.current; if (el) el.scrollLeft = el.scrollWidth; }, [shown.length, curWindow]);
  // 周期展示起点：归档的 from 是首次观测时间，应用中途开始记录时会晚于真实起点；
  // 自然到期的周期真实起点 = 结束时刻 − 周期长度，两者取较早者展示（提前重置的周期起点不可考，沿用观测值）
  const displayFrom = (cycle) => {
    if (cycle.kind !== 'natural') return cycle.from;
    const derived = wasteCycleStart(cycle.end, curWindow);
    return new Date(cycle.from).getTime() <= new Date(derived).getTime() ? cycle.from : derived;
  };
  // 单行详情条内容：按周期形态（进行中 / 提前重置 / 失真 / 可靠）组织
  const cycleKey = (cycle, index) => cycle.now ? 'now' : `${cycle.end}-${index}`;
  const selectedCycle = selectedKey == null ? null : shown.find((cycle, index) => cycleKey(cycle, index) === selectedKey) || null;
  const renderDetail = (cycle) => {
    const range = `${formatWasteDay(displayFrom(cycle))} → ${formatWasteDay(cycle.end)}`;
    if (cycle.now) return <>
      <span className="when">{range}（进行中）</span>
      <span>剩余 <b>{cycle.remaining}%</b> 未用</span>
      <span><span title={formatResetAbsolute(cycle.end)}>{formatResetCompact(cycle.end)} 后重置</span> · 记录 {formatChartStamp(account.lastChecked)}</span>
    </>;
    const observed = <span>{cycle.refill ? '回补前记录于' : '记录于'} <b>{formatChartStamp(cycle.observedAt)}</b></span>;
    const amount = hasRealQuotaNumbers(cycle.amount, cycle.limit) ? <span>剩 <b>{formatChartNumber(cycle.amount)} / {formatChartNumber(cycle.limit)}</b></span> : null;
    // 周期中途被厂商提前回满（resetAt 不变）：浪费取回补那一刻的剩余，回补后的附赠额度只作附注
    const refillNote = cycle.refill ? <span className="warn">⚡ {formatChartStamp(cycle.refill.at)} 提前回满{cycle.refill.count > 1 ? ` ${cycle.refill.count} 次` : ''} · 额外 {formatWasteGap(new Date(cycle.end).getTime() - new Date(cycle.refill.at).getTime())} · 到期剩 {Math.round(cycle.refill.remaining)}%（不计入）</span> : null;
    if (cycle.kind === 'early') return <><span className="when">{range} 周期</span><span className="warn">⚡ 厂商提前重置：剩余 {Math.round(cycle.remaining)}% 被清零</span>{observed}</>;
    if (!cycle.reliable) return <><span className="when">{range} 周期</span><span>浪费 <b>≤{Math.round(cycle.remaining)}%</b></span>{amount}{observed}<span className="warn">可能失真：距{cycle.refill ? '回补' : '重置'}约 {formatWasteGap(cycle.gapMs)}</span>{refillNote}</>;
    return <><span className="when">{range} 周期</span><span>浪费 <b>{Math.round(cycle.remaining)}%</b></span>{amount}{observed}{refillNote}</>;
  };
  // 周期过多柱宽触底时横向拖动平移；未移动就抬起视为点击（命中柱子选中/切换，点空白取消）
  const startDrag = (event) => {
    pointersRef.current.add(event.pointerId);
    downRef.current = { x: event.clientX, moved: pointersRef.current.size > 1 };
    const el = scrollRef.current;
    if (!el) return;
    dragRef.current = { x: event.clientX, left: el.scrollLeft };
    el.setPointerCapture?.(event.pointerId);
    setDragging(true);
  };
  const moveDrag = (event) => {
    const down = downRef.current;
    if (down && Math.abs(event.clientX - down.x) > 5) down.moved = true;
    const drag = dragRef.current;
    if (!drag || !scrollRef.current) return;
    scrollRef.current.scrollLeft = drag.left - (event.clientX - drag.x);
  };
  const endDrag = (event) => {
    pointersRef.current.delete(event.pointerId);
    const down = downRef.current;
    dragRef.current = null;
    downRef.current = null;
    setDragging(false);
    if (!down || down.moved || pointersRef.current.size > 0) return;
    const key = document.elementFromPoint(event.clientX, event.clientY)?.closest?.('.waste-col')?.dataset.key;
    setSelectedKey(key && key !== selectedKey ? key : null);
  };
  const cancelDrag = (event) => {
    if (event.pointerId != null) pointersRef.current.delete(event.pointerId);
    dragRef.current = null;
    downRef.current = null;
    setDragging(false);
  };
  // 键盘浏览：左右方向键在周期柱间移动选中（复用点击选中的状态），Home/End 跳到最老/最新；
  // 周期过多横向滚动时把选中柱滚进视野
  const cycleKeys = shown.map((cycle, index) => cycleKey(cycle, index));
  const stepSelection = (index) => {
    const next = Math.max(0, Math.min(shown.length - 1, index));
    if (!shown[next]) return;
    setSelectedKey(cycleKeys[next]);
    // 周期过多横向滚动时把选中柱滚进视野；rAF 在后台/被遮挡的窗口里不触发，直接滚动
    scrollRef.current?.querySelector(`[data-key="${cycleKeys[next]}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  const handleWasteKey = (event) => {
    if (!shown.length) return;
    const base = selectedKey != null ? cycleKeys.indexOf(selectedKey) : shown.length - 1;
    if (event.key === 'Home') { event.preventDefault(); stepSelection(0); return; }
    if (event.key === 'End') { event.preventDefault(); stepSelection(shown.length - 1); return; }
    // ↑/↓ 与 ←/→ 等效：柱状图只有时间一个维度，四个方向键都能切，向热力图的使用习惯看齐
    const delta = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
    if (delta === undefined) return;
    event.preventDefault();
    stepSelection((base < 0 ? shown.length - 1 : base) + delta);
  };
  // 选中期间点到图表区域以外（页签、图例等）也取消选中
  useEffect(() => {
    if (selectedKey == null) return undefined;
    const onPointerDown = (event) => {
      if (!event.target.closest?.('.waste-scroll')) setSelectedKey(null);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [selectedKey]);
  // 右键 / 触屏长按周期柱 → 周期菜单;点菜单外、Esc 或开始拖动时收起
  useEffect(() => {
    if (!contextMenu) return undefined;
    const close = () => setContextMenu(null);
    const onKey = (event) => { if (event.key === 'Escape') close(); };
    window.addEventListener('resize', close);
    document.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('resize', close); document.removeEventListener('keydown', onKey); };
  }, [contextMenu]);
  // 菜单项:把该周期换成本机用量 / 官方用量 / 趋势的统计期间;进行中的周期终点收在当前时刻
  const openContextMenu = (event, cycle) => {
    if (!onViewTrend && !onViewProviderUsage && !onViewLocalUsage) return;
    event.preventDefault();
    setContextMenu({ x: event.clientX, y: event.clientY, cycle });
    setSelectedKey(null);
  };
  const contextPeriod = (cycle) => {
    const fromMs = Date.parse(displayFrom(cycle));
    const endMs = Date.parse(cycle.end);
    const toMs = Math.min(Number.isFinite(endMs) ? endMs : Date.now(), Date.now());
    if (!Number.isFinite(fromMs) || fromMs >= toMs) return null;
    return { fromMs, toMs, label: `${formatWasteDay(displayFrom(cycle))}→${formatWasteDay(cycle.end)}${cycle.now ? ' 进行中' : ''}` };
  };
  // 顺序与文案保持稳定;各项入口由 HistoryView 按账号能力决定是否提供
  const contextItems = (() => {
    if (!contextMenu) return [];
    const period = contextPeriod(contextMenu.cycle);
    if (!period) return [];
    return [
      onViewLocalUsage && { key: 'local', label: '查看期间本机消耗', run: () => onViewLocalUsage(period) },
      onViewProviderUsage && { key: 'provider', label: '查看期间官方用量', run: () => onViewProviderUsage(period) },
      onViewTrend && { key: 'trend', label: '查看期间趋势', run: () => onViewTrend(period) },
    ].filter(Boolean);
  })();
  const softColor = `color-mix(in srgb, ${keyColor(curWindow)} 30%, transparent)`;
  // 柱子少时每根都标完整区间；多了只标结束日期并按需抽稀，避免文字挤在一起
  const compactLabels = shown.length <= 6;
  const labelStep = Math.max(1, Math.ceil(shown.length / 12));
  return <div className="waste-view">
    <div className="waste-row">
      {wasteWindows.length >= 2
        ? <div className="seg-control">{wasteWindows.map((key) => <button type="button" key={key} className={curWindow === key ? 'active' : ''} onClick={() => { setCurWindow(key); setSelectedKey(null); }}>{wasteWindowLabel(key)} 额度</button>)}</div>
        : <span className="waste-label">{wasteWindowLabel(curWindow)} 额度 · 浪费统计</span>}
      <span className="waste-stats">{windowCycles.length ? <>
        <span>{windowCycles.length} 个周期</span><span>平均浪费 <b>{avg != null ? `${avg.toFixed(0)}%` : '—'}</b>（{good.length} 可靠）</span>{good.length ? <span>累计 <b>{Math.round(total * 100) / 100}</b> 倍额度</span> : <span>累计 —</span>}
      </> : <><span>0 个周期</span><span>平均浪费 —</span><span>累计 —</span></>}</span>
    </div>
    <div className="chart-detail waste-detail">{hover ? renderDetail(hover) : selectedCycle ? renderDetail(selectedCycle) : <span className="chart-detail-hint">{empty ? '点击柱子查看当前周期详情' : '点击、悬停或用方向键选择柱子查看周期详情 · 周期过多时可左右拖动'}</span>}</div>
    <div className={`waste-scroll${dragging ? ' dragging' : ''}`} ref={scrollRef} tabIndex={0} role="group" aria-label="周期浪费柱状图，方向键选择周期" onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={cancelDrag} onPointerLeave={cancelDrag} onKeyDown={handleWasteKey}>
      <div className={`waste-plot ${curWindow === 'monthly' ? 'mo' : 'wk'}`}>
        {!empty && [25, 50, 75].map((value) => <div key={value} className="waste-gridline" style={{ bottom: `${value}%` }} />)}
        {!empty && avg != null && <div className="waste-avg" style={{ bottom: `${Math.min(100, avg)}%` }}><em>平均 {avg.toFixed(0)}%</em></div>}
        {empty && !nowCycle && <div className="waste-empty-hint"><span>还没有已完成的周期</span><span>第一个周期重置后自动生成统计</span></div>}
        {shown.map((cycle, index) => {
          const key = cycleKey(cycle, index);
          const classes = ['waste-col', cycle.now ? 'now' : cycle.kind === 'early' ? 'early' : !cycle.reliable ? 'bad' : '', cycle.refill ? 'refill' : '', hover === cycle || selectedKey === key ? 'hot' : ''].filter(Boolean).join(' ');
          const tip = `${formatWasteDay(displayFrom(cycle))} → ${formatWasteDay(cycle.end)}${cycle.now ? '（进行中）' : ` · 浪费 ${Math.round(cycle.remaining)}%${cycle.refill ? ' · 中途提前回满' : ''}`}`;
          return <div key={key} className={classes} data-key={key} title={tip} onMouseEnter={() => setHover(cycle)} onMouseLeave={() => setHover(null)} onContextMenu={(event) => openContextMenu(event, cycle)}>
            <div className="waste-bar" style={{ height: `${Math.max(2, Math.min(100, cycle.remaining))}%` }} />
          </div>;
        })}
      </div>
      <div className={`waste-x-labels ${curWindow === 'monthly' ? 'mo' : 'wk'}`}>
        {shown.map((cycle, index) => <span key={cycle.now ? 'now' : `${cycle.end}-${index}`} className="waste-x-cell">{index % labelStep === 0 ? (compactLabels ? `${formatWasteDay(displayFrom(cycle))}→${formatWasteDay(cycle.end)}` : formatWasteDay(cycle.end)) : ''}</span>)}
      </div>
    </div>
    <div className="chart-legend waste-legend">{empty
      ? <span><i className="swatch-now" />进行中</span>
      : <>
        <span><i style={{ background: keyColor(curWindow) }} />浪费率</span>
        <span><i style={{ background: `repeating-linear-gradient(-45deg, ${softColor} 0 3px, transparent 3px 6px)`, border: '1px solid var(--line-strong)' }} />可能失真</span>
        <span><i className="swatch-early" />提前重置</span>
        {windowCycles.some((cycle) => cycle.refill) && <span><i className="swatch-refill" style={{ background: keyColor(curWindow) }} />中途回满</span>}
        <span><i className="swatch-now" />进行中</span>
        <span className="legend-right">{windowCycles.length - good.length} 个周期不计入平均</span>
      </>}</div>
    {/* 周期菜单挂在 body:浪费柱状图容器有横向滚动,层内定位会被裁剪 */}
    {contextItems.length > 0 && createPortal(<div className="waste-context-backdrop" onPointerDown={() => setContextMenu(null)} onContextMenu={(event) => { event.preventDefault(); setContextMenu(null); }}>
      <div className="waste-context-menu" role="menu" aria-label="周期操作" style={{ left: Math.max(8, Math.min(contextMenu.x, window.innerWidth - 176)), top: Math.max(8, Math.min(contextMenu.y, window.innerHeight - 40 - contextItems.length * 30)) }} onPointerDown={(event) => event.stopPropagation()}>
        {contextItems.map((item) => <button type="button" role="menuitem" key={item.key} onClick={() => { setContextMenu(null); item.run(); }}>{item.label}</button>)}
      </div>
    </div>, document.body)}
  </div>;
}

// 厂商控制台的逐日用量。默认按金额着色；只有服务端同时返回 Token 数据时才
// 开放切换。每一格都来自 usage:get 的 days，和本地轮询历史完全隔离。
function ProviderUsageView({ account, provider, onState, readOnly = false, periodFilter = null }) {
  const bridge = window.quotaDesk;
  const reportedStatus = providerUsageStatus(account);
  const supported = providerUsageSupported(account, provider, { readOnly });
  const [status, setStatus] = useState(reportedStatus);
  const [data, setData] = useState(null);
  const [empty, setEmpty] = useState(false);
  const [selectedDate, setSelectedDate] = useState('');
  const [loading, setLoading] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const heatmapRef = useRef(null);
  const forceNextRequest = useRef(false);

  useEffect(() => {
    setStatus(reportedStatus);
    setData(null);
    setEmpty(false);
    setSelectedDate('');
  }, [account.id, reportedStatus]);

  useEffect(() => {
    if (!supported || status !== 'connected') return undefined;
    let active = true;
    const force = forceNextRequest.current;
    forceNextRequest.current = false;
    setLoading(true);
    setError('');
    bridge.getProviderUsage(account.id, { days: PROVIDER_USAGE_RANGE_DAYS, force }).then((result) => {
      if (!active) return;
      // provider 字段是服务端适配器的来源声明；未来契约若提供显式
      // supported / connected，也一并尊重，绝不在后端拒绝时误展示。
      const responseSupported = result?.supported ?? result?.capability?.supported;
      const responseConnected = result?.connected ?? result?.connection?.connected;
      const fromExpectedProvider = result?.provider === provider?.id;
      const hasCost = providerUsageHasMetric(result, 'cost');
      const hasTokens = providerUsageHasMetric(result, 'tokens');
      if (!fromExpectedProvider || responseSupported === false || responseConnected === false || (!hasCost && !hasTokens)) {
        setData(null);
        setEmpty(true);
        return;
      }
      setData(result);
      setEmpty(false);
      const resultDays = [...(result.days || [])]
        .filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(String(day?.date || '')))
        .sort((left, right) => left.date.localeCompare(right.date));
      const today = providerUsageToday(result.coverage?.timezoneOffsetSec);
      setSelectedDate((old) => resultDays.some((day) => day.date === old)
        ? old
        : (resultDays.find((day) => day.date === today)?.date || resultDays[resultDays.length - 1]?.date || ''));
    }).catch((usageError) => {
      if (!active) return;
      const message = usageError?.message || '读取厂商用量失败';
      setError(message);
      if (/AUTH_|登录已失效|尚未连接|重新连接/.test(message)) setStatus('reauth_required');
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [account.id, bridge, provider?.id, reloadKey, status, supported]);

  // 服务端返回的逐日数据：只保留合法日期并按时间排序，后面所有展示都基于这一份
  const sortedDays = useMemo(() => [...(data?.days || [])]
    .filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(String(day?.date || '')))
    .sort((left, right) => left.date.localeCompare(right.date)), [data]);
  // 周期过滤(浪费 → 查看期间官方用量):逐日数据按周期覆盖的本地日期(含两端)裁剪,
  // 摘要卡改为从这些天本地汇总,不再展示服务端的全区间口径
  const period = periodFilter && Number.isFinite(periodFilter.fromMs) && Number.isFinite(periodFilter.toMs) && periodFilter.fromMs < periodFilter.toMs
    ? periodFilter : null;
  const periodDays = useMemo(() => {
    if (!period) return null;
    const start = localDateStringOf(period.fromMs);
    const end = localDateStringOf(Math.min(period.toMs, Date.now()));
    if (!start || !end || start > end) return [];
    return sortedDays.filter((day) => day.date >= start && day.date <= end);
  }, [sortedDays, period]);
  const viewDays = periodDays || sortedDays;
  // 选中日期收敛到周期内:周期外的选中日在过滤视图里没有格子可对应
  useEffect(() => {
    if (!periodDays || !periodDays.length) return;
    if (periodDays.some((day) => day.date === selectedDate)) return;
    setSelectedDate(periodDays[periodDays.length - 1].date);
  }, [periodDays]); // eslint-disable-line react-hooks/exhaustive-deps
  // 热力图列数（周数）：首行按第一天的星期补空位，与渲染时的铺格规则一致
  const weekCount = useMemo(() => {
    if (!viewDays.length) return 1;
    const first = String(viewDays[0].date).split('-').map(Number);
    const leading = (new Date(Date.UTC(first[0], first[1] - 1, first[2])).getUTCDay() + 6) % 7;
    return Math.ceil((leading + viewDays.length) / 7);
  }, [viewDays]);
  // 近 1 年热力图整幅铺满：列宽由容器宽度决定（无缝排列），行高吃满剩余纵向空间
  // （方格优先，富余时最多加高到列宽的 1.4 倍），整块热力图约占视图 40%，与参考图同比例
  const heatmapWrapRef = useRef(null);
  const [cellPx, setCellPx] = useState(8);
  const [cellH, setCellH] = useState(8);
  const [cellGap, setCellGap] = useState(2);
  // 平移/缩放/右端钉随/渐隐交互与格子测量口径抽在 heatmap-pan.js，与本机用量热力图共用
  const { handlers: heatmapPanHandlers, element: heatmapElement, attachRef: attachHeatmap, zoomRef, measureRef, markMeasured, syncEdges } = useHeatmapPan({ wrapRef: heatmapWrapRef, cellPx, cellH, cellGap, weekCount });
  useEffect(() => {
    const el = heatmapWrapRef.current;
    if (!el) return undefined;
    const measure = () => {
      const { base, w, h, gap, minCell, maxCell } = computeHeatmapCells(el, weekCount, zoomRef.current);
      markMeasured(base, w, minCell, maxCell);
      setCellPx(w);
      setCellH(h);
      setCellGap(gap);
      syncEdges();
    };
    measureRef.current = measure;
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [heatmapElement, weekCount, zoomRef, measureRef, markMeasured, syncEdges]);

  const refreshUsage = () => {
    forceNextRequest.current = true;
    setReloadKey((value) => value + 1);
  };

  const connect = async () => {
    if (!bridge?.connectProviderUsage || connecting) return;
    setConnecting(true);
    setError('');
    try {
      const result = await bridge.connectProviderUsage(account.id);
      if (result?.cancelled) { setError('未完成官方账号登录，服务端用量仍未连接'); return; }
      if (result?.state) onState?.(result.state);
      setStatus(result?.connection?.status || 'connected');
      refreshUsage();
    } catch (connectError) { setError(connectError?.message || '连接官方账号失败'); }
    finally { setConnecting(false); }
  };

  if (!supported) return null;
  const copy = providerUsageCopy(provider) || PROVIDER_USAGE_COPY.deepseek;
  if (status === 'disconnected') return <div className="provider-usage-state connect-guide">
    <span className="provider-usage-state-icon"><Globe size={18} /></span>
    <div><b>{readOnly ? '官方用量尚未连接' : `连接 ${copy.display} 官方用量`}</b><small>{readOnly ? '请在电脑端设置中连接官方账号后查看。' : copy.connectHint}</small>{error && <em>{error}</em>}</div>
    {!readOnly && <button type="button" className="primary-button" disabled={connecting} onClick={connect}><Globe size={13} />{connecting ? (copy.connecting || '连接中…') : (copy.connectAction || '连接官方用量')}</button>}
  </div>;
  if (status === 'reauth_required') return <div className="provider-usage-state auth-required">
    <span className="provider-usage-state-icon"><AlertCircle size={18} /></span>
    <div><b>官方用量连接已失效</b><small>{readOnly ? '请在电脑端设置中重新连接官方账号。' : account.usageConnection?.lastError || copy.reauthHint}</small>{error && <em>{error}</em>}</div>
    {!readOnly && <button type="button" className="primary-button" disabled={connecting} onClick={connect}><Globe size={13} />{connecting ? copy.connecting : '重新连接'}</button>}
  </div>;
  if (loading && !data) return <div className="provider-usage-state"><RefreshCw size={17} className="spinning" /><div><b>正在读取 {copy.display} 服务端用量</b><small>{copy.loading}</small></div></div>;
  if ((error || empty) && !data) return <div className="provider-usage-state">
    <span className="provider-usage-state-icon"><History size={18} /></span>
    <div><b>{error ? '服务端用量暂时不可用' : '这个区间没有厂商历史数据'}</b><small>{error || copy.emptyHint}</small></div>
    <button type="button" className="outline-button" disabled={loading} onClick={refreshUsage}><RefreshCw size={13} /> 重试</button>
  </div>;
  if (!data) return null;
  if (period && !viewDays.length) return <div className="provider-usage-state">
    <span className="provider-usage-state-icon"><History size={18} /></span>
    <div><b>该期间没有官方用量记录</b><small>{period.label} 这段时间没有厂商逐日数据。</small></div>
  </div>;

  const hasCost = providerUsageHasMetric(data, 'cost');
  const hasTokens = providerUsageHasMetric(data, 'tokens');
  // 参考图没有指标切换：热力图优先按 Token 着色（DeepSeek 等同时有金额数据的
  // 厂商也与其他厂商页统一口径），账号没有 Token 数据时才退回金额
  const metric = hasTokens ? 'tokens' : 'cost';
  // 周期口径:花费 / Token / 峰值 / 连续天数都从周期内的逐日数据本地汇总
  const periodDaySum = (field) => periodDays.reduce((sum, day) => sum + (providerUsageHasNumber(day?.[field]) ? Number(day[field]) : 0), 0);
  // 花费卡片：DeepSeek 摘要的 totalCost 是账号累计花费；拿不到时退回区间累计
  const accountTotalCost = providerUsageHasNumber(data.summary?.totalCost) ? data.summary.totalCost : null;
  const rangeCostExact = providerUsageHasNumber(data.summary?.rangeCost) ? data.summary.rangeCost : null;
  const rangeCostKnown = providerUsageHasNumber(data.summary?.knownRangeCost) ? data.summary.knownRangeCost : null;
  const costTotal = period ? periodDaySum('cost')
    : accountTotalCost != null
      ? accountTotalCost
      : (data.coverage?.cost?.complete && rangeCostExact != null ? rangeCostExact : rangeCostKnown);
  const costLabel = period ? '期间花费' : accountTotalCost != null ? '累计花费' : '区间花费';
  // Token 口径：部分厂商摘要直接提供账号累计（totalTokens）；否则退回区间口径，
  // 覆盖不完整时如实标注
  const accountTotalTokens = providerUsageHasNumber(data.summary?.totalTokens) ? data.summary.totalTokens : null;
  const tokensExact = providerUsageHasNumber(data.summary?.rangeTokens) ? data.summary.rangeTokens : null;
  const tokensKnown = providerUsageHasNumber(data.summary?.knownRangeTokens) ? data.summary.knownRangeTokens : null;
  const tokensTotal = period ? periodDaySum('tokens')
    : accountTotalTokens != null
      ? accountTotalTokens
      : (data.coverage?.tokens?.complete && tokensExact != null ? tokensExact : tokensKnown);
  const tokensLabel = period ? '期间消耗 Token' : accountTotalTokens != null || (data.coverage?.tokens?.complete && tokensExact != null) ? '累计消耗 Token' : '已覆盖区间 Token';
  const values = viewDays.map((day) => day[metric]).filter(providerUsageHasNumber).map(Number);
  const maxValue = Math.max(0, ...values);
  const firstDate = viewDays[0]?.date;
  const firstParts = String(firstDate || '').split('-').map(Number);
  const leading = firstParts.length === 3
    ? (new Date(Date.UTC(firstParts[0], firstParts[1] - 1, firstParts[2])).getUTCDay() + 6) % 7
    : 0;
  const heatmapCells = [...Array(leading).fill(null), ...viewDays];
  const monthMarkers = [];
  let previousMonth = '';
  heatmapCells.forEach((day, index) => {
    if (!day) return;
    const month = day.date.slice(0, 7);
    if (month === previousMonth) return;
    previousMonth = month;
    monthMarkers.push({ key: month, label: `${Number(month.slice(5))}月`, column: Math.floor(index / 7) + 1 });
  });
  const selectedDay = viewDays.find((day) => day.date === selectedDate) || null;
  const selectedIndex = selectedDay ? viewDays.indexOf(selectedDay) : -1;
  // 详情标签：默认（今天）叫「当日」，切到其他日子显示具体日期 + 空格（当日花费 / 2026-05-14 花费）
  const today = providerUsageToday(data.coverage?.timezoneOffsetSec);
  const dayLabel = selectedDay && selectedDay.date === today ? '当日' : `${selectedDay?.date || ''} `;
  const valueLabel = (day, selectedMetric = metric) => selectedMetric === 'cost'
    ? formatProviderUsageCost(day?.cost, day?.currency || data.currency)
    : `${formatProviderUsageCount(day?.tokens, false)} Token`;
  // 热力图深度分级：基于重度 Coding Agent 用户的真实量级（日均 2000万-6000万 Token）
  // 固定阈值让颜色深度反映绝对使用量，不同天之间能看出明显波动
  const levelOf = (day) => {
    if (!providerUsageHasNumber(day?.[metric])) return 'missing';
    const value = Number(day[metric]);
    if (value <= 0) return '0';
    if (metric === 'tokens') {
      // Token 口径（日均）：< 1000万 轻度 | 1000-3000万 中度 | 3000-8000万 重度 | > 8000万 极重度
      if (value < 10_000_000) return '1';
      if (value < 30_000_000) return '2';
      if (value < 80_000_000) return '3';
      return '4';
    }
    // 金额口径（¥/天）：< ¥30 轻度 | ¥30-100 中度 | ¥100-250 重度 | > ¥250 极重度
    if (value < 30) return '1';
    if (value < 100) return '2';
    if (value < 250) return '3';
    return '4';
  };
  const dayAriaLabel = (day) => [
    day.date,
    providerUsageHasNumber(day.cost) ? `花费 ${valueLabel(day, 'cost')}` : '花费未覆盖',
    providerUsageHasNumber(day.tokens) ? `Token ${valueLabel(day, 'tokens')}` : 'Token 未覆盖',
    providerUsageHasNumber(day.requests) ? `请求 ${formatProviderUsageCount(day.requests, false)}` : null,
  ].filter(Boolean).join('，');
  // 方向键浏览热力图：上下 = 前后一天，左右 = 前后一周（列 = 周、行 = 星期一到日）
  const stepTo = (index) => {
    const next = viewDays[Math.max(0, Math.min(viewDays.length - 1, index))];
    if (!next) return;
    setSelectedDate(next.date);
    // 格子元素常驻（选中只改样式不改结构），聚焦/滚动直接执行即可；
    // 边缘锚定：格子在视野内移动不带动滚动，滑出视野才平移滚动框（只滚最少距离）
    const cell = heatmapRef.current?.querySelector(`[data-usage-date="${next.date}"]`);
    if (!cell) return;
    cell.focus({ preventScroll: true });
    cell.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  const handleHeatmapKey = (event) => {
    if (!viewDays.length) return;
    const base = selectedIndex >= 0 ? selectedIndex : viewDays.length - 1;
    if (event.key === 'Home') { event.preventDefault(); stepTo(0); return; }
    if (event.key === 'End') { event.preventDefault(); stepTo(viewDays.length - 1); return; }
    const delta = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -7, ArrowRight: 7 }[event.key];
    if (delta === undefined) return;
    event.preventDefault();
    stepTo(base + delta);
  };

  // 统计卡片按厂商实际返回的指标组装：花费/Token/套餐/连续使用按需出现，活跃日固定收尾
  const planName = typeof data.summary?.planName === 'string' && data.summary.planName.trim() ? data.summary.planName.trim() : null;
  // 连续天数：优先用厂商接口的账号级口径（如 Z.ai）；接口不提供时按逐日数据本地计算;
  // 周期过滤时一律按周期内的天本地计算
  const computedStreaks = computeUsageStreaks(viewDays);
  const streakDays = period ? computedStreaks.current : providerUsageHasNumber(data.summary?.currentStreakDays) ? Number(data.summary.currentStreakDays) : computedStreaks.current;
  const longestStreak = period ? computedStreaks.longest : providerUsageHasNumber(data.summary?.longestStreakDays) ? Number(data.summary.longestStreakDays) : computedStreaks.longest;
  const peakTokens = period
    ? (hasTokens ? (viewDays.reduce((max, day) => Math.max(max, Number(day?.tokens) || 0), 0) || null) : null)
    : providerUsageHasNumber(data.summary?.peakDailyTokens)
      ? Number(data.summary.peakDailyTokens)
      : (hasTokens ? (viewDays.reduce((max, day) => Math.max(max, Number(day?.tokens) || 0), 0) || null) : null);
  // 峰值花费同样本地兜底：金额指标可用但摘要没给峰值时，从逐日花费取最大，
  // 花费卡在的地方峰值卡不缺位
  const peakCost = period
    ? (hasCost ? (viewDays.reduce((max, day) => Math.max(max, Number(day?.cost) || 0), 0) || null) : null)
    : providerUsageHasNumber(data.summary?.peakDailyCost)
      ? Number(data.summary.peakDailyCost)
      : (hasCost ? (viewDays.reduce((max, day) => Math.max(max, Number(day?.cost) || 0), 0) || null) : null);
  const peakIsCost = metric === 'cost' && peakCost !== null;
  const peakReady = peakIsCost || peakTokens !== null;
  const peakDate = typeof data.summary?.peakDailyTokensDate === 'string' && data.summary.peakDailyTokensDate ? data.summary.peakDailyTokensDate : null;
  const hasRequests = providerUsageHasMetric(data, 'requests');
  // 统计卡保底 4 张：竖屏 2×2 恰好铺满四个位置，横屏单行也至少 4 张可读。
  // 「当前连续」在 DeepSeek/MiniMax 上默认隐藏（保持四卡），但只在隐藏后仍有
  // ≥4 张时才隐藏——指标缺失（如某天没返回花费）导致卡片不足时照常显示
  const cardsWithoutStreak = [hasCost, hasTokens, peakReady, longestStreak !== null].filter(Boolean).length;
  const showStreak = streakDays !== null && (!copy.hideCurrentStreak || cardsWithoutStreak < 4);
  const summaryCards = [
    hasCost && <div key="cost" className="provider-stat cost" title={formatProviderUsageCost(costTotal, data.currency)}>
      <span className="stat-icon"><Zap size={13} /></span>
      <div className="stat-copy">
        <span>{costLabel}</span>
        <strong>{formatProviderUsageCost(costTotal, data.currency)}</strong>
      </div>
    </div>,
    hasTokens && <div key="tokens" className="provider-stat tokens" title={providerUsageHasNumber(tokensTotal) ? `${formatProviderUsageCount(tokensTotal, false)} Token` : ''}>
      <span className="stat-icon"><Bot size={13} /></span>
      <div className="stat-copy">
        <span>{tokensLabel}</span>
        <strong>{providerUsageHasNumber(tokensTotal) ? formatProviderUsageSummaryTokens(tokensTotal) : '—'}</strong>
      </div>
    </div>,
    peakReady && <div key="peak" className="provider-stat peak" title={period ? '期间内单日最高消耗' : (peakDate && !peakIsCost ? `峰值日期 ${peakDate}` : '区间内单日最高消耗')}>
      <span className="stat-icon"><TrendingUp size={13} /></span>
      <div className="stat-copy">
        <span>{peakIsCost ? '峰值花费' : '峰值 Token'}</span>
        <strong>{peakIsCost ? formatProviderUsageCost(peakCost, data.currency) : formatProviderUsageSummaryTokens(peakTokens)}</strong>
      </div>
    </div>,
    showStreak && <div key="streak" className="provider-stat streak" title="当前连续使用天数">
      <span className="stat-icon"><Flame size={13} /></span>
      <div className="stat-copy">
        <span>当前连续</span>
        <strong>{`${formatProviderUsageCount(streakDays, false)} 天`}</strong>
      </div>
    </div>,
    longestStreak !== null && <div key="longest" className="provider-stat longest" title="历史最长连续使用天数">
      <span className="stat-icon"><Trophy size={13} /></span>
      <div className="stat-copy">
        <span>最长连续</span>
        <strong>{`${formatProviderUsageCount(longestStreak, false)} 天`}</strong>
      </div>
    </div>,
  ].filter(Boolean);

  return <div className="provider-usage-view">
    <div className="provider-usage-summary">{summaryCards}</div>
    <div className="provider-heatmap-head">
      <span className="provider-heatmap-title">{period ? '周期内使用热力图' : '近 1 年使用热力图'}</span>
      <div className="provider-heatmap-legend" aria-hidden="true">
        <span>较少</span>{[0, 1, 2, 3, 4].map((level) => <i key={level} className={`provider-heatmap-cell level-${level}`} />)}<span>较多</span>
      </div>
    </div>
    <div className="provider-heatmap-frame">
      <div
        className="provider-heatmap-scroll"
        role="grid" tabIndex={0} aria-label={`${period ? '周期内' : '近 1 年'}每日用量热力图，方向键选择日期`}
        ref={attachHeatmap}
        onKeyDown={handleHeatmapKey}
        {...heatmapPanHandlers}
      >
        <div className="provider-heatmap-board" ref={heatmapRef} style={{ '--hm-cell': `${cellPx}px`, '--hm-cell-h': `${cellH}px`, '--hm-gap': `${cellGap}px` }}>
          <span className="provider-heatmap-corner" aria-hidden="true" />
          <div className="provider-heatmap-months" aria-hidden="true" style={{ width: `${weekCount * cellPx + (weekCount - 1) * cellGap}px` }}>{monthMarkers.filter((_item, index) => index % (cellPx >= 14 ? 1 : cellPx >= 9 ? 2 : cellPx >= 6 ? 3 : 6) === 0).map((item) => <span key={item.key} style={{ left: `${(item.column - 1) * (cellPx + cellGap)}px` }}>{item.label}</span>)}</div>
          <div className="provider-heatmap-weekdays" aria-hidden="true"><span>一</span><span /><span>三</span><span /><span>五</span><span /><span>日</span></div>
          <div className="provider-heatmap-grid" role="rowgroup" aria-label={`${copy.display} 每日${metric === 'cost' ? '花费' : 'Token'}热力图`}>
            {heatmapCells.map((day, index) => day
              ? <button type="button" role="gridcell" key={day.date} data-usage-date={day.date} tabIndex={selectedDate === day.date ? 0 : -1} aria-selected={selectedDate === day.date} aria-label={dayAriaLabel(day)} className={`provider-heatmap-cell level-${levelOf(day)}${selectedDate === day.date ? ' selected' : ''}`} title={dayAriaLabel(day)} onFocus={() => setSelectedDate(day.date)} onClick={() => setSelectedDate(day.date)} />
              : <span key={`blank-${index}`} className="provider-heatmap-cell blank" aria-hidden="true" />)}
          </div>
        </div>
      </div>
      <span className="provider-heatmap-fade left" aria-hidden="true" />
      <span className="provider-heatmap-fade right" aria-hidden="true" />
    </div>
    <div className="provider-day-card">
      {selectedDay ? <>
        {hasCost && <div className="day-cell"><div><span>{dayLabel}花费</span><b>{providerUsageHasNumber(selectedDay.cost) ? valueLabel(selectedDay, 'cost') : '—'}</b></div></div>}
        {hasTokens && <div className="day-cell"><div><span>{dayLabel}Token</span><b>{providerUsageHasNumber(selectedDay.tokens) ? formatProviderUsageSummaryTokens(selectedDay.tokens) : '—'}</b></div></div>}
        {hasRequests && <div className="day-cell"><div><span>{dayLabel}请求</span><b>{providerUsageHasNumber(selectedDay.requests) ? formatProviderUsageCount(selectedDay.requests, false) : '—'}</b></div></div>}
      </> : <span className="chart-detail-hint">点击热力图方格查看当日用量</span>}
    </div>
  </div>;
}

// 历史视图页签：页头右侧一组无框文字页签，一次点击直达，绿色短下划线滑到当前项。
// 页头太窄放不下时（窄窗口、手机，或以后入口变多）整组收成一个下拉框「本机 ▾」：按钮显示当前项，点开列出全部入口。
// 放不放得下＝页签自然宽度 vs 页头可用宽度（最多占约六成，并给返回键与账号名留出位置），随页头宽度实时切换。
// 入口常驻：不可用的置灰不消失（换账号时位置不跳），悬停 title 说明原因，点按弹 toast。←/→、Home/End 在可用入口间切换
const HISTORY_TABS_MAX_SHARE = 0.62;
const HISTORY_TABS_RESERVE_PX = 260;
function HistoryViewTabs({ tabs, view, onChange, domId, panelId, onToast, animate = true }) {
  const stripRef = useRef(null);
  const navRef = useRef(null);
  const measureRef = useRef(null);
  const indicatorRef = useRef(null);
  const toggleRef = useRef(null);
  const placedKeyRef = useRef('');
  const [compact, setCompact] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const activeTab = tabs.find((tab) => tab.key === view) || tabs[0];
  const labelsKey = tabs.map((tab) => tab.label).join('|');
  useLayoutEffect(() => {
    const head = stripRef.current?.parentElement;
    if (!head) return undefined;
    let alive = true;
    const check = () => {
      const measure = measureRef.current;
      if (!alive || !measure) return;
      const style = getComputedStyle(head);
      const inner = head.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const available = Math.min(inner * HISTORY_TABS_MAX_SHARE, inner - HISTORY_TABS_RESERVE_PX);
      setCompact(measure.offsetWidth > available);
    };
    check();
    document.fonts?.ready?.then(check);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(check);
    observer?.observe(head);
    return () => { alive = false; observer?.disconnect(); };
  }, [labelsKey]);
  useEffect(() => { if (!compact) setMenuOpen(false); }, [compact]);
  // 下划线跟随当前项；首次出现、宽度或入口变化、关闭动画时直接放到位，其余情况滑过去
  useLayoutEffect(() => {
    const nav = navRef.current;
    const indicator = indicatorRef.current;
    const target = nav?.querySelector('[aria-selected="true"]');
    if (!nav || !indicator || !target) { placedKeyRef.current = ''; return; }
    const layoutKey = `${labelsKey}|${nav.clientWidth}`;
    const instant = !animate || placedKeyRef.current !== layoutKey;
    if (instant) indicator.style.transition = 'none';
    indicator.style.opacity = '1';
    indicator.style.width = `${target.offsetWidth - 16}px`;
    indicator.style.transform = `translateX(${target.offsetLeft + 8}px)`;
    if (instant) { void indicator.offsetWidth; indicator.style.transition = ''; }
    placedKeyRef.current = layoutKey;
  });
  const choose = (tab) => {
    if (tab.reason) {
      // 下拉菜单保持打开，方便直接换一个可用的视图
      onToast?.({ id: Date.now(), ok: false, message: `「${tab.label}」暂不可用：${tab.reason}` });
      return;
    }
    setMenuOpen(false);
    if (tab.key !== activeTab.key) onChange(tab.key);
  };
  const onKeyDown = (event) => {
    if (event.key === 'Escape' && menuOpen) { event.stopPropagation(); setMenuOpen(false); toggleRef.current?.focus(); return; }
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) || event.target.closest('.history-tabs-menu')) return;
    const enabled = tabs.filter((tab) => !tab.reason);
    const index = enabled.findIndex((tab) => tab.key === activeTab.key);
    const next = event.key === 'Home' ? enabled[0] : event.key === 'End' ? enabled.at(-1) : enabled[index + (event.key === 'ArrowRight' ? 1 : -1)];
    if (!next) return;
    event.preventDefault();
    choose(next);
    requestAnimationFrame(() => (navRef.current?.querySelector(`[data-tab-key="${next.key}"]`) || toggleRef.current)?.focus());
  };
  return <div ref={stripRef} className={`history-tabs-strip${compact ? ' compact' : ''}${menuOpen ? ' open' : ''}`} onKeyDown={onKeyDown}>
    <div className="history-tabs history-tabs-measure" ref={measureRef} aria-hidden="true">{tabs.map((tab) => <button type="button" tabIndex={-1} key={tab.key}>{tab.label}</button>)}</div>
    {compact ? <>
      {menuOpen && <div className="main-view-menu-dismiss" aria-hidden="true" onClick={() => setMenuOpen(false)} />}
      <button type="button" ref={toggleRef} className="history-tabs-toggle" id={`${domId}-tab-${activeTab.key}`} aria-haspopup="true" aria-expanded={menuOpen} aria-controls={`${domId}-tabs-menu`} title="切换视图" onClick={() => setMenuOpen(!menuOpen)}>{activeTab.label}<ChevronDown size={12} /></button>
      {menuOpen && <div className="main-view-menu history-tabs-menu" id={`${domId}-tabs-menu`} role="menu" aria-label="账号历史视图">
        {tabs.map((tab) => {
          const disabled = Boolean(tab.reason);
          const active = tab.key === activeTab.key;
          return <button type="button" role="menuitemradio" key={tab.key} aria-checked={active} aria-disabled={disabled || undefined}
            className={`${active ? 'active' : ''}${disabled ? ' disabled' : ''}`} title={disabled ? `暂不可用：${tab.reason}` : tab.label} onClick={() => choose(tab)}>
            {tab.label}{!disabled && <span>{active && <Check size={12} />}</span>}
          </button>;
        })}
      </div>}
    </> : <div className="history-tabs" role="tablist" aria-label="账号历史视图" ref={navRef}>
      {tabs.map((tab) => {
        const disabled = Boolean(tab.reason);
        const active = tab.key === activeTab.key;
        return <button type="button" role="tab" key={tab.key} id={`${domId}-tab-${tab.key}`} data-tab-key={tab.key} aria-controls={panelId} aria-selected={active}
          aria-disabled={disabled || undefined} tabIndex={active ? 0 : -1} className={`${active ? 'active' : ''}${disabled ? ' disabled' : ''}`}
          title={disabled ? `暂不可用：${tab.reason}` : tab.label} onClick={() => choose(tab)}>{tab.label}</button>;
      })}
      <span className="history-tabs-indicator" ref={indicatorRef} aria-hidden="true" />
    </div>}
  </div>;
}

function HistoryView({ account, provider, onBack, onProviderUsageState, settings, setSettings, readOnly = false, wasteWindowsOverride, onToast }) {
  const [points, setPoints] = useState(null);
  const [hiddenKeys, setHiddenKeys] = useState([]);
  const [view, setView] = useState('trend');
  const [rangeKey, setRangeKey] = useState('1d');
  // 该厂商参与浪费统计的周期窗口；为空时不提供「浪费」入口。
  // 自动判定时把账号实时窗口一并并入（Antigravity 的动态特例池不在静态配置里）；
  // 再按账号实际追踪的窗口过滤：用户选过窗口用 windowKeys，并上实时返回的窗口——
  // CLI 专属适配不受 windowKeys 过滤；账号还没有任何窗口数据时不过滤（避免轮询失败期间入口闪烁）
  const wasteWindows = useMemo(() => {
    const base = Array.isArray(wasteWindowsOverride) ? wasteWindowsOverride
      : resolveWasteWindows(provider?.requestConfig, (account.windows || []).map((item) => item.key));
    const tracked = new Set([
      ...(Array.isArray(account.windowKeys) ? account.windowKeys : []),
      ...(account.windows || []).map((item) => item.key),
    ]);
    return tracked.size ? base.filter((key) => tracked.has(key)) : base;
  }, [provider, account, wasteWindowsOverride]);
  // 用量统计入口常驻：未连接时页内直接引导登录，登录过期也能在原位置重新连接。
  const showProviderUsageEntry = providerUsageSupported(account, provider, { readOnly });
  const localAnalysis = useMemo(() => resolveProviderLocalAnalysis(provider), [provider]);
  // 远程查看(只读)也展示本机页签:数据本身只读,远程页会传自己的本机用量会话设置
  const showLocalUsageEntry = localAnalysis.enabled;
  // 从浪费视图右键周期进入时,趋势 / 官方用量 / 本机页签都只统计该周期,切换页签保留
  const [localPeriod, setLocalPeriod] = useState(null);
  // 趋势按时间戳过滤;区间含头不含尾,与浪费周期口径一致
  const trendPoints = useMemo(() => {
    if (!localPeriod || !points) return points;
    return points.filter((point) => {
      const at = Date.parse(point.at);
      return Number.isFinite(at) && at >= localPeriod.fromMs && at < localPeriod.toMs;
    });
  }, [points, localPeriod]);
  const showWaste = view === 'waste' && wasteWindows.length > 0;
  const showProviderUsage = view === 'provider-usage' && showProviderUsageEntry;
  const showLocalUsage = view === 'local-usage' && showLocalUsageEntry;
  useEffect(() => {
    if (view === 'provider-usage' && !showProviderUsageEntry) setView('trend');
  }, [view, showProviderUsageEntry]);
  useEffect(() => {
    if (view === 'local-usage' && !showLocalUsageEntry) setView('trend');
  }, [view, showLocalUsageEntry]);
  useEffect(() => {
    let active = true;
    if (!window.quotaDesk?.getHistory) { setPoints([]); return undefined; }
    window.quotaDesk.getHistory(account.id).then((rows) => { if (active) setPoints(rows || []); }).catch(() => { if (active) setPoints([]); });
    return () => { active = false; };
  }, [account.id, account.lastChecked]);
  const legendKeys = useMemo(() => [...new Set((points || []).flatMap((point) => Object.keys(point.windows || {})))]
    .sort((a, b) => (durationOrder[a] || 9) - (durationOrder[b] || 9)), [points]);
  // 图例上「已停更」的线：历史里出现过、但不在账号当前窗口里的键——最典型是套餐从包月
  // 换成包年后停在切换点的「1个月」线；账号暂时没有窗口数据（轮询失败）时不标注
  const staleWindowKeys = useMemo(() => {
    const active = account.windows?.length ? new Set(account.windows.map((item) => item.key)) : null;
    return active ? legendKeys.filter((key) => !active.has(key)) : [];
  }, [account.windows, legendKeys]);
  // 图例读数：每条线取它最近一次出现的值
  const latestSamples = useMemo(() => {
    const found = {};
    for (const point of [...(points || [])].reverse()) {
      for (const key of legendKeys) if (!found[key] && point.windows?.[key]) found[key] = point.windows[key];
    }
    return found;
  }, [points, legendKeys]);
  // 点击图例开关对应折线，至少保留一条
  const toggleKey = (key) => setHiddenKeys((old) => {
    if (old.includes(key)) return old.filter((item) => item !== key);
    return legendKeys.length - old.length <= 1 ? old : [...old, key];
  });
  const historyDomId = `history-${String(account.id).replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  const historyPanelId = `${historyDomId}-panel`;
  // 下拉选项常驻；不可用时给出原因，下拉里置灰展示并说明
  const providerUsageDisabledReason = showProviderUsageEntry ? ''
    : !providerUsageCopy(provider)
      ? '该厂商暂不支持官方用量统计'
      : account?.usageConnection?.supported === false
        ? '该账号不支持官方用量统计'
        : '当前环境不支持官方用量统计';
  const localUsageDisabledReason = showLocalUsageEntry ? '' : '该厂商未开启本机用量统计，可在厂商设置中开启';
  const wasteDisabledReason = wasteWindows.length > 0 ? ''
    : resolveWasteWindows(provider?.requestConfig, (account.windows || []).map((item) => item.key)).length > 0
      ? '该账号未追踪周期额度窗口（周 / 月 / 7 天池），没有可统计的浪费周期'
      : '该厂商没有周期额度窗口（周 / 月 / 7 天池），无法统计浪费';
  const historyTabs = [
    { key: 'trend', label: '趋势', reason: '' },
    { key: 'provider-usage', label: '用量', reason: providerUsageDisabledReason },
    { key: 'local-usage', label: '本机', reason: localUsageDisabledReason },
    { key: 'waste', label: '浪费', reason: wasteDisabledReason },
  ];
  // 用户点选页签时按页签顺序决定滑动方向；入口失效时的自动回退（setView）不播动画
  const tabPanelRef = useRef(null);
  const changeView = (next) => {
    if (next === view) return;
    if (!motionAllowed(settings?.historyTabAnimation)) { setView(next); return; }
    const order = historyTabs.map((tab) => tab.key);
    const direction = order.indexOf(next) > order.indexOf(view) ? 1 : -1;
    runHistoryTabTransition(() => setView(next), { panel: tabPanelRef.current, direction, scale: accountAnimationScale(settings?.accountAnimationSpeed) });
  };
  // Esc 返回看板：菜单打开、弹窗内、表单控件聚焦时留给它们自己处理
  useEffect(() => {
    if (!onBack) return undefined;
    const onKey = (event) => {
      if (event.key !== 'Escape') return;
      if (event.target.closest?.('select, input, textarea, [contenteditable], .history-tabs-strip.open, .modal-backdrop')) return;
      onBack();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onBack]);
  return <div className="view-stack history-view">
    <section className="surface-section">
      <div className="history-head">
        {onBack && <button type="button" className="back-button" onClick={onBack} title="返回看板" aria-label="返回看板"><ChevronLeft size={15} /></button>}
        <AccountIdentity account={account} provider={provider} />
        {account.disabled && <span className="history-disabled-tag"><CircleStop size={12} /> 已停用 · {formatDisabledDate(account.disabledAt)}</span>}
        {localPeriod && <span className="history-period-chip" title={`趋势 / 用量 / 本机页签只统计该周期：${localPeriod.label}`}>
          <CalendarDays size={11} />
          <b>{localPeriod.label}</b>
          <button type="button" onClick={() => setLocalPeriod(null)} title="关闭周期过滤，查看全部数据" aria-label="关闭周期过滤"><X size={10} /></button>
        </span>}
        <HistoryViewTabs tabs={historyTabs} view={view} onChange={changeView} domId={historyDomId} panelId={historyPanelId} onToast={onToast} animate={motionAllowed(settings?.historyTabAnimation)} />
      </div>
      <div ref={tabPanelRef} className={`history-tabpanel${showLocalUsage ? ' local-usage-tabpanel' : ''}`} role="tabpanel" id={historyPanelId} aria-labelledby={`${historyDomId}-tab-${view}`}>{showProviderUsage ? <ProviderUsageView account={account} provider={provider} onState={onProviderUsageState} readOnly={readOnly} periodFilter={localPeriod} /> : showLocalUsage ? <LocalCliUsageView key={account.id} settings={settings} setSettings={setSettings} onToast={onToast} modelRules={localAnalysis.modelRules} scopeName={provider?.name || '当前厂商'} periodFilter={localPeriod} embedded /> : showWaste ? <WasteView account={account} wasteWindows={wasteWindows} onViewLocalUsage={showLocalUsageEntry ? (period) => { setLocalPeriod(period); setView('local-usage'); } : undefined} onViewProviderUsage={showProviderUsageEntry ? (period) => { setLocalPeriod(period); setView('provider-usage'); } : undefined} onViewTrend={(period) => { setLocalPeriod(period); setView('trend'); }} /> : <div className="trend-view">
        {points === null ? <div className="settings-empty chart-empty">正在读取历史记录…</div>
          : trendPoints.length === 0 ? <div className="settings-empty chart-empty">{localPeriod ? `该期间（${localPeriod.label}）没有趋势记录` : '暂无历史数据，每次成功刷新额度后都会记录一条'}</div>
            : <UsageChart points={trendPoints} hiddenKeys={hiddenKeys} rangeKey={rangeKey} onRangeKeyChange={setRangeKey} fixedRangeLabel={localPeriod?.label || null} onToast={onToast} />}
        {legendKeys.length > 0 && <div className="chart-legend">{legendKeys.map((key, index) => {
          const sample = latestSamples[key];
          const hidden = hiddenKeys.includes(key);
          return <button type="button" key={key} className={hidden ? 'off' : ''} title={hidden ? '点击显示该折线' : '点击隐藏该折线'} onClick={() => toggleKey(key)}><i style={{ background: chartColor(key, index) }} />{windowCatalog[key]?.label || key}{staleWindowKeys.includes(key) && <small>已停更</small>}{sample && <em>{formatChartValue(sample, chartValue(sample))}</em>}</button>;
        })}<span className="legend-right">{trendPoints.length} 条记录</span></div>}
      </div>}</div>
    </section>
  </div>;
}

// 已停用账号卡片：档案式展示——不渲染实时进度环与重置倒计时（那些数字冻结在停用时刻，
// 以“现状”口吻展示会误导），只保留停用时间与停用时长两条静态信息；启用入口在设置的账号行
function DisabledAccountCard({ account, provider, onOpenHistory }) {
  return <div className="overview-card disabled clickable" data-history-source={account.id} role="button" tabIndex={0} title="点击查看停用前的历史数据" onClick={(event) => onOpenHistory?.(account, event.currentTarget)} onKeyDown={(event) => { if (event.key === 'Enter') onOpenHistory?.(account, event.currentTarget); }}>
    <div className="overview-head"><AccountIdentity account={account} provider={provider} /></div>
    <div className="overview-body disabled-card-body">
      <div className="disabled-copy">
        <b>停用于 {formatDisabledDate(account.disabledAt)}</b>
        <small>已停用 {formatDisabledDuration(account.disabledAt)}</small>
      </div>
    </div>
  </div>;
}

const CARD_DRAG_MOVE_PX = 6;
const isCardChrome = (target) => Boolean(target?.closest?.('button, a, [role="link"], input, select, textarea'));
// 账号名、额度数字、标签等可复制文字：落在这些上面时拖动走系统选中复制，不启动排序
const isSelectableText = (target) => {
  if (!target?.closest) return false;
  if (target.closest('.provider-logo, .quota-ring, .concentric-rings, .meter-track, .meter-fill, .ring-dot, .card-status-icon')) return false;
  const text = target.closest('strong, b, em, small, span, p');
  return Boolean(text && text.textContent?.trim());
};
const selectionIn = (root) => {
  const sel = window.getSelection?.();
  if (!sel || sel.isCollapsed || !String(sel).trim()) return false;
  return Boolean(root && (root.contains(sel.anchorNode) || root.contains(sel.focusNode)));
};

function OverviewCard({ account, provider, feedback, onOpenHistory, onRelogin, onReorder, sortable, dragId, overId, onDragId, onOverId, skipClickRef }) {
  const canDrag = sortable && onReorder;
  const cardRef = useRef(null);
  const pressRef = useRef(null);
  const liftingRef = useRef(false);
  const relogin = account.status === 'warning' ? reloginChannel(provider, account) : null;
  const lifting = dragId === account.id;
  const clearPress = () => { pressRef.current = null; };
  const beginDrag = (pointerId) => {
    if (liftingRef.current) return;
    liftingRef.current = true;
    window.getSelection?.()?.removeAllRanges?.();
    skipClickRef.current = true;
    onDragId?.(account.id);
    cardRef.current?.setPointerCapture?.(pointerId);
  };
  const cardIdAt = (clientX, clientY) => {
    const stack = document.elementsFromPoint?.(clientX, clientY) || [];
    for (const el of stack) {
      const card = el.closest?.('.overview-card');
      const id = card?.dataset.accountId;
      if (id && id !== account.id) return id;
    }
    return null;
  };
  const finishDrag = (clientX, clientY) => {
    const targetId = cardIdAt(clientX, clientY) || overId;
    if (targetId && targetId !== account.id) onReorder?.(account.id, targetId);
    onDragId?.(null);
    onOverId?.(null);
    skipClickRef.current = true;
    setTimeout(() => { skipClickRef.current = false; }, 0);
  };
  const open = () => {
    if (skipClickRef?.current) { skipClickRef.current = false; return; }
    if (selectionIn(cardRef.current)) return;
    onOpenHistory?.(account, cardRef.current);
  };
  const desc = [...(account.windows || [])].sort((a, b) => (durationOrder[b.key] || 9) - (durationOrder[a.key] || 9)).slice(0, 4);
  return <div
    ref={cardRef}
    data-account-id={account.id}
    data-history-source={account.id}
    className={`overview-card ${account.status} clickable${lifting ? ' dragging' : ''}${overId === account.id && dragId && dragId !== account.id ? ' drag-over' : ''}`}
    role="button" tabIndex={0}
    title={canDrag ? '点击查看额度趋势 · 按住空白处拖动排序' : '点击查看额度趋势'}
    onClick={open} onKeyDown={(event) => { if (event.key === 'Enter') open(); }}
    onDragStart={(event) => { if (dragId) event.preventDefault(); }}
    onPointerDown={(event) => {
      if (!canDrag || event.button !== 0 || isCardChrome(event.target) || isSelectableText(event.target)) return;
      pressRef.current = { x: event.clientX, y: event.clientY, pointerId: event.pointerId };
    }}
    onPointerMove={(event) => {
      const press = pressRef.current;
      if (press && !liftingRef.current && Math.hypot(event.clientX - press.x, event.clientY - press.y) > CARD_DRAG_MOVE_PX) beginDrag(press.pointerId);
      if (liftingRef.current) onOverId?.(cardIdAt(event.clientX, event.clientY));
    }}
    onPointerUp={(event) => {
      const wasLifted = liftingRef.current;
      liftingRef.current = false;
      clearPress();
      if (wasLifted) finishDrag(event.clientX, event.clientY);
    }}
    onPointerCancel={() => {
      const wasLifted = liftingRef.current;
      liftingRef.current = false;
      clearPress();
      if (wasLifted) { onDragId?.(null); onOverId?.(null); }
    }}
  >
    <div className="overview-head">
      <AccountIdentity account={account} provider={provider} />
      <div className="card-actions">
        {relogin
          ? <button type="button" className={`card-status-icon ${account.status} relogin`} title={relogin.title} aria-label={`${relogin.action}登录 ${account.name}`} onClick={(event) => { event.stopPropagation(); onRelogin?.(account); }}><AlertCircle size={14} /></button>
          : <span className={`card-status-icon ${account.status}`} title={account.status === 'warning' ? (account.lastError || '连接检查失败') : (feedback?.message || `连接正常 · ${account.windows.length} 个额度窗口`)}>{account.status === 'warning' ? <AlertCircle size={14} /> : <ShieldCheck size={14} />}</span>}
      </div>
    </div>
    <div className="overview-body">
      <ConcentricRings account={agyPoolGroupRows(account.windows).length ? { ...account, windows: agyPoolRingWindows(account.windows) } : account} />
      {(() => {
        // Antigravity 的池分组行：与普通卡片同构（环左、读数右），一池两行（池名 + 5h/7d
        // 读数片），字号缩小保证 138px 读数列放得下、卡片高度与普通卡一致
        const agyRows = agyPoolGroupRows(account.windows);
        if (agyRows.length) return <div className="overview-meters">{agyRows.map((row, index) => (
          <div className="overview-meter overview-pool" key={row.pool}>
            <span><i className={`ring-dot ring-dot-${index}`} />{row.label}</span>
            <div className="pool-window-chips">{row.windows.map((meter) => (
              <small className="pool-chip" key={meter.key} title={`${row.label} · ${agyCycleShort(meter)} · 剩余 ${formatAmount(meter)} · ${formatResetAbsolute(meter.resetAt)}`}>
                <em>{agyCycleShort(meter)}</em><b>{formatAmount(meter)}</b><span>{formatResetCompact(meter.resetAt)}</span>
              </small>
            ))}</div>
          </div>
        ))}</div>;
        return <div className="overview-meters">{[...desc].reverse().map((meter) => {
          const detail = formatQuotaDetail(meter);
          return <div className="overview-meter" key={meter.key}><span><i className={`ring-dot ring-dot-${desc.indexOf(meter)}`} />{windowLabel(meter)}</span><b>{formatAmount(meter)}</b><small className="overview-reset" title={formatResetAbsolute(meter.resetAt)}>{formatReset(meter.resetAt)}</small>{detail && <small className="overview-quota-detail">{detail}</small>}{meter.models?.length ? <small className="overview-models" title={`池内模型：${meter.models.join('、')}`}>{meter.models.join('、')}</small> : null}</div>;
        })}</div>;
      })()}
    </div>
  </div>;
}

function StatusView({ accounts, providers, runtime, onTestAccount, testingAccountId, testResults = {}, reminderRules = [], mode = 'rings', onModeChange, onOpenSettings, lastSync, onRefresh, refreshing, onOpenHistory, onRelogin, onReorderAccounts, readOnly = false }) {
  // 停用账号从所有视图的常规列表里分离出来：rows/periods 直接不显示（resetAt 已过期会污染时间排序），
  // rings 视图单独收进置底的折叠分组；组内按停用时间倒序（最近停的排最前）
  const disabledAccounts = accounts.filter((a) => a.disabled)
    .sort((a, b) => new Date(b.disabledAt || 0).getTime() - new Date(a.disabledAt || 0).getTime());
  const activeAccounts = accounts.filter((a) => !a.disabled);
  const [disabledOpen, setDisabledOpen] = useState(false);
  const [dragId, setDragId] = useState(null);
  const [overId, setOverId] = useState(null);
  const skipClickRef = useRef(false);
  const allDisabledHint = disabledAccounts.length > 0 && activeAccounts.length === 0
    ? <div className="settings-empty all-disabled-empty">{readOnly ? '所有账号均已停用。可切换到「账号总览」查看停用前记录。' : '所有账号均已停用。切换到「账号总览」视图，或在设置的账号列表中可重新启用。'}</div>
    : null;
  if (mode === 'rows') return <div className="view-stack">{activeAccounts.length ? <WindowsView accounts={activeAccounts} providers={providers} reminderRules={reminderRules} embedded onOpenHistory={onOpenHistory} onRelogin={onRelogin} /> : allDisabledHint}</div>;
  if (mode === 'periods') return <div className="view-stack">{activeAccounts.length ? <PriorityView accounts={activeAccounts} providers={providers} reminderRules={reminderRules} onOpenHistory={onOpenHistory} /> : allDisabledHint}</div>;
  // 总览按账号列表顺序展示（不再按状态分组），以便拖拽排序；异常账号仍用警告样式标出
  return <div className="view-stack">
    <section className="overview-grid">{activeAccounts.map((account) => {
      const provider = providers.find((item) => item.id === account.providerId);
      return <OverviewCard key={account.id} account={account} provider={provider} feedback={testResults[account.id]} onOpenHistory={onOpenHistory} onRelogin={onRelogin} onReorder={onReorderAccounts} sortable={activeAccounts.length > 1} dragId={dragId} overId={overId} onDragId={setDragId} onOverId={setOverId} skipClickRef={skipClickRef} />;
    })}</section>
    {disabledAccounts.length > 0 && <>
      <button type="button" className="disabled-fold" onClick={() => setDisabledOpen((prev) => !prev)}>
        {disabledAccounts.length} 个账号已停用，点击{disabledOpen ? '收起' : '展开查看'}
        {disabledOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
      </button>
      {disabledOpen && <div className="overview-grid disabled-grid">{disabledAccounts.map((account) => {
        const provider = providers.find((item) => item.id === account.providerId);
        return <DisabledAccountCard key={account.id} account={account} provider={provider} onOpenHistory={onOpenHistory} />;
      })}</div>}
    </>}
  </div>;
}

// 底栏始终保留单队列，上方可展开三个周期队列；按钮独立置于面板上沿正中。
const REFRESH_DRAG_MOVE_PX = 4;
// 条目的剩余百分比配色：剩得越多、刷新时浪费越多，颜色越重（<20% 绿 / <40% 青 / <70% 橙 / ≥70% 红）；
// 窗口已用尽，或同账号更长周期的窗口已耗尽（短周期刷新了也跑不动）时置灰
const refreshChipTone = (account, meter) => {
  if (meter.available === false) return 'spent';
  const remaining = Number(meter.remaining);
  if (meter.unit !== '%' || !Number.isFinite(remaining)) return '';
  const capped = (account.windows || []).some((item) => item.key !== meter.key && item.key !== 'balance'
    && item.unit === '%' && item.available !== false && Number(item.remaining) <= 0
    && (durationOrder[item.key] || 0) > (durationOrder[meter.key] || 0));
  if (capped || remaining <= 0) return 'spent';
  if (remaining < 20) return 'ok';
  if (remaining < 40) return 'fine';
  if (remaining < 70) return 'warn';
  return 'waste';
};
function UpcomingRefreshTrack({ items, providers, onOpenHistory, labelId, showCycle = false }) {
  const trackRef = useRef(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef(null);
  const suppressClickRef = useRef(false);
  useEffect(() => {
    const track = trackRef.current;
    if (!track) return undefined;
    const update = () => setEdges({ left: track.scrollLeft > 1, right: track.scrollLeft + track.clientWidth < track.scrollWidth - 1 });
    // 悬停时的竖向滚轮转为条目区横向滑动；触控板横移(deltaX)交给原生横向滚动；
    // 滑到头后不再拦截，整页继续正常滚动。React 合成事件的 wheel 是 passive 的，
    // preventDefault 必须挂在原生非 passive 监听上
    const onWheel = (event) => {
      if (Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      if (track.scrollWidth <= track.clientWidth) return;
      const delta = event.deltaMode === 1 ? event.deltaY * 33 : event.deltaMode === 2 ? event.deltaY * track.clientWidth : event.deltaY;
      const before = track.scrollLeft;
      track.scrollLeft = before + delta;
      if (track.scrollLeft !== before) event.preventDefault();
    };
    update();
    track.addEventListener('scroll', update, { passive: true });
    track.addEventListener('wheel', onWheel, { passive: false });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    if (observer) observer.observe(track);
    return () => {
      track.removeEventListener('scroll', update);
      track.removeEventListener('wheel', onWheel);
      if (observer) observer.disconnect();
    };
  }, [items]);
  // 仅鼠标启用拖拽：触屏交给原生横向滚动（touch-action 不受限，竖向手势仍滚动整页）
  const onPointerDown = (event) => {
    if (event.pointerType !== 'mouse' || event.button !== 0) return;
    const track = trackRef.current;
    if (!track || track.scrollWidth <= track.clientWidth) return;
    event.preventDefault();
    dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startScroll: track.scrollLeft, moved: false };
  };
  const onPointerMove = (event) => {
    const drag = dragRef.current;
    const track = trackRef.current;
    if (!drag || !track || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    if (!drag.moved) {
      if (Math.abs(dx) < REFRESH_DRAG_MOVE_PX) return;
      drag.moved = true;
      setDragging(true);
      track.setPointerCapture?.(event.pointerId);
      window.getSelection?.()?.removeAllRanges?.();
    }
    track.scrollLeft = drag.startScroll - dx;
  };
  const endDrag = (event) => {
    suppressClickRef.current = event.type !== 'pointercancel' && Boolean(dragRef.current?.moved);
    dragRef.current = null;
    setDragging(false);
  };
  const onClickCapture = (event) => {
    if (!suppressClickRef.current) return;
    suppressClickRef.current = false;
    event.preventDefault();
    event.stopPropagation();
  };
  return <div className={`refresh-track-wrap${edges.left ? ' more-left' : ''}${edges.right ? ' more-right' : ''}`}>
      <div
        ref={trackRef}
        className={`refresh-track${dragging ? ' dragging' : ''}`}
        role="region"
        aria-labelledby={labelId}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onClickCapture={onClickCapture}
      >
        {items.length === 0 && <span className="refresh-queue-empty">—</span>}
        {items.map(({ account, meter }) => {
          const provider = providers.find((item) => item.id === account.providerId);
          const label = windowLabel(meter);
          const tone = refreshChipTone(account, meter);
          const percent = meter.unit === '%' && Number.isFinite(Number(meter.remaining)) ? `${Math.round(meter.remaining)}%` : '';
          // 周期队列默认隐藏窗口名（队列头已标周期）；Antigravity 的池窗口例外：
          // 同一账号的多条池记录并排，芯片上给出完整池名以区分（Gemini 池 / Claude/GPT 池 / Gemini 4 Argon）
          const chipTag = showCycle ? label : (meter.key.startsWith('agy_') ? agyPoolName(meter) : '');
          return <button type="button" className="refresh-chip" key={`${account.id}-${meter.key}`} title={`${account.name} · ${label}${percent ? ` · 剩余 ${percent}` : ''} · ${formatResetAbsolute(meter.resetAt)}`} aria-label={`${account.name} · ${label}${percent ? ` · 剩余 ${percent}` : ''} · ${formatReset(meter.resetAt)}`} onClick={(event) => onOpenHistory?.(account, event.currentTarget)}>
            <Logo provider={provider} size="xs" interactive={false} /><span>{account.name}</span>{chipTag && <em>{chipTag}</em>}{percent && <b className={tone}>{percent}</b>}<small>{formatResetCompact(meter.resetAt)}</small>
          </button>;
        })}
      </div>
  </div>;
}

function UpcomingRefreshBar({ accounts, providers, onOpenHistory }) {
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const upcoming = useMemo(() => getUpcomingRefreshItems(accounts), [accounts]);
  const queues = useMemo(() => buildRefreshQueues(accounts), [accounts]);
  return <section className="upcoming-refresh" aria-label="即将刷新">
    {queues.length > 0 && <button type="button" className="refresh-queues-toggle" aria-label={expanded ? '收起刷新队列' : '展开刷新队列'} aria-expanded={expanded} aria-controls={panelId} onClick={() => setExpanded((value) => !value)}>
      <ChevronDown size={14} aria-hidden="true" />
    </button>}
    <div className="refresh-queues-surface">
      <div id={panelId} className={`refresh-queues-panel${expanded ? ' expanded' : ''}`} inert={!expanded} aria-hidden={!expanded}>
        <div className="refresh-queues-content">
          {queues.map(({ key, items }) => <div className="refresh-queue" role="group" aria-labelledby={`${panelId}-${key}`} data-cycle={key} key={key}>
            <span className="refresh-queue-label" id={`${panelId}-${key}`}>{windowCatalog[key].label.replace(/\s+/g, '')}</span>
            <UpcomingRefreshTrack items={items} providers={providers} onOpenHistory={onOpenHistory} labelId={`${panelId}-${key}`} />
          </div>)}
        </div>
      </div>
      <footer className="refresh-bar">
        <span className="refresh-bar-title" id={`${panelId}-title`}><Clock3 size={12} />即将刷新</span>
        <UpcomingRefreshTrack items={upcoming} providers={providers} onOpenHistory={onOpenHistory} labelId={`${panelId}-title`} showCycle />
      </footer>
    </div>
  </section>;
}

function Toggle({ checked, onChange, label, description }) {
  return <label className="setting-toggle"><span><b>{label}</b>{description && <small>{description}</small>}</span><input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} /><i /></label>;
}

function RemoteViewSettings() {
  const bridge = window.quotaDesk;
  const [copyToast, setCopyToast] = useTransientToast();
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [selectedLanUrl, setSelectedLanUrl] = useState('');
  const [portDraft, setPortDraft] = useState('');
  // 手机 App 4 位配对码：输码确认 + 等待确认的手机列表；有等待时轮询加密到 1.5s
  const [pairCode, setPairCode] = useState('');
  const [pairFeedback, setPairFeedback] = useState(null);
  const pendingCountRef = useRef(0);
  useEffect(() => {
    if (!bridge?.getRemoteViewStatus) return undefined;
    let active = true;
    let timer = 0;
    const refreshStatus = () => bridge.getRemoteViewStatus().then((nextStatus) => {
      if (!active) return;
      setStatus(nextStatus);
      setError('');
      pendingCountRef.current = Array.isArray(nextStatus?.pendingPairings) ? nextStatus.pendingPairings.length : 0;
    }).catch((reason) => {
      if (active) setError(reason.message || '读取远程查看状态失败');
    }).finally(() => {
      if (active) timer = setTimeout(refreshStatus, qrOpen || pendingCountRef.current > 0 ? 1_500 : 5_000);
    });
    refreshStatus();
    const onVisible = () => { if (document.visibilityState === 'visible') { clearTimeout(timer); refreshStatus(); } };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [bridge, qrOpen]);
  useEffect(() => { if (status?.port) setPortDraft(String(status.port)); }, [status?.port]);
  const lanUrls = Array.isArray(status?.lanUrls) ? status.lanUrls : [];
  const activeLanUrl = lanUrls.includes(selectedLanUrl) ? selectedLanUrl : lanUrls[0] || '';
  const portNumber = Number(portDraft);
  const canSavePort = Number.isInteger(portNumber) && portNumber >= 1024 && portNumber <= 65535 && portNumber !== status?.port;
  const pairedDevices = status?.devices || [];
  const hasPairedDevices = pairedDevices.length > 0;
  const pendingPairings = Array.isArray(status?.pendingPairings) ? status.pendingPairings : [];
  const confirmPairCode = async () => {
    const code = pairCode.trim();
    if (!/^\d{4}$/.test(code) || busy || !bridge?.confirmRemotePairingCode) { if (!/^\d{4}$/.test(code)) setPairFeedback({ ok: false, message: '请输入手机屏幕上显示的 4 位数字配对码' }); return; }
    setBusy('pair-code'); setPairFeedback(null);
    try {
      const result = await bridge.confirmRemotePairingCode(code);
      setPairFeedback({ ok: true, message: `已与「${result.deviceName || '手机'}」配对成功` });
      setPairCode('');
      setStatus(await bridge.getRemoteViewStatus());
    }
    catch (reason) { setPairFeedback({ ok: false, message: reason.message || '配对确认失败' }); }
    finally { setBusy(''); }
  };
  const action = async (name, operation) => {
    setBusy(name); setError('');
    try { setStatus(await operation()); }
    catch (reason) { setError(reason.message || '操作失败'); }
    finally { setBusy(''); }
  };
  const pairingLink = status?.running && activeLanUrl && status?.pairingKey ? `${activeLanUrl}#pair=${encodeURIComponent(status.pairingKey)}` : '';
  // 本机预览走 127.0.0.1:远程页检测到回环会自动换取预览令牌,链接不再携带配对密钥
  const previewLink = status?.running && status?.localUrl ? status.localUrl : '';
  const copyPairingLink = async () => {
    if (!pairingLink || busy) return;
    setBusy('copy');
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard_unavailable');
      await navigator.clipboard.writeText(pairingLink);
      setCopyToast({ id: Date.now(), ok: true, message: '配对链接已复制' });
    } catch {
      setCopyToast({ id: Date.now(), ok: false, message: '复制失败，请重试' });
    } finally { setBusy(''); }
  };
  const qrImage = useMemo(() => {
    if (!pairingLink) return '';
    try { const qr = qrcode(0, 'M'); qr.addData(pairingLink); qr.make(); return qr.createDataURL(4, 6); }
    catch { return ''; }
  }, [pairingLink]);
  useEffect(() => {
    if (!qrOpen) return undefined;
    const onKeyDown = (event) => { if (event.key === 'Escape') setQrOpen(false); };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [qrOpen]);
  const resetPairingKey = async () => {
    setBusy('rotate'); setError('');
    try { setStatus(await bridge.rotateRemotePairingKey()); setConfirmRotate(false); setQrOpen(false); }
    catch (reason) { setError(reason.message || '重置配对密钥失败'); }
    finally { setBusy(''); }
  };
  const removeDevice = async (device) => {
    if (!window.confirm(`移除后「${device.name}」将无法继续访问电脑。\n\n确定移除此设备吗？`)) return;
    await action(`remove:${device.id}`, () => bridge.removeRemoteViewDevice(device.id));
  };
  if (!bridge?.getRemoteViewStatus) return <small className="drawer-help">远程查看设置仅在桌面应用中可用。</small>;
  return <div className="remote-setting">
    {createPortal(<TransientToast toast={copyToast} />, document.body)}
    <Toggle checked={Boolean(status?.enabled)} onChange={(enabled) => action('toggle', () => bridge.setRemoteViewEnabled(enabled))} label="启用局域网访问" description="允许其他设备连接这台电脑，默认关闭" />
    {!status && !error && <small className="drawer-help">正在读取状态…</small>}
    <div className="remote-setting-port-row">
      <label className="remote-setting-port"><span><b>访问端口</b><small>修改后服务会重启</small></span><input type="number" min="1024" max="65535" step="1" value={portDraft} onChange={(event) => setPortDraft(event.target.value)} aria-label="局域网访问端口" /></label>
      <button type="button" className="outline-button remote-port-save" disabled={!canSavePort || Boolean(busy)} onClick={() => action('port', () => bridge.setRemoteViewPort(portNumber))}>{busy === 'port' ? '保存中…' : '保存'}</button>
    </div>
    <small className="drawer-help">远程网页固定为只读，只能查看额度与历史，不能修改账号信息或电脑设置。</small>
    {status?.enabled && <>
      <div className={`remote-setting-status ${status.running ? 'ok' : 'fail'}`}><i />{status.running ? `运行中 · 端口 ${status.port}` : '局域网服务未启动'}</div>
      {status.error && <small className="remote-setting-error">{status.error}</small>}
      {status.running && <div className="remote-pair-code">
        <div className="remote-pair-code-head"><b>手机端配对码</b><small>手机 App 连接这台电脑时会显示 4 位配对码，在此输入完成配对</small></div>
        {pendingPairings.length > 0 && <div className="remote-pair-code-pending">
          <b>{pendingPairings[pendingPairings.length - 1].deviceName}</b>
          <span>{pendingPairings.length > 1 ? `等 ${pendingPairings.length} 台手机正在等待确认 · ` : '正在等待确认 · '}请在手机屏幕上查看配对码</span>
        </div>}
        <div className="remote-pair-code-row">
          <input
            type="text" inputMode="numeric" pattern="\d{0,4}" maxLength={4}
            value={pairCode} aria-label="手机端配对码" placeholder="4 位配对码"
            onChange={(event) => { setPairCode(event.target.value.replace(/\D/g, '').slice(0, 4)); setPairFeedback(null); }}
            onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); confirmPairCode(); } }}
          />
          <button type="button" className="outline-button remote-port-save" disabled={Boolean(busy) || !/^\d{4}$/.test(pairCode)} onClick={confirmPairCode}>{busy === 'pair-code' ? '确认中…' : '确认配对'}</button>
        </div>
        {pairFeedback && <small className={pairFeedback.ok ? 'remote-pair-code-ok' : 'remote-setting-error'} role="alert">{pairFeedback.message}</small>}
      </div>}
      {status.running && !pairingLink && <div className="remote-setting-hint">暂未发现局域网地址，请确认电脑已连接 Wi-Fi 或以太网。</div>}
      <small className="drawer-help">电脑需保持运行。跨网络访问由你使用的 VPN 或内网穿透提供。</small>
    </>}
    <div className="remote-mobile-download">手机可以通过 <a href="https://github.com/AloneAtWar/QuotaDesk-Android/releases/latest" onClick={(event) => { event.preventDefault(); bridge.openExternal(event.currentTarget.href); }}>此处</a> 下载 Android 安装包。</div>
    {status && (pairingLink || previewLink || hasPairedDevices) && <div className={`remote-setting-actions${pairingLink ? '' : ' single'}`}>
      <button type="button" className="primary-button remote-qr-button" onClick={() => setQrOpen(true)}><QrCode size={15} />配对信息</button>
      {pairingLink && <button type="button" className="outline-button remote-qr-button" disabled={!previewLink} onClick={() => bridge.openExternal(previewLink)}><Eye size={15} />预览</button>}
    </div>}
    {error && !qrOpen && <div className="remote-setting-error" role="alert">{error}</div>}
    {qrOpen && <div className="modal-backdrop remote-qr-backdrop" onClick={() => setQrOpen(false)}><section className="modal compact-modal remote-qr-modal" role="dialog" aria-modal="true" aria-labelledby="remote-qr-title" onClick={(event) => event.stopPropagation()}>
      <div className="modal-head"><div><h2 id="remote-qr-title">配对信息</h2><small>使用 Quota Desk 手机 App 或其他设备扫描</small></div></div>
      {pairingLink ? <>
        {lanUrls.length > 1 && <label className="field remote-qr-address-field"><span>访问设备</span><select value={activeLanUrl} onChange={(event) => setSelectedLanUrl(event.target.value)}>{lanUrls.map((url) => <option key={url} value={url}>{new URL(url).host}</option>)}</select></label>}
        <div className="remote-setting-qr">{qrImage && <img src={qrImage} alt="配对信息二维码" />}</div>
        <button type="button" className="outline-button remote-qr-copy" disabled={Boolean(busy)} onClick={copyPairingLink}><Copy size={14} />{busy === 'copy' ? '复制中…' : '复制配对链接'}</button>
      </> : <div className="remote-qr-unavailable">启用局域网访问并连接网络后，可以生成新的配对二维码。</div>}
      <section className="remote-paired-devices">
        <div className="remote-paired-devices-head"><span><b>已配对设备</b><small>重置配对密钥不会移除这些设备</small></span><span>{pairedDevices.length} 台</span></div>
        {pairedDevices.length === 0 ? <div className="remote-settings-empty">还没有配对设备</div> : pairedDevices.map((device) => {
          const pairedAt = Date.parse(device.pairedAt || '');
          const pairedTime = Number.isFinite(pairedAt) ? new Date(pairedAt).toLocaleString('zh-CN') : '配对时间未知';
          return <div className="remote-paired-device" key={device.id}>
            <span><b title={device.name}>{device.name}</b><small>配对成功 · {pairedTime}</small></span>
            <button type="button" className="icon-button danger" disabled={Boolean(busy)} title="移除配对设备" aria-label={`移除配对设备 ${device.name}`} onClick={() => removeDevice(device)}><Trash2 size={14} /></button>
          </div>;
        })}
      </section>
      {error && <small className="remote-setting-error" role="alert">{error}</small>}
      {confirmRotate ? <div className="remote-qr-reset-confirm"><span>只影响之后添加的设备。已配对设备仍可访问。</span><div><button type="button" className="remote-qr-reset-danger" disabled={Boolean(busy)} onClick={resetPairingKey}>{busy === 'rotate' ? '正在重置…' : '确认重置'}</button><button type="button" className="remote-qr-reset-cancel" onClick={() => setConfirmRotate(false)}>取消</button></div></div> : <button type="button" className="remote-setting-link remote-qr-reset" onClick={() => setConfirmRotate(true)}>重置配对密钥</button>}
    </section></div>}
  </div>;
}

// 账号行：设置抽屉与首次引导的「接入账号」步共用，两处的信息密度与行内操作完全一致
// （编辑 / 刷新 / 停用启用 / 删除），避免同一个账号在两个页面出现两套交互。
const normalizeSharedSettings = (settings = {}) => ({
  alerts: settings.alerts !== false,
  pollMinutes: String([5, 10, 15, 30].includes(Number(settings.pollMinutes)) ? Number(settings.pollMinutes) : 5),
  reminderRules: (Array.isArray(settings.reminderRules) ? settings.reminderRules : []).slice(0, 20).map((rule, index) => ({
    id: String(rule.id || `rule-${index + 1}`), label: String(rule.label || ''),
    beforeMinutes: String(rule.beforeMinutes ?? 120), minRemaining: String(rule.minRemaining ?? 50),
  })),
});

function SharedSettingsPanel({ variant = 'desktop', desktopSection = 'all', showHeading = true, settings = {}, setSettings, onSave, theme, setTheme, mode, setMode }) {
  const remote = variant === 'remote';
  const [draft, setDraft] = useState(() => normalizeSharedSettings(settings));
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState('');
  const values = remote ? draft : settings;
  const update = remote ? setDraft : setSettings;
  const rules = Array.isArray(values.reminderRules) ? values.reminderRules : [];
  const submit = async () => {
    setSaving(true); setFeedback('');
    try {
      const result = await onSave({ ...draft, pollMinutes: Number(draft.pollMinutes), reminderRules: draft.reminderRules.map((rule) => ({ ...rule, beforeMinutes: Number(rule.beforeMinutes), minRemaining: Number(rule.minRemaining) })) });
      setDraft(normalizeSharedSettings(result?.settings || result));
      setFeedback(result?.demo ? '演示模式已更新' : '已保存到电脑');
    } catch (error) { setFeedback(error.message || '保存失败'); }
    finally { setSaving(false); }
  };
  if (!remote) return <>
    {['all', 'general', 'monitoring'].includes(desktopSection) && <section className="drawer-section">
      {showHeading && <div className="drawer-section-title"><Bell size={16} /><span>刷新与提醒</span></div>}
      <Toggle checked={values.alerts !== false} onChange={(value) => update((old) => ({ ...old, alerts: value }))} label="启用提醒" description="同时控制看板标记与桌面通知" />
      <div className="setting-select"><span><b>轮询间隔</b></span><select value={values.pollMinutes} onChange={(event) => update((old) => ({ ...old, pollMinutes: event.target.value }))}><option value="5">5 分钟</option><option value="10">10 分钟</option><option value="15">15 分钟</option><option value="30">30 分钟</option></select></div>
    </section>}
    {['all', 'general', 'rules'].includes(desktopSection) && <>
    <section className="drawer-section">
      <div className="drawer-section-title">{showHeading && <Bell size={16} />}<span>{showHeading ? '提醒规则' : '提醒条件'}</span></div><button type="button" className="settings-add-row" onClick={() => update((old) => ({ ...old, reminderRules: [...(old.reminderRules || []), { id: `rule-${Date.now()}`, beforeMinutes: 120, minRemaining: 50 }] }))}><Plus size={14} /> 新增规则</button>
      {rules.length === 0 ? <div className="settings-empty">当前没有运行规则</div> : rules.map((rule, index) => <div className="rule-editor" key={rule.id}>
        <label><span>距重置 ≤（分钟）</span><input type="number" min="1" value={rule.beforeMinutes} onChange={(event) => update((old) => ({ ...old, reminderRules: old.reminderRules.map((item, itemIndex) => itemIndex === index ? { ...item, beforeMinutes: event.target.value } : item) }))} /></label>
        <label><span>剩余额度 ≥（%）</span><input type="number" min="0" max="100" value={rule.minRemaining} onChange={(event) => update((old) => ({ ...old, reminderRules: old.reminderRules.map((item, itemIndex) => itemIndex === index ? { ...item, minRemaining: event.target.value } : item) }))} /></label>
        <button className="icon-button danger rule-delete" title="删除规则" aria-label={`删除 ${rule.label || '规则'}`} onClick={() => update((old) => ({ ...old, reminderRules: old.reminderRules.filter((item) => item.id !== rule.id) }))}><Trash2 size={13} /></button>
      </div>)}
      <small className="drawer-help">同时满足两项条件时提醒。</small>
    </section>
    </>}
    {(desktopSection === 'all' || desktopSection === 'display') && <>
    <section className="drawer-section">{showHeading && <div className="drawer-section-title"><SunMoon size={16} /><span>外观显示</span></div>}
      <div className="setting-select"><span><b>界面主题</b></span><select value={values.theme === 'light' ? 'light' : 'dark'} onChange={(event) => update((old) => ({ ...old, theme: event.target.value }))}><option value="dark">暗色</option><option value="light">亮色</option></select></div>
      <Toggle checked={values.showUpcomingRefresh !== false} onChange={(value) => update((old) => ({ ...old, showUpcomingRefresh: value }))} label="显示即将刷新" />
      <Toggle checked={motionAllowed(values.accountOpenAnimation)} onChange={(value) => update((old) => ({ ...old, accountOpenAnimation: value }))} label="打开账号动画" description="点击账号时卡片放大成额度趋势，返回时缩回原位" />
      <Toggle checked={motionAllowed(values.historyTabAnimation)} onChange={(value) => update((old) => ({ ...old, historyTabAnimation: value }))} label="页签切换动画" description="趋势、用量、本机、浪费之间切换时内容左右滑动" />
      {(motionAllowed(values.accountOpenAnimation) || motionAllowed(values.historyTabAnimation)) && <div className="setting-select"><span><b>动画速度</b><small>打开账号与页签切换共用</small></span><select value={ACCOUNT_ANIMATION_SPEEDS[values.accountAnimationSpeed] ? values.accountAnimationSpeed : 'normal'} onChange={(event) => update((old) => ({ ...old, accountAnimationSpeed: event.target.value }))}><option value="fast">快</option><option value="normal">标准</option><option value="slow">慢</option></select></div>}
    </section>
    </>}
  </>;
  return <div className="shared-settings-page">
    {remote && <section className="remote-settings-card">
      <div className="remote-settings-card-head"><b>当前设备显示</b><small>只影响当前手机或浏览器</small></div>
      <label className="remote-settings-field"><span><b>主题</b></span><select value={theme} onChange={(event) => setTheme(event.target.value)}><option value="light">亮色</option><option value="dark">暗色</option></select></label>
      <label className="remote-settings-field"><span><b>默认视图</b></span><select value={mode} onChange={(event) => setMode(event.target.value)}><option value="rings">账号总览</option><option value="rows">行式明细</option><option value="periods">周期明细</option></select></label>
    </section>}
    <section className="remote-settings-card">
      <div className="remote-settings-card-head"><b><Bell size={15} /> 刷新提醒与轮询</b><small>应用于电脑上的账号巡检</small></div>
      <label className="remote-settings-toggle"><span><b>启用刷新提醒</b><small>关闭后不标记命中规则，也不发送桌面提醒</small></span><input type="checkbox" checked={values.alerts !== false} onChange={(event) => update((old) => ({ ...old, alerts: event.target.checked }))} /></label>
      <label className="remote-settings-field"><span><b>轮询间隔</b><small>电脑统一检查账号额度的频率</small></span><select value={String(values.pollMinutes ?? 5)} onChange={(event) => update((old) => ({ ...old, pollMinutes: event.target.value }))}><option value="5">每 5 分钟</option><option value="10">每 10 分钟</option><option value="15">每 15 分钟</option><option value="30">每 30 分钟</option></select></label>
      <div className="remote-settings-rule-heading"><span><b>提醒条件</b><small>重置时间和剩余额度同时满足时标记</small></span><button type="button" className="mini-add" disabled={rules.length >= 20} onClick={() => update((old) => ({ ...old, reminderRules: [...(old.reminderRules || []), { id: `rule-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, label: '', beforeMinutes: '120', minRemaining: '50' }] }))}><Plus size={13} />新增</button></div>
      {rules.length === 0 ? <div className="remote-settings-empty">还没有提醒规则</div> : rules.map((rule, index) => <div className="remote-settings-rule" key={rule.id}>
        <label><span>重置前（分钟）</span><input type="number" min="1" max="10080" value={rule.beforeMinutes} onChange={(event) => update((old) => ({ ...old, reminderRules: old.reminderRules.map((item, itemIndex) => itemIndex === index ? { ...item, beforeMinutes: event.target.value } : item) }))} /></label>
        <label><span>剩余至少（%）</span><input type="number" min="0" max="100" value={rule.minRemaining} onChange={(event) => update((old) => ({ ...old, reminderRules: old.reminderRules.map((item, itemIndex) => itemIndex === index ? { ...item, minRemaining: event.target.value } : item) }))} /></label>
        <button type="button" className="icon-button danger" title="删除规则" aria-label="删除提醒规则" onClick={() => update((old) => ({ ...old, reminderRules: old.reminderRules.filter((_item, itemIndex) => itemIndex !== index) }))}><Trash2 size={14} /></button>
      </div>)}
    </section>
    {remote && <>
      <section className="remote-settings-card remote-settings-access"><div className="remote-settings-card-head"><b>电脑端设置</b><span className="remote-interactive-badge">交互访问</span></div><p>电脑端网络访问、配对设备、账号凭据、厂商适配、代理和数据管理仍由电脑应用管理。</p></section>
      <div className="remote-settings-savebar"><span className={feedback.startsWith('已保存') || feedback.startsWith('演示模式') ? 'saved' : feedback ? 'error' : ''} role="status">{feedback || '电脑设置尚未保存'}</span><button type="button" className="primary-button" disabled={saving} onClick={submit}>{saving ? '保存中…' : '保存电脑设置'}</button></div>
    </>}
    {!remote && <section className="remote-settings-card"><div className="remote-settings-card-head"><b><SunMoon size={15} /> 主题</b></div><label className="remote-settings-field"><span><b>界面主题</b></span><select value={settings.theme === 'light' ? 'light' : 'dark'} onChange={(event) => setSettings((old) => ({ ...old, theme: event.target.value }))}><option value="dark">暗色</option><option value="light">亮色</option></select></label></section>}
  </div>;
}

function AccountRow({ account, provider, testing, onEdit, onTest, onToggleDisabled, onDelete }) {
  const warning = !account.disabled && account.status === 'warning';
  return <div className={`settings-account${account.disabled ? ' disabled' : ''}`}>
    <Logo provider={provider} size="sm" />
    <div>
      <b title={account.name}>{account.name}</b>
      <small className={warning ? 'warning-copy' : ''} title={account.disabled ? `停用于 ${formatDisabledDate(account.disabledAt)}，历史数据保留中` : warning ? (account.lastError || '') : ''}>{account.disabled ? `已停用 · ${formatDisabledDate(account.disabledAt)}` : warning ? account.lastError : `${provider?.name} · ${account.windows.length} 个额度窗口`}</small>
    </div>
    <button className="row-icon-button" title="编辑账号" aria-label={`编辑 ${account.name}`} onClick={() => onEdit(account)}><Pencil size={13} /></button>
    <button className={`row-icon-button ${account.disabled ? 'play' : 'stop'}`} title={account.disabled ? '启用账号：恢复巡检并接续历史' : '停用账号：停止巡检，历史保留，可随时启用'} aria-label={`${account.disabled ? '启用' : '停用'} ${account.name}`} onClick={() => onToggleDisabled(account)}>{account.disabled ? <Play size={13} /> : <Square size={13} />}</button>
    <button className="row-icon-button danger" title="删除账号" aria-label={`删除 ${account.name}`} onClick={() => onDelete(account)}><Trash2 size={13} /></button>
    {!account.disabled && <button className="row-icon-button" disabled={testing} title="刷新" aria-label={`刷新 ${account.name} 额度`} onClick={() => onTest(account)}><RefreshCw size={13} className={testing ? 'spinning' : ''} /></button>}
    <span className={`status-dot ${account.disabled ? 'disabled' : account.status}`} />
  </div>;
}

function SettingsDrawer({ variant = 'desktop', accounts, providers, settings, setSettings, onClose, openModal, onDeleteAccount, onToggleAccountDisabled, onTestAccount, testingAccountId, onEditProvider, autoLaunch, onToggleAutoLaunch, appVersion, update, onOpenUpdate, onCheckUpdate, onClearHistory, runtime, onReopenOnboarding, onOpenDevTools, onExportData, onImportData, dataBusy, onSaveRemoteSettings, theme, setTheme, mode, setMode, onViewUsageArchive }) {
  const [category, setCategory] = useState('appearance');
  const drawerRef = useRef(null);
  const scrollRef = useRef(null);
  const categoryNavRef = useRef(null);
  const [categoryScroll, setCategoryScroll] = useState({ left: false, right: false });
  const updateCategoryScroll = useCallback(() => {
    const nav = categoryNavRef.current;
    if (!nav) return;
    const next = { left: nav.scrollLeft > 1, right: nav.scrollWidth - nav.clientWidth - nav.scrollLeft > 1 };
    setCategoryScroll((old) => old.left === next.left && old.right === next.right ? old : next);
  }, []);
  useLayoutEffect(() => {
    const nav = categoryNavRef.current;
    if (!nav) return undefined;
    updateCategoryScroll();
    const observer = new ResizeObserver(updateCategoryScroll);
    observer.observe(nav);
    const onWheel = (event) => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || nav.scrollWidth <= nav.clientWidth) return;
      event.preventDefault();
      const distance = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? nav.clientWidth : 1);
      nav.scrollBy({ left: distance, behavior: 'instant' });
    };
    nav.addEventListener('wheel', onWheel, { passive: false });
    return () => { observer.disconnect(); nav.removeEventListener('wheel', onWheel); };
  }, [variant, updateCategoryScroll]);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (variant === 'remote') return undefined;
    const previousFocus = document.activeElement;
    drawerRef.current?.focus();
    const onKeyDown = (event) => {
      // A dialog opened from settings owns keyboard input until it closes.
      if (document.querySelector('.modal-backdrop') || event.defaultPrevented) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current?.();
      } else if (event.key === 'Tab') {
        const controls = [...(drawerRef.current?.querySelectorAll('button, input, select, a[href], [tabindex="0"]') || [])].filter((el) => !el.disabled && el.getClientRects().length);
        const first = controls[0];
        const last = controls.at(-1);
        if (event.shiftKey && (document.activeElement === first || document.activeElement === drawerRef.current)) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [variant]);
  const selectCategory = (key) => { setCategory(key); scrollRef.current?.scrollTo({ top: 0 }); };
  if (variant === 'remote') return <SharedSettingsPanel variant="remote" settings={settings} onSave={onSaveRemoteSettings} theme={theme} setTheme={setTheme} mode={mode} setMode={setMode} />;
  const proxyMode = ['direct', 'system', 'manual'].includes(settings.proxyMode) ? settings.proxyMode : 'system';
  const categories = [['appearance', '外观'], ['accounts', '账号'], ['monitoring', '监控'], ['data', '数据'], ['system', '系统']];
  const groups = [
    {
      id: 'display', category: 'appearance', title: '外观与窗口', icon: SunMoon,
      summary: `${settings.theme === 'light' ? '亮色' : '暗色'}主题 · ${settings.showUpcomingRefresh !== false ? '显示' : '隐藏'}刷新队列`,
      content: <>
        <SharedSettingsPanel desktopSection="display" showHeading={false} settings={settings} setSettings={setSettings} />
        {window.quotaDesk?.resetWindowSize && <section className="drawer-section"><div className="drawer-section-title"><AppWindow size={16} /><span>主窗口</span></div><div className="setting-select"><span><b>窗口大小</b><small>大小会被记住（最小 520 × 470）</small></span><button className="outline-button" onClick={() => window.quotaDesk.resetWindowSize()}>恢复默认大小</button></div></section>}
      </>,
    },
    {
      id: 'widget', category: 'appearance', title: '浮窗样式与轮换', icon: Monitor,
      summary: `${settings.widget ? '已开启' : '已关闭'} · 大小 ${Math.round(clampWidgetScale(settings.widgetScale) * 100)}% · 长度 ${Math.round(clampWidgetLength(settings.widgetLength) * 100)}%`,
      help: <TitleHelp>长度只调整横向宽度（60%–150%）。浮窗会展示账号的全部额度窗口（含 1M）；空间不足时会逐级收起：标签先缩成小圆点再隐藏，倒计时按周期从长到短逐个隐藏，最后才收起最长周期的额度。只有一个额度窗口的账号通常不用收起任何内容；名称放不下时会显示省略号，悬停可查看完整内容。</TitleHelp>,
      content: <section className="drawer-section"><Toggle checked={settings.widget} onChange={(value) => setSettings((old) => ({ ...old, widget: value }))} label="显示桌面浮窗" description="固定在桌面顶层，双击展开主窗口" /><Toggle checked={settings.widgetAutoScroll !== false} onChange={(value) => setSettings((old) => ({ ...old, widgetAutoScroll: value }))} label="自动轮换账号" description="关闭后固定当前账号，滚轮仍可切换" /><Toggle checked={motionAllowed(settings.widgetSwitchAnimation)} onChange={(value) => setSettings((old) => ({ ...old, widgetSwitchAnimation: value }))} label="切换动画" description="切换账号时纵向滚动，方向跟随滚轮" /><label className="size-slider"><span>大小</span><input type="range" min={80} max={300} step={5} value={Math.round(clampWidgetScale(settings.widgetScale) * 100)} onChange={(event) => setSettings((old) => ({ ...old, widgetScale: Number(event.target.value) / 100 }))} /><b>{Math.round(clampWidgetScale(settings.widgetScale) * 100)}%</b></label><label className="size-slider"><span>长度</span><input type="range" min={Math.round(WIDGET_MIN_LENGTH * 100)} max={Math.round(WIDGET_MAX_LENGTH * 100)} step={5} value={Math.round(clampWidgetLength(settings.widgetLength) * 100)} onChange={(event) => setSettings((old) => ({ ...old, widgetLength: Number(event.target.value) / 100 }))} /><b>{Math.round(clampWidgetLength(settings.widgetLength) * 100)}%</b></label><button type="button" className="text-button widget-reset" onClick={() => setSettings((old) => ({ ...old, widgetScale: 0.9, widgetLength: 0.9 }))}>恢复默认大小与长度</button><div className="widget-setting-preview"><div style={{ width: Math.round(WIDGET_BASE_SIZE.width * clampWidgetLength(settings.widgetLength)), maxWidth: '100%', margin: '0 auto' }}>{(() => { const previewAccount = accounts.find((item) => !item.disabled) ?? accounts[0]; return <WidgetRow account={previewAccount} provider={providers.find((item) => item.id === previewAccount?.providerId)} compact tagLimit={Number(settings.widgetTagLimit ?? 2)} length={clampWidgetLength(settings.widgetLength)} />; })()}</div></div><button className="primary-button full" onClick={() => setSettings((old) => ({ ...old, widgetPreview: true }))}><Eye size={15} /> 预览并调整</button></section>,
    },
    {
      id: 'accounts', category: 'accounts', title: '账号与凭据', icon: ShieldCheck,
      summary: `${accounts.length} 个账号 · ${accounts.filter((account) => !account.disabled).length} 个启用`,
      content: <section className="drawer-section"><button type="button" className="settings-add-row" onClick={() => openModal('account')}><Plus size={14} /> 添加账号</button><div className="settings-list settings-accounts-list">{accounts.length === 0 && <div className="settings-empty">还没有账号</div>}{accounts.map((account) => <AccountRow key={account.id} account={account} provider={providers.find((item) => item.id === account.providerId)} testing={testingAccountId === account.id} onEdit={(item) => openModal({ type: 'account-edit', account: item })} onTest={onTestAccount} onToggleDisabled={onToggleAccountDisabled} onDelete={onDeleteAccount} />)}</div>{window.quotaDesk?.scanCcswitchImport && <button className="outline-button full drawer-import-button" onClick={() => openModal('import-ccswitch')}><Download size={14} /> 从 cc-switch 导入账号</button>}</section>,
    },
    {
      id: 'providers', category: 'accounts', title: '厂商适配', icon: LayoutGrid,
      summary: `${providers.length} 个厂商 · 查询接口与额度映射`,
      content: <section className="drawer-section"><button type="button" className="settings-add-row" onClick={() => openModal('provider')}><Plus size={14} /> 新增厂商</button><div className="settings-list providers-list">{providers.map((provider) => <div className="settings-account" key={provider.id}><Logo provider={provider} size="sm" /><div><b title={provider.name}>{provider.name}</b><small>{provider.requestConfig?.adapterMode === 'script' ? '脚本适配' : ['grok', 'grokbot'].includes(provider.requestConfig?.adapterMode) ? '专属适配' : '标准映射'}</small></div><button className="row-icon-button" title="编辑厂商" aria-label={`编辑 ${provider.name}`} onClick={() => onEditProvider(provider)}><Pencil size={13} /></button><span className="adapter-state"><Check size={13} /></span></div>)}</div></section>,
    },
    {
      id: 'reminders', category: 'monitoring', title: '刷新与提醒', icon: Bell,
      summary: `每 ${settings.pollMinutes} 分钟检查 · ${settings.alerts !== false ? `${(settings.reminderRules || []).length} 条提醒规则` : '提醒已关闭'}`,
      content: <SharedSettingsPanel desktopSection="general" showHeading={false} settings={settings} setSettings={setSettings} />,
    },
    {
      id: 'local-usage', category: 'monitoring', title: '本机用量', icon: SquareTerminal,
      summary: settings.localCliUsage?.scanWsl !== false ? '包含 WSL 用量' : '不含 WSL 用量',
      content: <section className="drawer-section"><Toggle checked={settings.localCliUsage?.scanWsl !== false} onChange={(value) => setSettings((old) => ({ ...old, localCliUsage: { ...(old.localCliUsage || {}), scanWsl: value } }))} label="统计 WSL 用量" description="未安装 WSL 时自动忽略" /></section>,
    },
    {
      id: 'history', category: 'data', title: '历史与备份', icon: History,
      summary: `历史${Number(settings.historyDays) === 0 ? '永久保留' : `保留 ${settings.historyDays} 天`} · 数据备份`,
      help: <TitleHelp><span>额度历史：每次成功刷新后记录一条；超过保留时长的记录会自动清理；选择“永久”时，超过 30 天的记录会自动降采样为每小时一条，删除账号也会一并删除该账号的历史。</span><br /><span>数据导入与导出：导出包含账号信息、账号凭据、自定义厂商、额度历史和周期档案；导入会合并数据并跳过重复账号与厂商。导出文件含敏感凭据，请妥善保管。</span></TitleHelp>,
      content: <section className="drawer-section"><div className="setting-select"><span><b>保留时长</b></span><select value={settings.historyDays} onChange={(event) => setSettings((old) => ({ ...old, historyDays: Number(event.target.value) }))}><option value={3}>3 天</option><option value={7}>7 天（默认）</option><option value={15}>15 天</option><option value={30}>30 天</option><option value={60}>60 天</option><option value={90}>3 个月（最长）</option><option value={0}>永久</option></select></div><div className="data-transfer-actions"><button type="button" className="outline-button" disabled={Boolean(dataBusy)} onClick={onExportData}><Download size={14} /> {dataBusy === 'export' ? '正在导出…' : '导出数据'}</button><button type="button" className="outline-button" disabled={Boolean(dataBusy)} onClick={onImportData}><UploadCloud size={14} /> {dataBusy === 'import' ? '正在导入…' : '导入数据'}</button></div><button className="outline-button full danger" onClick={onClearHistory}><Trash2 size={14} /> 清除全部历史记录</button></section>,
    },
    {
      id: 'archives', category: 'data', title: '用量档案', icon: Database,
      summary: '本机与导入来源 · 用量档案导入、导出',
      content: <UsageArchivesSettings showHeading={false} onViewUsage={onViewUsageArchive} />,
    },
    {
      id: 'sync', category: 'data', title: 'WebDAV 云同步', icon: Cloud,
      summary: '加密同步用量档案至网盘或 NAS',
      content: <WebDavSyncSettings showHeading={false} />,
      available: Boolean(window.quotaDesk?.getUsageSyncStatus),
    },
    {
      id: 'proxy', category: 'system', title: '网络代理', icon: Globe,
      summary: { system: '跟随系统代理', manual: '手动代理', direct: '不使用代理' }[proxyMode],
      help: <TitleHelp>访问 Claude、Codex、Gemini、Grok 等境外厂商时直连常被中断，建议配置可用代理。地址以代理工具实际监听的端口为准（Clash Verge Rev 默认 mixed-port 7897）；只填写 host:port 时按 HTTP 代理处理。切换代理模式后，建议点击账号行的“刷新”验证效果。</TitleHelp>,
      content: <section className="drawer-section"><div className="setting-select"><span><b>代理模式</b></span><select value={proxyMode} onChange={(event) => setSettings((old) => ({ ...old, proxyMode: event.target.value }))}><option value="system">跟随系统（默认）</option><option value="manual">手动输入</option><option value="direct">不使用代理</option></select></div>{proxyMode === 'manual' && <label className="field drawer-proxy-field"><span>代理地址 <small>留空时退回跟随系统</small></span><input value={settings.proxyUrl ?? ''} onChange={(event) => setSettings((old) => ({ ...old, proxyUrl: event.target.value }))} placeholder="http://127.0.0.1:7897 或 socks5://127.0.0.1:7898" spellCheck="false" autoComplete="off" /></label>}</section>,
    },
    {
      id: 'remote', category: 'system', title: '远程查看', icon: Monitor,
      summary: '局域网访问、端口与配对设备',
      content: <section className="drawer-section"><RemoteViewSettings /></section>,
    },
    {
      id: 'startup', category: 'system', title: '启动与更新', icon: Power,
      summary: `${autoLaunch ? '开机自启' : '手动启动'} · ${settings.autoUpdate !== false ? '自动检查更新' : '手动检查更新'}`,
      content: <section className="drawer-section"><Toggle checked={autoLaunch} onChange={onToggleAutoLaunch} label="开机自启" /><Toggle checked={settings.autoUpdate !== false} onChange={(value) => setSettings((old) => ({ ...old, autoUpdate: value }))} label="自动检查更新" description="启动时与每小时各检查一次" /><div className="setting-select"><span><b>版本更新</b><small>当前版本 v{appVersion || '-'}</small></span>{update && ['available', 'downloading', 'downloaded'].includes(update.status) ? <button className="outline-button" onClick={onOpenUpdate}>v{update.version} 可用</button> : <button className="outline-button" disabled={update?.status === 'checking'} onClick={onCheckUpdate}>{update?.status === 'checking' ? '正在检查…' : '检查更新'}</button>}</div>{settings.ignoredUpdateVersion && <div className="setting-select"><span><b>已忽略 v{settings.ignoredUpdateVersion}</b><small>仍可通过「检查更新」升级</small></span><button className="outline-button" onClick={() => setSettings((old) => ({ ...old, ignoredUpdateVersion: null }))}>恢复提醒</button></div>}<button type="button" className="outline-button full" onClick={onReopenOnboarding}><Sparkles size={14} /> 重新打开新手指引</button>{onOpenDevTools && <button type="button" className="outline-button full" onClick={onOpenDevTools}><Bug size={14} /> 打开调试面板（F12）</button>}</section>,
    },
  ].filter((item) => item.available !== false);
  return <><div className="drawer-shade" onClick={onClose} /><aside className="settings-drawer" role="dialog" aria-modal="true" aria-labelledby="settings-title" tabIndex={-1} ref={drawerRef}>
    <div className="drawer-header"><h2 id="settings-title">设置</h2><button type="button" className="icon-button" onClick={onClose} title="关闭（Esc）" aria-label="关闭设置"><X size={17} /></button></div>
    <div className="settings-nav-strip">
      <button type="button" className="settings-nav-arrow" hidden={!categoryScroll.left && !categoryScroll.right} aria-label="向左滚动设置分类" disabled={!categoryScroll.left} onClick={() => categoryNavRef.current?.scrollBy({ left: -220 })}><ChevronLeft size={15} /></button>
      <nav className="settings-nav" aria-label="设置分类" ref={categoryNavRef} onScroll={updateCategoryScroll} onKeyDown={(event) => {
        const buttons = [...event.currentTarget.querySelectorAll('button')];
        const index = buttons.indexOf(document.activeElement);
        const target = event.key === 'ArrowRight' ? buttons[index + 1] : event.key === 'ArrowLeft' ? buttons[index - 1] : event.key === 'Home' ? buttons[0] : event.key === 'End' ? buttons.at(-1) : null;
        if (target) { event.preventDefault(); target.focus(); }
      }}>{categories.map(([key, label]) => <button type="button" key={key} aria-current={category === key ? 'page' : undefined} aria-controls="settings-content" onFocus={(event) => event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' })} onClick={() => selectCategory(key)}>{label}</button>)}</nav>
      <button type="button" className="settings-nav-arrow" hidden={!categoryScroll.left && !categoryScroll.right} aria-label="向右滚动设置分类" disabled={!categoryScroll.right} onClick={() => categoryNavRef.current?.scrollBy({ left: 220 })}><ChevronRight size={15} /></button>
    </div>
    <div className="drawer-scroll" id="settings-content" ref={scrollRef}>
      <div className="settings-directory" key={category}>
        {groups.filter((item) => item.category === category).map(({ id, title, icon, summary, help, actions, content }) => <SettingsDisclosure key={id} id={id} title={title} icon={icon} summary={summary} help={help} actions={actions}>{content}</SettingsDisclosure>)}
      </div>
    </div>
  </aside>
  </>;
}

// 浮窗等比缩放容器：布局尺寸按比例反向缩小，再用 transform 放大，视觉上正好铺满窗口；长度只影响横向布局宽度
function WidgetScaledRow({ scale = 1, length = 1, children }) {
  return <div className="widget-scale-layer"><div className="widget-scale-frame" style={{ width: WIDGET_BASE_SIZE.width * clampWidgetLength(length) - 8 / scale, height: WIDGET_BASE_SIZE.height - 8 / scale, transform: `scale(${scale})` }}>{children}</div></div>;
}

// 浮窗内容自适应：账号的全部额度窗口（含 1M）都参与展示，按实际渲染宽度判断是否排得下；
// 排不下时按 标签缩圆点 → 隐藏标签 → 逐个隐藏倒计时（最长周期先收）→ 收起草长周期额度 → 压缩名称宽度 逐级收起。
// 只有一个额度窗口的账号通常无需收起任何内容；名称放不下时用省略号截断（悬停显示完整名称）。
function WidgetRow({ account, provider, compact = false, tagLimit = 2, length = 1, onDoubleClick }) {
  const allMeters = account?.windows || [];
  const hasTag = tagLimit > 0 && (account?.tags || []).length > 0;
  const fullFit = useMemo(() => ({ tagMode: hasTag ? 2 : 0, smallHidden: 0, drop: 0, squeeze: false }), [hasTag]);
  const [fit, setFit] = useState(fullFit);
  // 名称区域宽度下限：名称最多 64px（≈8 个字符），标签单独占位，二者分开计算
  const [blockFloor, setBlockFloor] = useState({ name: 64, tag: 0 });
  const rowRef = useRef(null);
  const metersRef = useRef(null);
  const marqueeRef = useRef(null);
  const nameRef = useRef(null);
  const tagsRef = useRef(null);
  // 长度 / 账号 / 子项数量变化时恢复完整展示，再按实际宽度重新逐级收起
  const fitKey = `${length}|${account?.id}|${account?.lastChecked}|${allMeters.length}|${hasTag}`;
  const fitKeyRef = useRef(fitKey);
  useLayoutEffect(() => {
    const measure = () => {
      // 下限变化后先应用再判断溢出，避免幻影占位误触发收起
      const nameLimit = Math.min(64, Math.ceil(marqueeRef.current ? marqueeRef.current.scrollWidth : 0));
      const tagWidth = fit.tagMode > 0 && tagsRef.current ? Math.ceil(tagsRef.current.offsetWidth) + 4 : 0;
      if (nameLimit !== blockFloor.name || tagWidth !== blockFloor.tag) { setBlockFloor({ name: nameLimit, tag: tagWidth }); return; }
      if (fitKeyRef.current !== fitKey) { fitKeyRef.current = fitKey; setFit(fullFit); return; }
      const row = rowRef.current;
      if (!row) return;
      // 芯片容器会被 flex 压缩而自身不撑开 row，所以 row 和芯片容器都要检查是否溢出
      const meters = metersRef.current;
      const overflowing = row.scrollWidth > row.clientWidth + 1 || Boolean(meters && meters.scrollWidth > meters.clientWidth + 1);
      // 省略号模式下名称被标签挤到截断也算排不下，但只用于收标签；长名称本身允许省略号截断
      const marqueeOn = fit.smallHidden === 0 && fit.drop === 0 && fit.tagMode === fullFit.tagMode && length >= 0.98;
      const nameEl = nameRef.current;
      const nameCramped = !marqueeOn && Boolean(nameEl && nameEl.scrollWidth > nameEl.clientWidth + 1);
      if (!overflowing && !nameCramped) return;
      setFit((prev) => {
        if (hasTag && prev.tagMode > 0) return { ...prev, tagMode: prev.tagMode - 1 };
        if (!overflowing) return prev;
        if (prev.smallHidden < allMeters.length) return { ...prev, smallHidden: prev.smallHidden + 1 };
        if (prev.drop < allMeters.length - 1) return { ...prev, drop: prev.drop + 1 };
        if (!prev.squeeze) return { ...prev, squeeze: true };
        return prev;
      });
    };
    measure();
    // 窗口被主进程 setBounds 改变尺寸时不经过 React 渲染，靠 ResizeObserver 补一次测量
    const row = rowRef.current;
    if (!row || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  });
  if (!account) return null;
  // 周期越长越先收起（1M → 7d → 5h），倒计时逐个隐藏，额度窗口至少保留一个
  const dropPriority = [...allMeters].sort((a, b) => (durationOrder[b.key] || 9) - (durationOrder[a.key] || 9));
  const smallHiddenKeys = new Set(dropPriority.slice(0, fit.smallHidden).map((meter) => meter.key));
  const droppedKeys = new Set(dropPriority.slice(0, fit.drop).map((meter) => meter.key));
  const visibleMeters = allMeters.filter((meter) => !droppedKeys.has(meter.key));
  // 完整展示且有富余空间时名称保留跑马灯滚动；有任何收起或长度变短时切换为省略号截断
  const pristine = fit.smallHidden === 0 && fit.drop === 0 && fit.tagMode === fullFit.tagMode;
  const marquee = pristine && length >= 0.98;
  const classes = ['widget-row', compact && 'compact', fit.tagMode === 1 && 'tag-dot', fit.squeeze && 'squeeze', !marquee && 'ellipsis'].filter(Boolean).join(' ');
  return <div className={classes} ref={rowRef} title={account.lastError || account.name} onDoubleClick={onDoubleClick}><Logo provider={provider} size="sm" interactive={false} /><div className="widget-account-block" style={{ minWidth: fit.squeeze ? 0 : blockFloor.name + blockFloor.tag }}><span className="widget-account-marquee" ref={marqueeRef}><span className="widget-account" ref={nameRef}>{account.name}</span></span>{fit.tagMode > 0 && <span className="widget-tags" ref={tagsRef}>{(account.tags || []).slice(0, 1).map((tag) => <em key={tag} title={tag}>{tag}</em>)}</span>}</div><div className="widget-meters" ref={metersRef}>{visibleMeters.length ? visibleMeters.map((meter) => <span className={`widget-meter ${meter.available === false ? 'off' : ''} ${smallHiddenKeys.has(meter.key) ? 'hide-reset' : ''}`} key={meter.key}><b>{windowCatalog[meter.key]?.short}</b><em>{formatAmount(meter)}</em><small title={formatResetAbsolute(meter.resetAt)}>{formatResetCompact(meter.resetAt)}</small></span>) : <span className="widget-empty">等待同步</span>}</div><span className={`widget-live ${account.status === 'warning' ? 'warning' : ''}`}><i /></span></div>;
}

function WidgetPreview({ account, provider, onClose, tagLimit = 2, scale = 1, length = 1 }) {
  const clamped = clampWidgetScale(scale);
  const clampedLength = clampWidgetLength(length);
  return <div className="widget-preview-layer"><div className="widget-preview-head"><span><Monitor size={14} /> 浮窗预览</span><button className="icon-button" onClick={onClose} aria-label="关闭预览"><X size={15} /></button></div><div className="widget-preview-window" style={{ width: Math.round(WIDGET_BASE_SIZE.width * clamped * clampedLength), height: Math.round(WIDGET_BASE_SIZE.height * clamped) }}><WidgetScaledRow scale={clamped} length={clampedLength}><WidgetRow account={account} provider={provider} compact tagLimit={tagLimit} length={clampedLength} /></WidgetScaledRow></div></div>;
}

function AccountModal({ providers, onClose, onSave }) {
  const [providerId, setProviderId] = useState(providers[0]?.id || '');
  const [name, setName] = useState('');
  const [identity, setIdentity] = useState('');
  const [tags, setTags] = useState('');
  const [credential, setCredential] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [endpoint, setEndpoint] = useState(() => defaultEndpoint(providers[0]));
  const [saving, setSaving] = useState(false);
  const [selected, setSelected] = useState(() => providers[0] ? providerWindowKeys(providers[0]) : []);
  const provider = providers.find((item) => item.id === providerId);
  const availableWindows = providerWindowKeys(provider);
  const credentialRequired = provider?.requestConfig?.auth !== 'none';
  const toggle = (key) => setSelected((old) => old.includes(key) ? old.filter((item) => item !== key) : [...old, key]);
const needsBaseUrl = provider?.adapter === 'wlb' || provider?.adapter === 'zai' || provider?.adapter === 'generic';
  const submit = async (event) => {
    event.preventDefault();
    if (!credential.trim() || !selected.length) return;
    setSaving(true);
    try {
      await onSave({ providerId, name: name || provider?.name || '新账号', identity: identity || '未命名凭据', tags: tags.split(',').map((tag) => tag.trim()).filter(Boolean), windowKeys: selected, credential, baseUrl: baseUrl.trim(), endpoint: endpoint.trim() });
    } finally { setSaving(false); }
  };
  return <div className="modal-backdrop" onClick={onClose}><form className="modal" onSubmit={submit} onClick={(event) => event.stopPropagation()}><div className="modal-head"><div><h2>连接一个账号</h2></div></div><label className="field"><span>厂商</span><select value={providerId} onChange={(event) => { setProviderId(event.target.value); const next = providers.find((item) => item.id === event.target.value); setSelected(providerWindowKeys(next)); setBaseUrl(next?.baseUrl || ''); setEndpoint(defaultEndpoint(next)); }}>{providers.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label><div className="form-grid"><label className="field"><span>账号名</span><input value={name} onChange={(event) => setName(event.target.value)} placeholder={provider?.name || '账号名称'} /></label><label className="field"><span>标识</span><input value={identity} onChange={(event) => setIdentity(event.target.value)} placeholder="邮箱、用户名或币种" /></label></div><label className="field"><span>标签 <small>用逗号分隔，可多选</small></span><div className="input-with-icon"><Tag size={15} /><input value={tags} onChange={(event) => setTags(event.target.value)} placeholder="可留空，多个用逗号分隔" /></div></label><label className="field"><span>额度接口默认路径 <small>可按账号覆盖</small></span><input value={endpoint} onChange={(event) => setEndpoint(event.target.value)} /></label><div className="field"><span>额度窗口 <small>同一账号可一次选择多个</small></span><div className="window-choice">{availableWindows.map((key) => <button type="button" key={key} className={`window-choice-item ${selected.includes(key) ? 'selected' : ''}`} onClick={() => toggle(key)}><span>{selected.includes(key) ? <Check size={14} /> : <span className="empty-check" />}</span>{windowCatalog[key]?.label || key}</button>)}</div></div>{needsBaseUrl && <label className="field"><span>接口 Base URL</span><input value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder={provider?.baseUrl || 'https://api.example.com'} /></label>}<label className="field"><span>API Token <small>使用 Windows DPAPI 加密，仅保存在本机</small></span><div className="input-with-icon"><ShieldCheck size={15} /><input type="password" required value={credential} onChange={(event) => setCredential(event.target.value)} placeholder="粘贴 Token，不要添加 Bearer" /></div></label><div className="modal-actions"><button type="button" className="outline-button" onClick={onClose}>取消</button><button className="primary-button" type="submit" disabled={saving || !credential.trim() || !selected.length}><RefreshCw size={15} className={saving ? 'spinning' : ''} /> {saving ? '正在测试' : '保存并测试'}</button></div></form></div>;
}

function CredentialModal({ account, provider, onClose, onSave }) {
  const [credential, setCredential] = useState('');
  const [baseUrl, setBaseUrl] = useState(account.baseUrl || provider?.baseUrl || '');
  const [saving, setSaving] = useState(false);
  const submit = async (event) => {
    event.preventDefault();
    if (!credential.trim()) return;
    setSaving(true);
    try { await onSave({ account, credential, baseUrl: baseUrl.trim() }); }
    finally { setSaving(false); }
  };
  return <div className="modal-backdrop" onClick={onClose}><form className="modal compact-modal" onSubmit={submit} onClick={(event) => event.stopPropagation()}><div className="modal-head"><div><h2>更新 {account.name}</h2></div></div>{(provider?.adapter === 'wlb' || provider?.adapter === 'zai' || provider?.adapter === 'generic') && <label className="field"><span>接口 Base URL</span><input value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} /></label>}<label className="field"><span>{'新 API Token'} <small>原凭据不会被读取或显示</small></span><div className="input-with-icon"><KeyRound size={15} /><input autoFocus type="password" required value={credential} onChange={(event) => setCredential(event.target.value)} placeholder="输入后覆盖旧凭据" /></div></label><div className="adapter-note"><ShieldCheck size={15} /><span>保存后由 Windows DPAPI 加密，并立即检查一次该账号的额度。</span></div><div className="modal-actions"><button type="button" className="outline-button" onClick={onClose}>取消</button><button className="primary-button" disabled={saving || !credential.trim()}>{saving ? '正在验证' : '保存并检查'}</button></div></form></div>;
}

function AccountEditModal({ account, provider, onClose, onSave }) {
  const [name, setName] = useState(account.name || '');
  const [identity, setIdentity] = useState(account.identity || '');
  const [tags, setTags] = useState((account.tags || []).join(', '));
  const [endpoint, setEndpoint] = useState(account.endpoint || defaultEndpoint(provider));
  const [credential, setCredential] = useState('');
  const [selected, setSelected] = useState(account.windowKeys?.length ? account.windowKeys : (account.windows || []).map((item) => item.key));
  const [saving, setSaving] = useState(false);
  const availableWindows = providerWindowKeys(provider);
  const toggle = (key) => setSelected((old) => old.includes(key) ? old.filter((item) => item !== key) : [...old, key]);
  const submit = async (event) => {
    event.preventDefault();
    if (!name.trim() || !selected.length) return;
    setSaving(true);
    try {
      await onSave({ account, name: name.trim(), identity: identity.trim(), tags: tags.split(',').map((tag) => tag.trim()).filter(Boolean), endpoint: endpoint.trim(), windowKeys: selected, credential: credential.trim() });
    } finally { setSaving(false); }
  };
  return <div className="modal-backdrop" onClick={onClose}><form className="modal" onSubmit={submit} onClick={(event) => event.stopPropagation()}><div className="modal-head"><div><h2>编辑 {account.name}</h2></div></div><div className="form-grid"><label className="field"><span>账号名</span><input required value={name} onChange={(event) => setName(event.target.value)} /></label><label className="field"><span>标识</span><input value={identity} onChange={(event) => setIdentity(event.target.value)} placeholder="邮箱、用户名或币种" /></label></div><label className="field"><span>标签 <small>用逗号分隔</small></span><div className="input-with-icon"><Tag size={15} /><input value={tags} onChange={(event) => setTags(event.target.value)} /></div></label><div className="form-grid"><label className="field"><span>接口 Base URL</span><input value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} /></label><label className="field"><span>额度接口路径</span><input required value={endpoint} onChange={(event) => setEndpoint(event.target.value)} /></label></div><div className="field"><span>额度窗口 <small>取消选择后不会在该账号显示</small></span><div className="window-choice">{availableWindows.map((key) => <button type="button" key={key} className={`window-choice-item ${selected.includes(key) ? 'selected' : ''}`} onClick={() => toggle(key)}><span>{selected.includes(key) ? <Check size={14} /> : <span className="empty-check" />}</span>{windowCatalog[key]?.label || key}</button>)}</div></div><label className="field"><span>{'新 API Token'} <small>留空则保留原凭据</small></span><div className="input-with-icon"><KeyRound size={15} /><input type="password" value={credential} onChange={(event) => setCredential(event.target.value)} placeholder="需要更换时再输入" /></div></label><div className="adapter-note"><ShieldCheck size={15} /><span>保存后会立即重新测试该账号，原凭据不会被读取或显示。</span></div><div className="modal-actions"><button type="button" className="outline-button" onClick={onClose}>取消</button><button className="primary-button" disabled={saving || !selected.length}><Pencil size={15} /> {saving ? '正在保存并测试' : '保存并测试'}</button></div></form></div>;
}

function ProviderModal({ provider, onClose, onSave }) {
  const existing = provider || {};
  const config = existing.requestConfig || {};
  const [name, setName] = useState(existing.name || '');
  const [domain, setDomain] = useState(existing.domain || '');
  const [baseUrl, setBaseUrl] = useState(existing.baseUrl || defaultBaseUrl(provider));
  const [logo, setLogo] = useState(existing.logo || '');
  const [endpoint, setEndpoint] = useState(config.endpoint || adapterDefinitions[existing.adapter]?.endpoint || '/v1/usage');
  const [auth, setAuth] = useState(config.auth || adapterDefinitions[existing.adapter]?.auth || 'bearer');
  const [script, setScript] = useState(config.script || '');
  const [collectionMode, setCollectionMode] = useState(config.collectionMode || 'auto');
  const [listPath, setListPath] = useState(config.listPath || '');
  const [windowField, setWindowField] = useState(config.windowField || 'window');
  const [defaultWindow, setDefaultWindow] = useState(config.defaultWindow || 'weekly');
  const [windowMapText, setWindowMapText] = useState(Object.entries(config.windowMap || { '5h': 'five_hour', '7d': 'weekly', month: 'monthly' }).map(([key, value]) => `${key}=${value}`).join('\n'));
  const [totalPath, setTotalPath] = useState(config.totalPath || 'limit');
  const [remainingPath, setRemainingPath] = useState(config.remainingPath || 'remaining');
  const [usedPath, setUsedPath] = useState(config.usedPath || 'used');
  const [percentagePath, setPercentagePath] = useState(config.percentagePath || 'percentage');
  const [percentageMode, setPercentageMode] = useState(config.percentageMode || 'used');
  const [availablePath, setAvailablePath] = useState(config.availablePath || '');
  const [unit, setUnit] = useState(config.unit || '%');
  const [resetPath, setResetPath] = useState(config.resetPath || 'resetAt|resetTime|nextResetTime');
  const isGeneric = existing.adapter === 'generic' || !provider;
  const readLogo = (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setLogo(String(reader.result));
    reader.readAsDataURL(file);
  };
  const submit = (event) => {
    event.preventDefault();
    const windowMap = Object.fromEntries(windowMapText.split('\n').map((line) => line.trim()).filter((line) => line.includes('=')).map((line) => { const [source, target] = line.split('=').map((item) => item.trim()); return [source.toLowerCase(), target]; }));
    onSave({ id: provider?.id, name: name || '新厂商', domain: domain || existing.domain || '', adapter: provider?.adapter || 'generic', logo, baseUrl: baseUrl || (domain ? `https://${domain}` : ''), requestConfig: { ...config, endpoint, auth, script, collectionMode, listPath, windowField, defaultWindow, windowMap, totalPath, remainingPath, usedPath, percentagePath, resetPath } });
  };
  return <div className="modal-backdrop" onClick={onClose}><form className="modal provider-modal" onSubmit={submit} onClick={(event) => event.stopPropagation()}><div className="modal-head"><div><h2>{provider ? '编辑厂商' : '新增厂商'}</h2></div></div><div className="logo-upload">{logo ? <span className="upload-preview"><img src={logo} alt="Logo 预览" /></span> : <span className="upload-mark"><UploadCloud size={19} /></span>}<div><b>{logo ? 'Logo 已准备好' : '上传厂商 Logo'}</b><small>PNG / SVG / WebP，建议 64 × 64</small></div><label className="outline-button file-button"><UploadCloud size={13} /> {logo ? '更换' : '选择文件'}<input type="file" accept="image/png,image/svg+xml,image/webp" onChange={readLogo} /></label></div><div className="form-grid"><label className="field"><span>厂商名称</span><input required value={name} onChange={(event) => setName(event.target.value)} placeholder="例如：Acme Coding" /></label><label className="field"><span>接口 Base URL</span><input required value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder="https://api.example.com" /></label></div><div className="form-grid"><label className="field"><span>默认额度接口</span><input required value={endpoint} onChange={(event) => setEndpoint(event.target.value)} placeholder="/v1/usage 或完整 URL" /></label><label className="field"><span>认证方式</span><select value={auth} onChange={(event) => setAuth(event.target.value)}><option value="bearer">Bearer Token</option><option value="token">原始 Token</option><option value="cookie">Cookie</option></select></label></div><label className="field"><span>高级适配脚本 <small>可覆盖内置请求和响应解析，返回 request + extractor</small></span><textarea value={script} onChange={(event) => setScript(event.target.value)} placeholder="({ request: { url: '{{baseUrl}}/v1/usage', method: 'GET', headers: { Authorization: 'Bearer {{apiKey}}' } }, extractor(response) { return { key: 'weekly', remaining: 50, total: 100, reset_at: response?.rate_limits?.[0]?.reset_at, unit: '%' }; } })" /></label>{isGeneric && <div className="adapter-config"><span className="eyebrow">响应字段映射</span><div className="form-grid"><label className="field"><span>数据路径</span><input value={listPath} onChange={(event) => setListPath(event.target.value)} placeholder="data.limits 或 data.quota" /></label><label className="field"><span>数据形态</span><select value={collectionMode} onChange={(event) => setCollectionMode(event.target.value)}><option value="auto">自动判断</option><option value="single">单个对象</option><option value="array">数组</option><option value="object-entries">对象键作为窗口</option></select></label></div><div className="form-grid"><label className="field"><span>窗口字段</span><input value={windowField} onChange={(event) => setWindowField(event.target.value)} placeholder="window / name / type" /></label><label className="field"><span>默认窗口</span><select value={defaultWindow} onChange={(event) => setDefaultWindow(event.target.value)}><option value="five_hour">5 小时</option><option value="daily">1 天</option><option value="weekly">7 天</option><option value="monthly">1个月</option><option value="balance">余额</option></select></label></div><label className="field"><span>窗口值映射</span><textarea value={windowMapText} onChange={(event) => setWindowMapText(event.target.value)} /></label><div className="form-grid mapping-grid"><label className="field"><span>总量路径</span><input value={totalPath} onChange={(event) => setTotalPath(event.target.value)} /></label><label className="field"><span>剩余路径</span><input value={remainingPath} onChange={(event) => setRemainingPath(event.target.value)} /></label><label className="field"><span>已用路径</span><input value={usedPath} onChange={(event) => setUsedPath(event.target.value)} /></label><label className="field"><span>百分比路径</span><input value={percentagePath} onChange={(event) => setPercentagePath(event.target.value)} /></label></div><label className="field"><span>刷新时间路径</span><input value={resetPath} onChange={(event) => setResetPath(event.target.value)} /></label></div>}<div className="adapter-note"><Sparkles size={15} /><span>脚本适配器支持复杂认证、请求方法、请求头、请求体和任意响应提取逻辑。</span></div><div className="modal-actions"><button type="button" className="outline-button" onClick={onClose}>取消</button><button className="primary-button" type="submit"><Pencil size={15} /> {provider ? '保存厂商' : '新增厂商'}</button></div></form></div>;
}

function AccountModalV2({ providers, onClose, onSave, onTestDraft, embedded = false, onBack, fixedProviderId = null }) {
  // CLI 官方订阅不走此表单（与「导入本机 CLI 登录」避免两套入口打架），只列 API / 中转类厂商；
  // 从磁贴列表进入时厂商已选定（fixedProviderId）：表单里不再提供厂商切换，标题就是厂商名
  const selectableProviders = providers.filter((item) => !isCliProvider(item));
  // kimi-subscription 是 CLI 订阅渠道（不出现在厂商下拉里），但磁贴的「API Key 登录」固定进入它的表单
  const fixedProvider = fixedProviderId ? providers.find((item) => item.id === fixedProviderId) : null;
  const [providerId, setProviderId] = useState(fixedProvider?.id || selectableProviders[0]?.id || '');
  const [name, setName] = useState('');
  const [identity, setIdentity] = useState('');
  const [tags, setTags] = useState('');
  const [credential, setCredential] = useState('');
  const [endpoint, setEndpoint] = useState(() => defaultEndpoint(fixedProvider || selectableProviders[0]));
  const [selected, setSelected] = useState(() => {
    const initial = fixedProvider || selectableProviders[0];
    return initial ? providerFormWindows(initial) : [];
  });
  const [variableValues, setVariableValues] = useState(() => defaultVariableValues(fixedProvider || selectableProviders[0]));
  const [timeoutSeconds, setTimeoutSeconds] = useState('15');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const [connectUsageAfterSave, setConnectUsageAfterSave] = useState(false);
  const provider = providers.find((item) => item.id === providerId);
  // Kimi API Key 模式：凭据就是 API Key（必填），额度窗口只有 5 小时 / 7 天
  const kimiKeyMode = isKimiApiKeyProvider(provider);
  const availableWindows = providerFormWindows(provider);
  const variableDefinitions = providerVariableDefinitions(provider);
  const credentialRequired = kimiKeyMode || (provider?.requestConfig?.adapterMode === 'script' ? false : provider?.requestConfig?.auth !== 'none');
  const missingRequiredVariables = variableDefinitions.some((item) => providerVariableRequired(provider, item) && !String(variableValues[item.key] ?? '').trim());
  // Z.ai / Codex 这类免额外操作的厂商：保存时自动连接官方用量，表单里不出开关
  const usageCopy = providerUsageCopy(provider);
  const usageConnectVisible = Boolean(usageCopy?.saveAction) && Boolean(window.quotaDesk?.connectProviderUsage);
  useEffect(() => { if (!PROVIDER_USAGE_COPY[providerId]?.saveAction) setConnectUsageAfterSave(false); }, [providerId]);
  const toggle = (key) => setSelected((old) => old.includes(key) ? old.filter((item) => item !== key) : [...old, key]);
  const accountEndpoint = provider?.requestConfig?.adapterMode === 'script' ? String(variableValues.endpoint || provider.requestConfig.endpoint || '') : endpoint.trim();
  // 草稿连通性测试：不保存账号与凭据，直接用当前表单值查一次
  const runTest = async () => {
    if ((credentialRequired && !credential.trim()) || missingRequiredVariables || !selected.length || !accountEndpoint) return;
    setTesting(true);
    setTestResult(null);
    try {
      const { publicVariables, secretVariables } = splitVariableValues(provider, variableValues);
      setTestResult(await onTestDraft({ account: { endpoint: accountEndpoint, variables: publicVariables, windowKeys: selected, timeoutSeconds: clampAccountTimeout(timeoutSeconds) }, providerId, credential: credential.trim(), secretVariables }));
    } finally { setTesting(false); }
  };
  const submit = async (event) => {
    event.preventDefault();
    if ((credentialRequired && !credential.trim()) || missingRequiredVariables || !selected.length || !accountEndpoint) return;
    setSaving(true);
    const { publicVariables, secretVariables } = splitVariableValues(provider, variableValues);
    // Z.ai / Codex 这类无额外操作的厂商保存时自动连接官方用量（不出开关、不设 saveAction）；
    // 有 saveAction 的（DeepSeek/MiniMax 需登录）仍按用户勾选
    const autoConnect = Boolean(usageCopy && !usageCopy.saveAction);
    try { await onSave({ providerId, name: name.trim() || provider?.name || '新账号', identity: identity.trim(), tags: tags.split(',').map((tag) => tag.trim()).filter(Boolean), windowKeys: selected, credential: credential.trim(), endpoint: accountEndpoint, timeoutSeconds: clampAccountTimeout(timeoutSeconds), variables: publicVariables, secretVariables, connectUsageAfterSave: (autoConnect || (usageConnectVisible && connectUsageAfterSave)) }); }
    finally { setSaving(false); }
  };
  const formFields = <>{!fixedProvider && <label className="field"><span>厂商</span><select value={providerId} onChange={(event) => { const next = selectableProviders.find((item) => item.id === event.target.value); setProviderId(event.target.value); setEndpoint(defaultEndpoint(next)); setSelected(providerWindowKeys(next)); setVariableValues(defaultVariableValues(next)); }}>{selectableProviders.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label>}<div className="form-grid"><label className="field"><span>账号名</span><input value={name} onChange={(event) => setName(event.target.value)} placeholder={provider?.name || '账号名称'} /></label><label className="field"><span>标识</span><input value={identity} onChange={(event) => setIdentity(event.target.value)} placeholder="邮箱、用户名或币种" /></label></div><label className="field"><span>标签 <small>用逗号分隔，可留空</small></span><input value={tags} onChange={(event) => setTags(event.target.value)} placeholder="可留空，多个用逗号分隔" /></label>{!kimiKeyMode && !['script', 'grok', 'grokbot', 'mimo'].includes(provider?.requestConfig?.adapterMode) && <label className="field"><span>详细额度接口路径</span><input required value={endpoint} onChange={(event) => setEndpoint(event.target.value)} placeholder="https://api.example.com/v1/usage" /></label>}<div className="form-grid"><label className="field"><span>请求超时（秒）<small>5–120，默认 15；跨境或代理网络可调大</small></span><input type="number" min="5" max="120" value={timeoutSeconds} onChange={(event) => setTimeoutSeconds(event.target.value)} /></label></div><div className="field"><span>额度窗口</span><div className="window-choice">{availableWindows.map((key) => <button type="button" key={key} className={`window-choice-item ${selected.includes(key) ? 'selected' : ''}`} onClick={() => toggle(key)}><span>{selected.includes(key) ? <Check size={14} /> : <span className="empty-check" />}</span>{windowCatalog[key]?.label || key}</button>)}</div></div>{variableDefinitions.length > 0 && <div className="adapter-config account-variables"><span className="eyebrow">厂商变量</span><div className="form-grid">{variableDefinitions.map((item) => <label className="field" key={item.key}><span>{item.label || item.key}{item.required && <small> 必填</small>}</span><input type={item.secret ? 'password' : 'text'} required={item.required} value={variableValues[item.key] ?? ''} onChange={(event) => setVariableValues((old) => ({ ...old, [item.key]: event.target.value }))} placeholder={item.defaultValue || item.key} /></label>)}</div></div>}{!['script', 'grok', 'grokbot', 'mimo'].includes(provider?.requestConfig?.adapterMode) && <label className="field"><span>{kimiKeyMode ? 'API Key' : credentialRequired ? 'API Token' : '凭据（可选）'}</span><input type="password" required={credentialRequired} value={credential} onChange={(event) => setCredential(event.target.value)} placeholder={kimiKeyMode ? 'API Key 只会加密保存在本机' : credentialRequired ? '凭据只会加密保存在本机' : '此接口无需凭据'} /></label>}{kimiKeyMode && <div className="adapter-note"><AlertCircle size={15} /><span>使用 API Key 登录无法获取到月额度（仅 5 小时 / 7 天窗口）；如需月订阅额度，可在添加后于「设置 → 账号与凭据」中编辑该账号并扫码登录（需与 API Key 为同一账号）。</span></div>}{testResult && <div className={`draft-test-result ${testResult.ok ? 'ok' : 'fail'}`}><span>{testResult.ok ? '测试通过' : '测试失败'} · {testResult.message}</span></div>}</>;
  const canRun = !((credentialRequired && !credential.trim()) || missingRequiredVariables || !selected.length || !accountEndpoint);
  const canSave = !(saving || (credentialRequired && !credential.trim()) || missingRequiredVariables || !selected.length || !accountEndpoint);
  const usageConnectOption = usageConnectVisible && usageCopy
    ? <label className="setting-toggle provider-login-option"><span><b>官方账号用量 <small>可选</small></b><small>{usageCopy.editHint}</small></span><input type="checkbox" checked={connectUsageAfterSave} onChange={(event) => setConnectUsageAfterSave(event.target.checked)} /><i /></label>
    : null;
  const actions = (onCancel) => <div className="modal-actions"><button type="button" className="outline-button" onClick={onCancel}>{embedded ? '返回' : '取消'}</button><button type="button" className="outline-button" disabled={testing || !canRun} onClick={runTest}>{testing ? '测试中…' : '测试'}</button><button className="primary-button" type="submit" form={embedded ? 'custom-account-form' : undefined} disabled={!canSave}>{saving ? '正在保存' : (usageCopy?.saveAction ? (connectUsageAfterSave ? usageCopy.saveAction : '保存') : usageCopy ? '保存并连接' : '保存')}</button></div>;
  // 嵌入模式（磁贴列表点进来的厂商表单）：表单区域滚动，标题与操作条固定，窗口尺寸与磁贴页一致；
  // 厂商已选定——标题直接显示厂商名，表单内不能再换厂商
  if (embedded) return <>
    <div className="modal-head"><div><h2>添加 {provider?.name || '账号'}<TitleHelp>{kimiKeyMode ? 'Kimi API Key 登录：Key 由 Windows 加密保存在本机，额度来自 Kimi 用量接口（5 小时 / 7 天，无月订阅额度）；之后可在设置中编辑该账号扫码登录补全订阅额度（需同一账号）。' : `${provider?.legalName || provider?.name || 'API / 中转接口'}：手动填写额度地址与凭据，凭据只加密保存在本机。如需换厂商，返回磁贴列表重选。`}</TitleHelp></h2></div></div>
    <form id="custom-account-form" className="custom-account-scroll" onSubmit={submit}>{formFields}{usageConnectOption}</form>
    {actions(onBack || onClose)}
  </>;
  return <div className="modal-backdrop" onClick={onClose}><form className="modal" onSubmit={submit} onClick={(event) => event.stopPropagation()}><div className="modal-head"><div><h2>{fixedProvider ? `添加 ${provider?.name || '账号'}` : '连接一个账号'}</h2></div></div>{formFields}{usageConnectOption}{actions(onClose)}</form></div>;
}

// DeepSeek 的 API Key 余额巡检与官方账号历史是可独立启停的两条连接。
// 官方登录令牌只在主进程中处理；renderer 只接收连接状态和聚合后的用量。
// Z.ai / Codex 这类免额外操作的厂商（API Key / CLI 快照即可读用量）不出连接卡片：
// 账号创建时已自动连接，详情页直接显示用量，编辑界面无需单独开关。
function ProviderUsageConnectionCard({ account, provider, onState }) {
  const bridge = window.quotaDesk;
  const [connection, setConnection] = useState(account.usageConnection || null);
  const [busy, setBusy] = useState('');
  const [feedback, setFeedback] = useState(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  useEffect(() => setConnection(account.usageConnection || null), [account.id, account.usageConnection]);
  useEffect(() => {
    if (!confirmDisconnect) return undefined;
    const timer = setTimeout(() => setConfirmDisconnect(false), 4000);
    return () => clearTimeout(timer);
  }, [confirmDisconnect]);
  const copy = providerUsageCopy(provider);
  if (!copy || !copy.saveAction) return null;
  const supported = providerUsageSupported({ ...account, usageConnection: connection }, provider);
  const status = providerUsageStatus({ usageConnection: connection });
  const applyResultState = (state) => {
    if (!state) return;
    const updated = (state.accounts || []).find((item) => item.id === account.id);
    if (updated) setConnection(updated.usageConnection || null);
    onState?.(state);
  };
  const connect = async () => {
    setBusy('connect');
    setFeedback(null);
    try {
      const result = await bridge.connectProviderUsage(account.id);
      if (result?.cancelled) { setFeedback({ ok: false, message: '未完成登录，连接状态没有变化' }); return; }
      setConnection(result?.connection || { provider: provider.id, status: 'connected' });
      applyResultState(result?.state);
      setFeedback({ ok: true, message: copy.connectedToast });
    } catch (connectError) { setFeedback({ ok: false, message: connectError?.message || '连接失败' }); }
    finally { setBusy(''); }
  };
  const refresh = async () => {
    setBusy('refresh');
    setFeedback(null);
    try {
      const result = await bridge.getProviderUsage(account.id, { days: 180, force: true });
      const hasHistory = providerUsageHasMetric(result, 'cost') || providerUsageHasMetric(result, 'tokens');
      const rangeCost = result?.summary?.rangeCost ?? result?.summary?.knownRangeCost;
      const rangeTokens = result?.summary?.rangeTokens ?? result?.summary?.knownRangeTokens;
      const metricText = providerUsageHasNumber(rangeCost) ? ` · ${formatProviderUsageCost(rangeCost, result.currency)}` : (providerUsageHasNumber(rangeTokens) ? ` · ${formatProviderUsageSummaryTokens(rangeTokens)} Token` : '');
      setFeedback({ ok: true, message: hasHistory ? `已读取最近 ${result.days.length} 天${metricText}` : '已连接，厂商暂未返回历史用量' });
      setConnection((old) => ({ ...(old || {}), provider: provider.id, status: 'connected', checkedAt: new Date().toISOString() }));
    } catch (refreshError) {
      const message = refreshError?.message || '刷新失败';
      if (/AUTH_|登录已失效|尚未连接|重新连接|已过期/.test(message)) setConnection((old) => ({ ...(old || {}), provider: provider.id, status: 'reauth_required', lastError: message }));
      setFeedback({ ok: false, message });
    } finally { setBusy(''); }
  };
  const disconnect = async () => {
    setConfirmDisconnect(false);
    setBusy('disconnect');
    setFeedback(null);
    try {
      const result = await bridge.disconnectProviderUsage(account.id);
      setConnection(null);
      applyResultState(result?.state);
      setFeedback({ ok: true, message: '已断开官方账号；API Key 余额巡检不受影响' });
    } catch (disconnectError) { setFeedback({ ok: false, message: disconnectError?.message || '断开失败' }); }
    finally { setBusy(''); }
  };
  const requestDisconnect = () => {
    if (confirmDisconnect) disconnect();
    else setConfirmDisconnect(true);
  };
  const statusCopy = !supported
    ? { label: '当前版本不可用', detail: '桌面后端未提供官方账号用量能力', tone: 'muted' }
    : status === 'connected'
      ? { label: '已连接', detail: connection?.checkedAt ? formatChecked(connection.checkedAt) : copy.connectedDetail, tone: 'connected' }
      : status === 'reauth_required'
        ? { label: copy.reauthLabel, detail: connection?.lastError || copy.reauthDetail, tone: 'reauth' }
        : { label: '未连接', detail: '可选增强，不影响现有 API Key 余额巡检', tone: 'muted' };
  return <div className="provider-connection-card">
    <div className="provider-connection-copy"><span className="provider-connection-icon"><Globe size={15} /></span><div><b>服务端用量 <em>可选</em></b><small>{copy.connectHint}</small></div></div>
    <div className={`provider-connection-status ${statusCopy.tone}`}><i /><span><b>{statusCopy.label}</b><small>{statusCopy.detail}</small></span></div>
    {supported && <div className="provider-connection-actions">
      {status === 'connected' ? <>
        <button type="button" className="outline-button" disabled={Boolean(busy)} onClick={refresh}><RefreshCw size={12} className={busy === 'refresh' ? 'spinning' : ''} />{busy === 'refresh' ? '刷新中…' : '刷新'}</button>
        <button type="button" className={`text-button disconnect ${confirmDisconnect ? 'confirming' : ''}`} disabled={Boolean(busy)} title={confirmDisconnect ? '再次点击确认清除官方登录会话' : copy.disconnectTitle} onClick={requestDisconnect}><Power size={12} />{busy === 'disconnect' ? '断开中…' : (confirmDisconnect ? '确认断开' : '断开')}</button>
      </> : <>
        <button type="button" className="primary-button" disabled={Boolean(busy)} onClick={connect}><Globe size={12} />{busy === 'connect' ? copy.connecting : (status === 'reauth_required' ? '重新连接' : copy.connectAction)}</button>
        {status === 'reauth_required' && <button type="button" className={`text-button disconnect ${confirmDisconnect ? 'confirming' : ''}`} disabled={Boolean(busy)} title={confirmDisconnect ? '再次点击确认清除官方登录会话' : copy.disconnectTitle} onClick={requestDisconnect}><Power size={12} />{confirmDisconnect ? '确认断开' : '断开'}</button>}
      </>}
    </div>}
    {feedback && <div className={`provider-connection-feedback ${feedback.ok ? 'ok' : 'fail'}`}>{feedback.ok ? <Check size={12} /> : <AlertCircle size={12} />}<span>{feedback.message}</span></div>}
  </div>;
}

function AccountEditModalV2({ account, provider, onClose, onSave, onTestDraft, onProviderUsageState, onScanLogin = null, onReloginCli = null }) {
  const [name, setName] = useState(account.name || '');
  const [identity, setIdentity] = useState(account.identity || '');
  const [tags, setTags] = useState((account.tags || []).join(', '));
  const [endpoint, setEndpoint] = useState(account.endpoint || defaultEndpoint(provider));
  const [timeoutSeconds, setTimeoutSeconds] = useState(account.timeoutSeconds ? String(account.timeoutSeconds) : '');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const [saveError, setSaveError] = useState(null);
  // 新凭据 / 新 API Key：留空保留原值；填了值就视为要更换，保存前需确认
  const [credential, setCredential] = useState('');
  const [keyConfirmed, setKeyConfirmed] = useState(false);
  const variableDefinitions = providerVariableDefinitions(provider);
  const [variableValues, setVariableValues] = useState(() => Object.fromEntries(variableDefinitions.map((item) => [item.key, item.secret ? '' : (account.variables?.[item.key] ?? item.defaultValue ?? '')])));
  const [selected, setSelected] = useState(account.windowKeys?.length ? account.windowKeys : (account.windows || []).map((item) => item.key));
  const availableWindows = isKimiApiKeyAccount(provider, account) ? KIMI_API_KEY_WINDOWS : providerWindowKeys(provider);
  const toggle = (key) => setSelected((old) => old.includes(key) ? old.filter((item) => item !== key) : [...old, key]);
  // CLI 官方订阅的额度接口由专属适配器决定，账号上没有可编辑的接口路径与凭据
  const cliProvider = isCliProvider(provider);
  // Kimi API Key 账号（无扫码快照）：可扫码登录升级为订阅模式，API Key 保留用于 cc-switch 导入去重
  const kimiKeyAccount = isKimiApiKeyAccount(provider, account);
  const accountEndpoint = cliProvider ? (account.endpoint || '') : provider?.requestConfig?.adapterMode === 'script' ? String(variableValues.endpoint || provider.requestConfig.endpoint || '') : endpoint.trim();
  // 是否改了 API Key / 凭据：密钥类字段初始化为空（留空保留原值），只要填了内容就是要更换
  const keyChanged = Boolean(String(credential || '').trim())
    || variableDefinitions.some((item) => item.secret && String(variableValues[item.key] ?? '').trim());
  // 与 isCliProvider 同一套适配模式解析：requestConfig.adapterMode 优先，回落 provider.adapter
  const adapterMode = provider?.requestConfig?.adapterMode || provider?.adapter;
  // 可更换的凭据字段：script 模式的密钥走上面的 apiKey 变量；CLI 快照类（含 Antigravity，
  // 它从 Windows 凭据管理器取登录态）与 mimo 的 Cookie 快照都不读 account.credential，
  // 不出字段；Kimi API Key 账号（无扫码快照）的 Key 就存在 credential 里，可以改
  const credentialEditable = kimiKeyAccount
    || (!cliProvider && !['script', 'grok', 'grokbot', 'mimo', 'antigravity'].includes(adapterMode));
  // Antigravity 无快照的历史/镜像账号：登录态来自本机 Antigravity 桌面版，单独给一条说明
  const antigravityManaged = adapterMode === 'antigravity' && account.cliAuthSource !== 'snapshot';
  // 表单草稿连通性测试：不保存任何修改；留空的凭据/密钥由主进程回退到已存值
  const runTest = async () => {
    if (!name.trim() || (!cliProvider && !accountEndpoint) || !selected.length) return;
    setTesting(true);
    setTestResult(null);
    try {
      const { publicVariables, secretVariables } = splitVariableValues(provider, variableValues);
      setTestResult(await onTestDraft({ accountId: account.id, account: { ...account, endpoint: accountEndpoint, variables: publicVariables, windowKeys: selected, timeoutSeconds: clampAccountTimeout(timeoutSeconds) }, providerId: provider?.id, credential: credential.trim(), secretVariables }));
    } finally { setTesting(false); }
  };
  const submit = async (event) => { event.preventDefault(); if (!name.trim() || (!cliProvider && !accountEndpoint) || !selected.length) return; if (keyChanged && !keyConfirmed) return; const { publicVariables, secretVariables } = splitVariableValues(provider, variableValues); setSaving(true); setSaveError(null); try { await onSave({ account, name: name.trim(), identity: identity.trim(), tags: tags.split(',').map((tag) => tag.trim()).filter(Boolean), endpoint: accountEndpoint, windowKeys: selected, timeoutSeconds: clampAccountTimeout(timeoutSeconds), variables: publicVariables, secretVariables, credential: credential.trim() }); } catch (error) { setSaveError(error?.message || '保存失败，请稍后重试'); } finally { setSaving(false); } };
  return <div className="modal-backdrop" onClick={onClose}><form className="modal" onSubmit={submit} onClick={(event) => event.stopPropagation()}><div className="modal-head"><div><h2>编辑 {account.name}</h2></div></div><div className="form-grid"><label className="field"><span>账号名</span><input required value={name} onChange={(event) => setName(event.target.value)} /></label><label className="field"><span>标识</span><input value={identity} onChange={(event) => setIdentity(event.target.value)} /></label></div><label className="field"><span>标签 <small>用逗号分隔，可留空</small></span><input value={tags} onChange={(event) => setTags(event.target.value)} /></label>{!['script', 'grok', 'grokbot', 'mimo'].includes(provider?.requestConfig?.adapterMode) && !cliProvider && <label className="field"><span>详细额度接口路径</span><input required value={endpoint} onChange={(event) => setEndpoint(event.target.value)} /></label>}<div className="form-grid"><label className="field"><span>请求超时（秒）<small>5–120，默认 15；跨境或代理网络可调大</small></span><input type="number" min="5" max="120" value={timeoutSeconds} onChange={(event) => setTimeoutSeconds(event.target.value)} placeholder="15" /></label></div><div className="field"><span>额度窗口</span><div className="window-choice">{availableWindows.map((key) => <button type="button" key={key} className={`window-choice-item ${selected.includes(key) ? 'selected' : ''}`} onClick={() => toggle(key)}><span>{selected.includes(key) ? <Check size={14} /> : <span className="empty-check" />}</span>{windowCatalog[key]?.label || key}</button>)}</div></div>{account.cliAuthSource === 'snapshot' && <div className="adapter-note"><ShieldCheck size={15} /><span>{cliProvider && (provider?.requestConfig?.adapterMode === 'kimi' || provider?.adapter === 'kimi') ? '该账号使用扫码导入的 Kimi 订阅登录快照：令牌由本应用自动续期；若登录在官方侧失效，请重新扫码「导入订阅登录」。' : cliProvider && (provider?.requestConfig?.adapterMode === 'copilot' || provider?.adapter === 'copilot') ? '该账号使用设备码授权的 GitHub 登录快照：令牌长期有效、无需续期；若授权被吊销或已改密，请重新「导入订阅登录」完成设备码授权。' : cliProvider && (provider?.requestConfig?.adapterMode === 'claude' || provider?.adapter === 'claude') ? '该账号使用导入的 Claude 登录快照：令牌由本应用自动续期；本机 Claude Code 登录同一账号时会自动跟随其凭据。Claude 官方登录不支持多设备同时保活——在其它设备登录同一账号会轮换掉这里的凭据，届时请在本机重新登录该账号后点击「重新导入本机登录」。' : '该账号使用独立的登录快照：令牌由本应用自动续期，不依赖本机 CLI 当前激活的 profile；若登录在官方侧失效，请重新登录后再次「导入订阅登录」。'}</span></div>}{account.cliAuthSource === 'snapshot' && ['claude', 'codex', 'gemini', 'antigravity', 'grok', 'grokbot'].includes(provider?.requestConfig?.adapterMode || provider?.adapter) && onReloginCli && <div className="kimi-upgrade-card"><div className="adapter-note"><RefreshCw size={15} /><span>{adapterMode === 'antigravity' ? '手动替换底层凭据：可重新导入本机桌面版登录，或通过 agy CLI 独立登录 Google 账号覆盖快照（不影响桌面版当前账号）。' : '手动替换底层凭据：在本机 CLI 重新登录该账号后，点击右侧按钮把最新登录回写进快照（身份指纹随之一并更新）。'}</span></div><button type="button" className="outline-button kimi-upgrade-button" onClick={onReloginCli}><RefreshCw size={13} /> {adapterMode === 'antigravity' ? '重新登录 / 导入' : '重新导入本机登录'}</button></div>}{kimiKeyAccount && onScanLogin && <div className="kimi-upgrade-card"><div className="adapter-note"><QrCode size={15} /><span>该账号当前使用 API Key 查询额度，无法获取月订阅额度。可扫码登录切换为订阅模式（5 小时 / 7 天 / 月）；<b>请确保扫码账号与 API Key 属于同一用户，否则额度数据可能错乱</b>。扫码后 API Key 会保留（便于 cc-switch 导入时去重）。</span></div><button type="button" className="outline-button kimi-upgrade-button" onClick={onScanLogin}><QrCode size={13} /> 扫码登录</button></div>}{variableDefinitions.length > 0 && <div className="adapter-config account-variables"><span className="eyebrow">厂商变量</span><div className="form-grid">{variableDefinitions.map((item) => <label className="field" key={item.key}><span>{item.label || item.key}{item.secret && <small> 留空保留原值</small>}</span><input type={item.secret ? 'password' : 'text'} required={item.required && !item.secret} value={variableValues[item.key] ?? ''} onChange={(event) => { const value = event.target.value; setVariableValues((old) => ({ ...old, [item.key]: value })); if (item.secret) setKeyConfirmed(false); }} placeholder={item.secret ? '未修改' : (item.defaultValue || item.key)} /></label>)}</div></div>}{credentialEditable && <label className="field"><span>{kimiKeyAccount ? 'API Key' : '凭据 / API Token'} <small>留空保留原值</small></span><div className="input-with-icon"><KeyRound size={15} /><input type="password" value={credential} onChange={(event) => { setCredential(event.target.value); setKeyConfirmed(false); }} placeholder="需要更换时再输入" /></div></label>}{antigravityManaged && <div className="adapter-note"><ShieldCheck size={15} /><span>该账号的登录态来自本机 Antigravity 桌面版（Windows 凭据管理器），没有可填写的 API Key；如登录已失效，请在 Antigravity 中重新登录。</span></div>}<ProviderUsageConnectionCard account={account} provider={provider} onState={onProviderUsageState} />{testResult && <div className={`draft-test-result ${testResult.ok ? 'ok' : 'fail'}`}><span>{testResult.ok ? '测试通过' : '测试失败'} · {testResult.message}</span></div>}{saveError && <div className="draft-test-result fail"><span>保存失败 · {saveError}</span></div>}{keyChanged && <div className="key-change-confirm"><div className="adapter-note key-change-note"><AlertCircle size={15} /><span>你修改了 API Key / 凭据：若新 Key 与原账号不属于同一个账号，该账号的额度与历史数据可能错乱。若确实换了账号，建议停用当前账号并另建新账号，而不是直接覆盖保存。</span></div><label className="key-change-check"><input type="checkbox" checked={keyConfirmed} onChange={(event) => setKeyConfirmed(event.target.checked)} />我已确认新 API Key 无误（属于同一账号），继续保存</label></div>}<div className="modal-actions"><button type="button" className="outline-button" onClick={onClose}>取消</button><button type="button" className="outline-button" disabled={testing || !name.trim() || (!cliProvider && !accountEndpoint) || !selected.length} onClick={runTest}>{testing ? '测试中…' : '测试'}</button><button className="primary-button" disabled={saving || !selected.length || (keyChanged && !keyConfirmed)}>{saving ? '正在保存' : '保存'}</button></div></form></div>;
}

function ProviderModalV2({ provider, onClose, onSave }) {
  const existing = provider || {};
  const config = existing.requestConfig || {};
  const initialLocalAnalysis = resolveProviderLocalAnalysis(provider);
  const builtinLocalAnalysis = builtinLocalAnalysisDefaults[existing.id] ? cloneLocalAnalysis(builtinLocalAnalysisDefaults[existing.id]) : null;
  // 专属适配厂商（Claude/Codex/Gemini/Kimi 订阅/Grok）：请求与解析内置，编辑时只保留名称/Logo/官网/浪费统计
  const cliAdapter = isCliProvider(existing);
  const [name, setName] = useState(existing.name || '');
  const [endpoint, setEndpoint] = useState(config.endpoint || adapterDefinitions[existing.adapter]?.endpoint || '/v1/usage');
  const [auth, setAuth] = useState(config.auth || adapterDefinitions[existing.adapter]?.auth || 'bearer');
  const [script, setScript] = useState(config.script || '');
  const [advancedEnabled, setAdvancedEnabled] = useState(config.adapterMode === 'script');
  const [credentialRequired, setCredentialRequired] = useState(config.adapterMode === 'script' ? false : config.credentialRequired !== false);
  const [variables, setVariables] = useState(() => providerVariableDefinitions(provider));
  const [method, setMethod] = useState(config.method || 'GET');
  const [authHeader, setAuthHeader] = useState(config.authHeader || 'Authorization');
  const [authPrefix, setAuthPrefix] = useState(config.authPrefix ?? (auth === 'bearer' ? 'Bearer ' : ''));
  const [authQuery, setAuthQuery] = useState(config.authQuery || 'api_key');
  const [headers, setHeaders] = useState(typeof config.headers === 'string' ? config.headers : JSON.stringify(config.headers || {}, null, 2));
  const [body, setBody] = useState(typeof config.body === 'string' ? config.body : JSON.stringify(config.body || {}, null, 2));
  const [listPath, setListPath] = useState(config.listPath || '');
  const [collectionMode, setCollectionMode] = useState(config.collectionMode || 'auto');
  const [windowField, setWindowField] = useState(config.windowField || 'window');
  const [defaultWindow, setDefaultWindow] = useState(config.defaultWindow || 'weekly');
  const [windowMapText, setWindowMapText] = useState(Object.entries(config.windowMap || { '5h': 'five_hour', '7d': 'weekly', month: 'monthly' }).map(([key, value]) => `${key}=${value}`).join('\n'));
  const [totalPath, setTotalPath] = useState(config.totalPath || 'limit');
  const [remainingPath, setRemainingPath] = useState(config.remainingPath || 'remaining');
  const [usedPath, setUsedPath] = useState(config.usedPath || 'used');
  const [percentagePath, setPercentagePath] = useState(config.percentagePath || 'percentage');
  const [percentageMode, setPercentageMode] = useState(config.percentageMode || 'used');
  const [availablePath, setAvailablePath] = useState(config.availablePath || '');
  const [unit, setUnit] = useState(config.unit || '%');
  const [resetPath, setResetPath] = useState(config.resetPath || 'resetAt|reset_at|resetTime|nextResetTime');
  const [responseRulesText, setResponseRulesText] = useState(Array.isArray(config.responseRules) ? JSON.stringify(config.responseRules, null, 2) : '');
  const [configError, setConfigError] = useState('');
  const [logo, setLogo] = useState(existing.logo || '');
  const [website, setWebsite] = useState(existing.website || '');
  const [localAnalysisEnabled, setLocalAnalysisEnabled] = useState(initialLocalAnalysis.enabled);
  const [modelRules, setModelRules] = useState(initialLocalAnalysis.modelRules);
  // 浪费统计窗口：null = 未手动设置，跟随额度窗口自动判定（Antigravity 等渠道还会并上
  // 账号实际出现的 7 天池，含动态特例池）；勾选后写死为数组（与 waste.cjs 的 resolveWasteWindows 对应）
  const [wasteWindows, setWasteWindows] = useState(Array.isArray(config.wasteWindows) ? config.wasteWindows.filter(isCycleWindowKey) : null);
  // 候选只限周期窗口（周 / 月 / 7 天池）；没有周期窗口的厂商不显示这项配置
  const wasteCandidates = providerWindowKeys({ adapter: existing.adapter, requestConfig: config }).filter(isCycleWindowKey);
  const toggleWasteWindow = (key) => setWasteWindows((old) => {
    const current = old ?? wasteCandidates;
    return current.includes(key) ? current.filter((item) => item !== key) : [...current, key];
  });
  useEffect(() => {
    if (!advancedEnabled) return;
    setVariables((old) => {
      if (old.some((item) => item.key === 'endpoint')) return old;
      return [{ key: 'endpoint', label: '额度接口路径', defaultValue: endpoint, required: true, secret: false, system: true },
        { key: 'apiKey', label: 'API Key', defaultValue: '', required: false, secret: true, system: true }, ...old];
    });
  }, [advancedEnabled]);
  const readLogo = (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setLogo(String(reader.result));
    reader.readAsDataURL(file);
  };
  const submit = (event) => {
    event.preventDefault();
    setConfigError('');
    const cleanModelRules = modelRules
      .map((rule) => ({ mode: ['exact', 'regex'].includes(rule?.mode) ? rule.mode : 'regex', value: String(rule?.value || '').trim() }))
      .filter((rule) => rule.value);
    if (localAnalysisEnabled && cleanModelRules.length === 0) { setConfigError('开启本机分析后，至少需要一条模型匹配规则'); return; }
    for (const rule of cleanModelRules) {
      if (rule.value.length > 160) { setConfigError('模型匹配内容最多 160 个字符'); return; }
      if (rule.mode === 'regex') {
        try { new RegExp(rule.value, 'i'); } catch (error) { setConfigError(`模型匹配正则无效：${error.message}`); return; }
      }
    }
    const localAnalysis = { enabled: localAnalysisEnabled, modelRules: cleanModelRules };
    // 专属适配厂商：不覆盖内置的请求/解析配置，只保存名称、Logo、官网与浪费统计窗口
    if (cliAdapter) {
      onSave({ id: provider?.id, name: name || existing.name || '厂商', adapter: provider?.adapter, logo, website: String(website || '').trim(), localAnalysis, requestConfig: { ...config, ...(wasteWindows ? { wasteWindows } : {}) } });
      return;
    }
    const windowMap = Object.fromEntries(windowMapText.split('\n').map((line) => line.trim()).filter((line) => line.includes('=')).map((line) => { const [source, target] = line.split('=').map((item) => item.trim()); return [source.toLowerCase(), target]; }));
    let responseRules;
    try { responseRules = responseRulesText.trim() ? JSON.parse(responseRulesText) : undefined; }
    catch (error) { setConfigError(`响应规则 JSON 无效：${error.message}`); return; }
    if (responseRules && !Array.isArray(responseRules)) { setConfigError('响应规则必须是 JSON 数组'); return; }
    const cleanVariables = variables.map((item) => ({ key: String(item.key || '').trim(), label: String(item.label || '').trim(), defaultValue: item.defaultValue ?? '', required: Boolean(item.required), secret: Boolean(item.secret) })).filter((item) => item.key);
    if (cleanVariables.some((item) => !/^[A-Za-z_][\w.-]*$/.test(item.key))) { setConfigError('变量名只能使用字母、数字、下划线、点和连字符，且不能以数字开头'); return; }
    const endpointVariable = cleanVariables.find((item) => item.key === 'endpoint');
    onSave({ id: provider?.id, name: name || '新厂商', adapter: provider?.adapter || 'generic', logo, website: String(website || '').trim(), localAnalysis, requestConfig: { ...config, adapterMode: ['grok', ...CLI_ADAPTER_MODES].includes(config.adapterMode) ? config.adapterMode : advancedEnabled ? 'script' : 'standard', endpoint: advancedEnabled ? (endpointVariable?.defaultValue || endpoint) : endpoint, method, auth, authHeader, authPrefix, authQuery, headers, body, credentialRequired: advancedEnabled ? false : credentialRequired, variables: advancedEnabled ? cleanVariables : [], script: advancedEnabled ? script.trim() : '', responseRules: advancedEnabled ? undefined : responseRules, collectionMode, listPath, windowField, defaultWindow, windowMap, totalPath, remainingPath, usedPath, percentagePath, percentageMode, availablePath, unit, resetPath, ...(wasteWindows ? { wasteWindows } : {}) } });
  };
  return <div className="modal-backdrop" onClick={onClose}><form className={`modal provider-modal ${advancedEnabled ? 'script-mode' : ''}`} onSubmit={submit} onClick={(event) => event.stopPropagation()}>
    <div className="modal-head"><div><h2>{provider ? '编辑厂商' : '新增厂商'}</h2></div></div>
    <div className="logo-upload">{logo ? <span className="upload-preview"><img src={logo} alt="Logo 预览" /></span> : <span className="upload-mark"><UploadCloud size={19} /></span>}<div><b>{logo ? 'Logo 已准备好' : '上传厂商 Logo'}</b><small>PNG / SVG / WebP，建议 64 × 64</small></div><label className="outline-button file-button"><UploadCloud size={13} /> {logo ? '更换' : '选择文件'}<input type="file" accept="image/png,image/svg+xml,image/webp" onChange={readLogo} /></label></div>
    <label className="field"><span>厂商名称</span><input required value={name} onChange={(event) => setName(event.target.value)} /></label>
    <label className="field"><span>官网地址 <small>悬停厂商图标可进入官网，留空则不提供入口</small></span><input value={website} onChange={(event) => setWebsite(event.target.value)} placeholder="https://www.example.com" /></label>
    {!cliAdapter && <Toggle checked={advancedEnabled} onChange={setAdvancedEnabled} label="高级适配脚本" description="开启后脚本独立负责请求与响应解析" />}
    <div className="adapter-config local-analysis-config">
      <div className="local-analysis-heading"><span className="eyebrow">本机分析</span><TitleHelp>按规范化后的模型名称筛选本机 CLI 记录。完全匹配适合固定模型 ID，正则匹配适合一组同前缀模型。记录可能同时匹配多个厂商，不代表由当前账号产生。</TitleHelp></div>
      <Toggle checked={localAnalysisEnabled} onChange={(next) => { setLocalAnalysisEnabled(next); if (next && modelRules.length === 0) setModelRules([{ mode: 'regex', value: '' }]); }} label="在账号详情显示本机用量" description="按相关模型汇总本机 CLI 活动" />
      {localAnalysisEnabled && <div className="model-rule-editor">
        {modelRules.map((rule, index) => <div className="model-rule-row" key={`model-rule-${index}`}>
          <select aria-label={`第 ${index + 1} 条模型规则的匹配方式`} value={rule.mode} onChange={(event) => setModelRules((old) => old.map((item, itemIndex) => itemIndex === index ? { ...item, mode: event.target.value } : item))}><option value="regex">正则匹配</option><option value="exact">完全匹配</option></select>
          <input aria-label={`第 ${index + 1} 条模型规则`} value={rule.value} onChange={(event) => setModelRules((old) => old.map((item, itemIndex) => itemIndex === index ? { ...item, value: event.target.value } : item))} placeholder={rule.mode === 'regex' ? '^model-' : 'model-version'} />
          <button type="button" className="row-icon-button danger" onClick={() => setModelRules((old) => old.filter((_item, itemIndex) => itemIndex !== index))} title="删除规则" aria-label="删除模型规则"><Trash2 size={13} /></button>
        </div>)}
        <div className="model-rule-actions"><button type="button" className="mini-add" onClick={() => setModelRules((old) => [...old, { mode: 'regex', value: '' }])}><Plus size={13} /> 添加规则</button>{builtinLocalAnalysis && <button type="button" className="text-button" onClick={() => { setLocalAnalysisEnabled(builtinLocalAnalysis.enabled); setModelRules(builtinLocalAnalysis.modelRules.map((rule) => ({ ...rule }))); }}>恢复默认</button>}</div>
      </div>}
    </div>
    {wasteCandidates.length > 0 && <div className="adapter-config"><span className="eyebrow">浪费统计</span>
      <div className="field"><span>统计窗口 <small>勾选参与周期末浪费归档的窗口，全部取消则该厂商不做浪费统计；未手动改动时自动纳入账号出现的全部周期窗口（含 Antigravity 动态出现的特例池）</small></span>
        <div className="window-choice">{wasteCandidates.map((key) => { const on = (wasteWindows ?? wasteCandidates).includes(key); return <button type="button" key={key} className={`window-choice-item ${on ? 'selected' : ''}`} onClick={() => toggleWasteWindow(key)}><span>{on ? <Check size={14} /> : <span className="empty-check" />}</span>{wasteWindowLabel(key)}</button>; })}</div>
      </div></div>}
    {!cliAdapter && <div className="form-grid preset-grid"><button type="button" className="outline-button" onClick={() => { setAdvancedEnabled(true); setScript(newApiTemplateScript); setVariables([{ key: 'endpoint', label: '站点地址', defaultValue: 'https://your-newapi-site.com', required: true, secret: false, system: false }, { key: 'accessToken', label: '面板 accessToken', defaultValue: '', required: true, secret: true, system: false }, { key: 'userId', label: '面板用户 ID', defaultValue: '', required: true, secret: false, system: false }]); }}><Sparkles size={14} /> New API 站点模板</button><small className="preset-hint">一键填入 New API 系中转站的余额查询脚本</small></div>}
    {!cliAdapter && (advancedEnabled ? <><div className="adapter-config variable-editor"><div className="variable-editor-head"><span className="eyebrow">账号变量</span><button type="button" className="mini-add" onClick={() => setVariables((old) => [...old, { key: '', label: '', defaultValue: '', required: false, secret: false }])}><Plus size={13} /> 新增变量</button></div>{variables.length > 0 && <div className="variable-row variable-row-head"><span>变量名<small>脚本里用 {'{{变量名}}'} 引用</small></span><span>显示名称<small>账号表单上的标签</small></span><span>默认值<small>账号没填时使用</small></span><span>必填</span><span>敏感</span><span /></div>}{variables.length === 0 ? <div className="settings-empty">没有额外变量</div> : variables.map((item, index) => <div className="variable-row" key={`${item.key}-${index}`}><input value={item.key || ''} readOnly={item.system} onChange={(event) => setVariables((old) => old.map((entry, entryIndex) => entryIndex === index ? { ...entry, key: event.target.value } : entry))} placeholder="变量名" /><input value={item.label || ''} readOnly={item.system} onChange={(event) => setVariables((old) => old.map((entry, entryIndex) => entryIndex === index ? { ...entry, label: event.target.value } : entry))} placeholder="显示名称" /><input value={item.defaultValue ?? ''} onChange={(event) => setVariables((old) => old.map((entry, entryIndex) => entryIndex === index ? { ...entry, defaultValue: event.target.value } : entry))} placeholder="默认值" /><label title="账号必须填写"><input type="checkbox" checked={Boolean(item.required)} disabled={item.key === 'apiKey'} onChange={(event) => setVariables((old) => old.map((entry, entryIndex) => entryIndex === index ? { ...entry, required: event.target.checked } : entry))} />必填</label><label title="使用 Windows DPAPI 加密"><input type="checkbox" checked={Boolean(item.secret)} disabled={item.system} onChange={(event) => setVariables((old) => old.map((entry, entryIndex) => entryIndex === index ? { ...entry, secret: event.target.checked } : entry))} />敏感</label><span className="variable-row-tail">{item.system && <span className="variable-system-badge" title="厂商内置变量，用法和自定义变量一样，也可以删除">内置</span>}<button type="button" className="row-icon-button danger" onClick={() => setVariables((old) => old.filter((_entry, entryIndex) => entryIndex !== index))} title="删除变量" aria-label="删除变量"><Trash2 size={13} /></button></span></div>)}</div><label className="field"><span>适配脚本</span><textarea className="script-editor" required value={script} onChange={(event) => setScript(event.target.value)} placeholder="({ request: { url: '{{endpoint}}?region={{region}}', method: 'GET' }, extractor(response, variables) { return { key: 'weekly', remaining: 50, total: 100, unit: '%' }; } })" /></label></> : <>
      <div className="form-grid"><label className="field"><span>默认额度接口 <small>必须是完整 URL</small></span><input required value={endpoint} onChange={(event) => setEndpoint(event.target.value)} placeholder="https://api.example.com/v1/usage" /></label><label className="field"><span>请求方法</span><select value={method} onChange={(event) => setMethod(event.target.value)}><option>GET</option><option>POST</option><option>PUT</option><option>PATCH</option></select></label></div>
      <div className="adapter-config"><span className="eyebrow">认证与请求</span><div className="form-grid"><label className="field"><span>认证方式</span><select value={auth} onChange={(event) => setAuth(event.target.value)}><option value="bearer">Bearer Token</option><option value="token">自定义 Header</option><option value="cookie">Cookie</option><option value="query">Query 参数</option><option value="none">无需认证</option></select></label>{auth === 'query' ? <label className="field"><span>Query 参数名</span><input value={authQuery} onChange={(event) => setAuthQuery(event.target.value)} /></label> : auth !== 'none' && <label className="field"><span>认证 Header</span><input value={authHeader} onChange={(event) => setAuthHeader(event.target.value)} /></label>}</div>{(auth === 'bearer' || auth === 'token') && <label className="field"><span>凭据前缀 <small>例如 Bearer，末尾空格会保留</small></span><input value={authPrefix} onChange={(event) => setAuthPrefix(event.target.value)} /></label>}<div className="form-grid"><label className="field"><span>额外请求头 JSON</span><textarea value={headers} onChange={(event) => setHeaders(event.target.value)} placeholder={'{"X-Client": "QuotaDesk"}'} /></label><label className="field"><span>请求体 JSON <small>GET 时忽略</small></span><textarea value={body} onChange={(event) => setBody(event.target.value)} placeholder={'{"account": "{{accountId}}"}'} /></label></div></div>
      <div className="adapter-config"><span className="eyebrow">响应字段映射</span><div className="form-grid"><label className="field"><span>数据路径</span><input value={listPath} onChange={(event) => setListPath(event.target.value)} placeholder="data.quota，可留空" /></label><label className="field"><span>数据形态</span><select value={collectionMode} onChange={(event) => setCollectionMode(event.target.value)}><option value="auto">自动判断</option><option value="single">单个对象</option><option value="array">数组</option><option value="object-entries">对象键作为窗口</option></select></label></div><div className="form-grid"><label className="field"><span>窗口字段</span><input value={windowField} onChange={(event) => setWindowField(event.target.value)} /></label><label className="field"><span>默认窗口</span><select value={defaultWindow} onChange={(event) => setDefaultWindow(event.target.value)}><option value="five_hour">5 小时</option><option value="daily">1 天</option><option value="weekly">7 天</option><option value="monthly">1个月</option><option value="balance">余额</option></select></label></div><label className="field"><span>窗口值映射 <small>每行：接口值=内部窗口</small></span><textarea value={windowMapText} onChange={(event) => setWindowMapText(event.target.value)} /></label><div className="form-grid mapping-grid"><label className="field"><span>总量路径</span><input value={totalPath} onChange={(event) => setTotalPath(event.target.value)} /></label><label className="field"><span>剩余路径</span><input value={remainingPath} onChange={(event) => setRemainingPath(event.target.value)} /></label><label className="field"><span>已用路径</span><input value={usedPath} onChange={(event) => setUsedPath(event.target.value)} /></label><label className="field"><span>百分比路径</span><input value={percentagePath} onChange={(event) => setPercentagePath(event.target.value)} /></label></div><div className="form-grid"><label className="field"><span>百分比含义</span><select value={percentageMode} onChange={(event) => setPercentageMode(event.target.value)}><option value="used">已用百分比</option><option value="remaining">剩余百分比</option></select></label><label className="field"><span>可用状态路径</span><input value={availablePath} onChange={(event) => setAvailablePath(event.target.value)} placeholder="isValid / status" /></label></div><div className="form-grid"><label className="field"><span>单位</span><input value={unit} onChange={(event) => setUnit(event.target.value)} placeholder="% / CNY / USD" /></label><label className="field"><span>刷新时间路径</span><input value={resetPath} onChange={(event) => setResetPath(event.target.value)} /></label></div></div>
      <label className="field"><span>多规则响应映射 JSON <small>填写后优先于上方单规则映射</small></span><textarea className="rules-editor" value={responseRulesText} onChange={(event) => setResponseRulesText(event.target.value)} placeholder={'[{"listPath":"rate_limits","collectionMode":"array","filterPath":"window","filterValue":"7d","defaultWindow":"weekly","totalPath":"limit","remainingPath":"remaining","resetPath":"reset_at"}]'} /></label>
    </>)}
    {configError && <div className="desktop-error"><AlertCircle size={14} /><span>{configError}</span></div>}
    <div className="adapter-note"><Sparkles size={15} /><span>{cliAdapter ? '专属适配厂商：请求与解析逻辑已内置（凭据来自本机 CLI 登录态 / 官方接口），只需维护名称、Logo、官网与浪费统计窗口。' : advancedEnabled ? '脚本模式仅使用脚本中的 request 和 extractor。' : '标准模式支持完整 URL、方法、Header/Query/Cookie 认证、请求头/请求体 JSON 与多形态响应。'}</span></div>
    <div className="modal-actions"><button type="button" className="outline-button" onClick={onClose}>取消</button><button className="primary-button" type="submit"><Pencil size={15} /> {provider ? '保存厂商' : '新增厂商'}</button></div>
  </form></div>;
}

function WidgetApp() {
  // accounts 三态：null＝桌面状态还没加载回来（保持空壳，避免老用户启动时闪占位文案）；
  // []＝确认一个账号都没有（显示占位）；非空＝正常轮播
  const [accounts, setAccounts] = useState(window.quotaDesk ? null : initialAccounts);
  const [providers, setProviders] = useState(providerCatalog);
  const [settings, setSettings] = useState({ widgetTagLimit: '2' });
  useEffect(() => { document.documentElement.dataset.theme = settings.theme === 'light' ? 'light' : 'dark'; }, [settings.theme]);
  const [index, setIndex] = useState(0);
  const dragRef = useRef({ active: false, moved: false, x: 0, y: 0 });
  useEffect(() => {
    let unsubscribe;
    window.quotaDesk?.loadState().then((state) => {
      if (!state) return;
      setAccounts(state.accounts || []);
      if (state.providers?.length) setProviders(state.providers);
      if (state.settings) setSettings(state.settings);
    });
    if (window.quotaDesk) unsubscribe = window.quotaDesk.onStateUpdated((state) => { setAccounts(state.accounts || []); setProviders(state.providers || []); setSettings(state.settings || {}); });
    return () => unsubscribe?.();
  }, []);
  const lastWheelAt = useRef(0);
  // 停用账号不在浮窗轮播：只统计未停用的；全部停用时显示占位（和「还没有账号」的占位区分开）
  const activeAccounts = (accounts || []).filter((item) => !item.disabled);
  const activeCount = activeAccounts.length;
  // 切换动画：外框不动，内容纵向滚动；方向跟随滚轮（向下＝下一个从下方滚上来）。
  // 切换前把当前这一行克隆成残影，切换后残影向外滚走、新内容滚进来；连续切换时从新位置重新开始
  const rollRef = useRef(null);
  const ghostRef = useRef(null);
  const rollTimerRef = useRef(0);
  const pendingRollRef = useRef(null);
  const switchAnimationRef = useRef(undefined);
  switchAnimationRef.current = settings.widgetSwitchAnimation;
  const prepareRoll = (direction) => {
    pendingRollRef.current = null;
    if (!motionAllowed(switchAnimationRef.current)) return;
    const row = rollRef.current?.querySelector(':scope > .widget-row:not(.widget-placeholder)');
    if (!row) return;
    const ghost = row.cloneNode(true);
    ghost.removeAttribute('title');
    pendingRollRef.current = { direction, ghost, distance: row.offsetHeight };
  };
  useEffect(() => { if (settings.widgetAutoScroll === false) return undefined; const timer = setInterval(() => { if (Date.now() - lastWheelAt.current < 10000) return; if (activeCount > 1) prepareRoll(1); setIndex((value) => (value + 1) % Math.max(activeCount, 1)); }, 6000); return () => clearInterval(timer); }, [activeCount, settings.widgetAutoScroll]);
  const cycleAccount = (direction) => { lastWheelAt.current = Date.now(); if (activeCount > 1) prepareRoll(direction); setIndex((value) => (value + direction + Math.max(activeCount, 1)) % Math.max(activeCount, 1)); };
  const account = activeAccounts[index % Math.max(activeCount, 1)];
  const accountId = account?.id;
  useLayoutEffect(() => {
    const pending = pendingRollRef.current;
    pendingRollRef.current = null;
    const roll = rollRef.current;
    const ghostHost = ghostRef.current;
    if (!pending || !accountId || !roll || !ghostHost) return;
    clearTimeout(rollTimerRef.current);
    roll.removeAttribute('data-roll');
    roll.style.setProperty('--roll-distance', `${pending.distance}px`);
    roll.style.setProperty('--roll-dir', String(pending.direction));
    ghostHost.replaceChildren(pending.ghost);
    void roll.offsetWidth; // 重新触发关键帧：连续切换时从头播放
    roll.setAttribute('data-roll', '');
    rollTimerRef.current = setTimeout(() => { roll.removeAttribute('data-roll'); ghostHost.replaceChildren(); }, 420);
  }, [accountId]);
  useEffect(() => () => clearTimeout(rollTimerRef.current), []);
  const provider = providers.find((item) => item.id === account?.providerId);
  const startDrag = (event) => { if (event.button !== 0) return; dragRef.current = { active: true, moved: false, x: event.screenX, y: event.screenY }; event.currentTarget.setPointerCapture?.(event.pointerId); };
  const moveDrag = (event) => { const drag = dragRef.current; if (!drag.active) return; const deltaX = event.screenX - drag.x; const deltaY = event.screenY - drag.y; if (!deltaX && !deltaY) return; drag.moved ||= Math.abs(deltaX) + Math.abs(deltaY) > 2; drag.x = event.screenX; drag.y = event.screenY; window.quotaDesk?.moveWidget(deltaX, deltaY, event.screenX, event.screenY); };
  const stopDrag = () => { dragRef.current.active = false; };
  return <div className="widget-window-shell" title="拖动移动，双击展开，滚轮切换账号，右键打开菜单" onWheel={(event) => cycleAccount(event.deltaY > 0 ? 1 : -1)} onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={stopDrag} onPointerCancel={stopDrag} onDoubleClick={() => { if (!dragRef.current.moved) window.quotaDesk?.openMainWindow(); }}><WidgetScaledRow scale={clampWidgetScale(settings.widgetScale)} length={clampWidgetLength(settings.widgetLength)}><div className="widget-roll" ref={rollRef}>{account
        ? <WidgetRow account={account} provider={provider} compact tagLimit={Number(settings.widgetTagLimit ?? 2)} length={clampWidgetLength(settings.widgetLength)} />
        : accounts === null ? null
        : accounts.length === 0 ? <div className="widget-row widget-placeholder"><span className="widget-placeholder-icon"><Plus size={11} /></span><span>还没有账号 · 双击去添加</span></div>
        : <div className="widget-row widget-placeholder"><CircleStop size={12} /><span>所有账号均已停用</span></div>}<div className="widget-roll-ghost" ref={ghostRef} aria-hidden="true" /></div></WidgetScaledRow></div>;
}

function ImportCcswitchModal({ onClose, onApplied }) {
  const bridge = window.quotaDesk;
  const [scan, setScan] = useState(null);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState({});
  const [applying, setApplying] = useState(false);
  useEffect(() => {
    let active = true;
    bridge?.scanCcswitchImport?.().then((result) => {
      if (!active) return;
      if (result?.error) { setError(result.error); return; }
      setScan(result);
      const defaults = {};
      for (const candidate of result.candidates || []) defaults[candidate.key] = !candidate.duplicateOfExisting && !candidate.duplicateInBatch;
      setSelected(defaults);
    }).catch((scanError) => { if (active) setError(scanError.message); });
    return () => { active = false; };
  }, []);
  const candidates = scan?.candidates || [];
  const importable = candidates.filter((item) => !item.duplicateOfExisting && !item.duplicateInBatch);
  const duplicates = candidates.filter((item) => item.duplicateOfExisting || item.duplicateInBatch);
  const selectedCount = importable.filter((item) => selected[item.key]).length;
  const apply = async () => {
    setApplying(true);
    setError('');
    try {
      const result = await bridge.applyCcswitchImport(importable.filter((item) => selected[item.key]).map((item) => item.key));
      onApplied(result);
    } catch (applyError) { setError(applyError.message); setApplying(false); }
  };
  return <div className="modal-backdrop" onClick={onClose}><div className="modal compact-modal import-modal" onClick={(event) => event.stopPropagation()}>
    <div className="modal-head"><div><h2>从 cc-switch 导入账号</h2></div></div>
    <div className="adapter-note"><ShieldCheck size={15} /><span>迁移 API Key 与官方 OAuth 登录（Codex），凭据仍由 Windows DPAPI 加密保存；重复的 Key / 登录不会重复导入。官方登录导入后由本应用自动续期，不受 profile 切换影响。</span></div>
    {error && <div className="adapter-note update-error"><AlertCircle size={15} /><span>{error}</span></div>}
    {!scan && !error && <div className="settings-empty">正在读取 cc-switch 数据…</div>}
    {scan && <>
      {importable.length === 0 && <div className="settings-empty">没有可导入的账号（厂商不支持或 Key 已存在）</div>}
      {importable.length > 0 && <div className="settings-list import-list">{importable.map((item) => <label className="settings-account import-row" key={item.key}><input type="checkbox" checked={Boolean(selected[item.key])} onChange={(event) => setSelected((old) => ({ ...old, [item.key]: event.target.checked }))} /><div><b title={item.name}>{item.name}</b><small>{item.providerName} · {item.kind === 'oauth' ? `官方 OAuth 登录${item.oauthDisplay ? ` · ${item.oauthDisplay}` : ''}` : item.keyTail}</small></div></label>)}</div>}
      {candidates.some((item) => item.providerId === 'kimi-subscription') && <div className="adapter-note"><AlertCircle size={15} /><span>Kimi API Key 账号无法获取月额度；导入后可在「设置 → 账号与凭据」中编辑该账号并扫码登录补全订阅额度（请确保与 API Key 为同一账号）。</span></div>}
      {duplicates.length > 0 && <div className="adapter-note"><Check size={15} /><span>已跳过重复 Key：{duplicates.map((item) => item.name).join('、')}</span></div>}
      {(scan.unsupported || []).length > 0 && <div className="adapter-note"><AlertCircle size={15} /><span>暂不支持：{(scan.unsupported || []).map((item) => item.name).join('、')}</span></div>}
      <div className="modal-actions"><button type="button" className="outline-button" onClick={onClose}>取消</button><button type="button" className="primary-button" disabled={applying || selectedCount === 0} onClick={apply}>{applying ? '正在导入…' : `导入所选（${selectedCount}）`}</button></div>
    </>}
  </div></div>;
}


// CLI 官方登录快照导入：把本机各 CLI 的当前登录收录为独立账号（多账号监控的入口）。
// token 全程留在主进程，弹窗里只显示检测到的账号标识（邮箱 / 指纹尾号）
const CLI_LOGIN_KINDS = [
  { kind: 'codex', name: 'Codex', providerId: 'codex', path: '~/.codex/auth.json', hint: 'ChatGPT 官方登录' },
  { kind: 'claude', name: 'Claude Code', providerId: 'claude', path: '~/.claude/.credentials.json', hint: '官方 OAuth 登录' },
  { kind: 'gemini', name: 'Gemini CLI', providerId: 'gemini', path: '~/.gemini/oauth_creds.json', hint: 'Google 账号登录' },
  { kind: 'antigravity', name: 'Antigravity', providerId: 'antigravity', path: '凭据管理器 gemini:antigravity', hint: 'Google 账号登录（Antigravity 桌面版）' },
  { kind: 'grok', name: 'Grok CLI', providerId: 'grok', path: '~/.grok/auth.json', hint: 'xAI 官方登录' },
  { kind: 'grokbot', name: 'Grok Bot', providerId: 'grokbot', path: 'Grok Bot 桌面客户端', hint: 'Grok Bot 客户端登录' },
];

// 扫码二维码渲染成本地 data URL（qrcode-generator 纯前端生成，登录链接不出本机）
const buildQrDataUrl = (content) => {
  try {
    const qr = qrcode(0, 'M');
    qr.addData(content);
    qr.make();
    return qr.createDataURL(5, 8);
  } catch { return ''; }
};

// 标题旁的问号帮助：说明文字默认隐藏，悬停 / 键盘聚焦 / 点按图标展开。
// 触屏没有悬停、点按也未必触发 focus，点按改为切换气泡，点其他位置关闭。
// 气泡用 portal 渲染到 body 顶层并 fixed 定位：不进弹窗的布局流（否则会撑出横向滚动条），
// 也不受弹窗 overflow 裁剪，永远浮在最高层。
function TitleHelp({ children }) {
  const [anchor, setAnchor] = useState(null); // { left, top } 视口坐标
  const iconRef = useRef(null);
  const show = () => {
    const box = iconRef.current?.getBoundingClientRect();
    if (box) {
      const tooltipWidth = 248;
      const tooltipHeight = 220;
      const below = box.bottom + 7;
      const top = below + tooltipHeight <= window.innerHeight - 8
        ? below
        : Math.max(8, box.top - tooltipHeight - 7);
      setAnchor({ left: Math.max(8, Math.min(box.left, window.innerWidth - tooltipWidth - 8)), top });
    }
  };
  const hide = () => setAnchor(null);
  useEffect(() => {
    if (!anchor) return undefined;
    const onPointerDown = (event) => {
      if (!iconRef.current?.contains(event.target)) setAnchor(null);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [anchor]);
  return <>
    <span ref={iconRef} className="title-help" tabIndex={0} role="note" aria-label="说明" onMouseEnter={show} onMouseLeave={hide} onFocus={show} onBlur={hide} onClick={() => (anchor ? hide() : show())}><HelpCircle size={14} /></span>
    {anchor && createPortal(<span className="title-help-pop" style={anchor}>{children}</span>, document.body)}
  </>;
}

// Kimi 订阅扫码登录面板（无弹窗壳，两种宿主共用）：分两步走——
// 第一步只扫码验证（二维码放大），第二步确认后才设置账号名 / 标签，点「完成」才真正导入
// （import 新建账号 / relogin 回写原账号）。导入动作由按钮触发（不在 effect 里），
// 避开导入期间 state:updated 广播重渲染把完成回调判过期丢掉的问题；令牌全程只留在主进程。
function KimiQrPanel({ mode = 'import', reloginAccount = null, onExit, onImported, onFinish, exitLabel = '退出' }) {
  const bridge = window.quotaDesk;
  // API Key 账号的「扫码登录」升级：目标账号没有扫码快照，扫码后切换为订阅模式（Key 保留）
  const upgradingApiKey = mode === 'relogin' && Boolean(reloginAccount) && !reloginAccount.cliAuthSource;
  const [session, setSession] = useState(null); // { code, dataUrl, step, status, message, display }
  const [draft, setDraft] = useState(() => mode === 'relogin'
    ? { name: reloginAccount?.name || 'Kimi 订阅', tags: (reloginAccount?.tags || []).join(', ') }
    : { name: 'Kimi 订阅', tags: '' });
  const draftRef = useRef(draft);
  draftRef.current = draft;
  // 一次性守卫：确认成功只认一次（轮询的相邻两拍都可能看到 success）；导入只允许点一次
  const settledRef = useRef(false);
  const importingRef = useRef(false);
  const onImportedRef = useRef(onImported);
  onImportedRef.current = onImported;
  const onFinishRef = useRef(onFinish);
  onFinishRef.current = onFinish;
  const confirm = () => {
    if (importingRef.current || !settledRef.current || !session?.code) return;
    importingRef.current = true;
    setSession((old) => ({ ...old, status: 'importing', message: '' }));
    const options = {
      ...(mode === 'relogin' ? { accountId: reloginAccount?.id } : {}),
      name: String(draftRef.current?.name || '').trim(),
      tags: String(draftRef.current?.tags || '').split(',').map((tag) => tag.trim()).filter(Boolean),
    };
    bridge?.importKimiQrLogin?.(session.code, options).then((imported) => {
      if (imported?.duplicate) {
        // 登录属于另一个已收录账号：code 已消费，只能换号重扫
        importingRef.current = false;
        setSession((old) => ({ ...old, status: 'error', message: `该登录已是账号「${imported.name}」的登录，请换一个账号重扫` }));
        return;
      }
      onImportedRef.current?.('kimi-subscription', imported);
      onFinishRef.current?.();
    }).catch((importError) => {
      importingRef.current = false;
      setSession((old) => ({ ...old, status: 'error', message: importError.message }));
    });
  };
  const start = async () => {
    settledRef.current = false;
    importingRef.current = false;
    setSession({ code: null, dataUrl: '', step: 'scan', status: 'pending', message: '', display: '' });
    try {
      const created = await bridge?.startKimiQrLogin?.();
      if (!created?.code) throw new Error('二维码创建失败');
      setSession({ code: created.code, dataUrl: buildQrDataUrl(created.qr), step: 'scan', status: 'pending', message: '', display: '' });
    } catch (startError) {
      setSession({ code: null, dataUrl: '', step: 'scan', status: 'error', message: startError.message, display: '' });
    }
  };
  useEffect(() => { start(); }, []);
  // 扫码状态轮询：第一步期间每 2 秒问一次主进程（令牌留在主进程，只回传状态）；
  // 确认成功即进入第二步（step: 'configure'）
  useEffect(() => {
    if (!session?.code || session.step !== 'scan' || !['pending', 'scanned'].includes(session.status)) return undefined;
    let active = true;
    const timer = setInterval(() => {
      bridge?.pollKimiQrLogin?.(session.code).then((polled) => {
        if (!active || !polled) return;
        if (polled.status === 'success') {
          if (settledRef.current) return;
          settledRef.current = true;
          setSession((old) => ({ ...old, step: 'configure', status: 'confirmed', display: polled.display || '' }));
        } else if (polled.status === 'expired') setSession((old) => ({ ...old, status: 'expired' }));
        else if (polled.status === 'scanned') setSession((old) => (old.status === 'scanned' ? old : { ...old, status: 'scanned' }));
      }).catch(() => {});
    }, 2000);
    return () => { active = false; clearInterval(timer); };
  }, [session?.code, session?.step, session?.status, bridge]);
  const status = session?.status || 'pending';
  const step = session?.step || 'scan';
  const importing = status === 'importing';
  const statusCopy = {
    pending: '打开手机上的 Kimi App / 微信扫码',
    scanned: '已扫码，请在手机上确认',
    expired: '二维码已过期，点击刷新',
    error: session?.message || '出错了，请重试',
  }[status] || '';
  return <>
    <div className="modal-head"><div><h2>{upgradingApiKey ? '扫码登录' : mode === 'relogin' ? '重新扫码登录' : '添加 Kimi 订阅'}<TitleHelp>{upgradingApiKey
      ? '为 API Key 账号补充扫码登录：完成后切换为订阅模式（含月订阅额度），API Key 会保留用于 cc-switch 导入去重；请确保扫码账号与 API Key 为同一用户。'
      : mode === 'relogin'
      ? 'Kimi 订阅令牌已失效：重新扫码即可恢复，账号名与标签在第二步可顺手修改。'
      : '扫码登录 Kimi 官方订阅：令牌加密保存在本机并自动续期，含 5 小时 / 7 天 / 月订阅额度。'}</TitleHelp></h2></div></div>
    {step === 'scan'
      ? <div className="kimi-qr-stage">
        <div className={`kimi-qr-frame ${status === 'expired' || status === 'error' ? 'stale' : ''}`}>
          {session?.dataUrl
            ? <img className="kimi-qr-image" src={session.dataUrl} alt="Kimi 登录二维码" />
            : <div className="kimi-qr-placeholder"><RefreshCw size={16} className={status === 'pending' && !session?.code ? 'spinning' : ''} /></div>}
          {(status === 'expired' || status === 'error') && (
            <button type="button" className="kimi-qr-refresh" title={status === 'expired' ? '刷新二维码' : '重试'} aria-label={status === 'expired' ? '刷新二维码' : '重试'} onClick={start}><RefreshCw size={22} /></button>
          )}
        </div>
        <small className={`kimi-qr-status ${status === 'error' || status === 'expired' ? 'fail' : status === 'scanned' ? 'ok' : ''}`}>{statusCopy}</small>
      </div>
      : <div className="kimi-qr-configure">
        <div className="kimi-qr-ok">
          <span className="kimi-qr-done-icon"><Check size={18} /></span>
          <div><b>扫码成功</b>{session?.display && <small>标识：{session.display}</small>}</div>
        </div>
        {upgradingApiKey && <div className="adapter-note"><AlertCircle size={15} /><span>请确保扫码账号与该账号的 API Key 属于同一用户，否则额度数据可能错乱；完成后账号切换为订阅模式，API Key 保留用于 cc-switch 导入去重。</span></div>}
        {status === 'error' && <div className="adapter-note update-error"><AlertCircle size={15} /><span>{statusCopy}</span></div>}
        {importing && <div className="adapter-note"><RefreshCw size={15} className="spinning" /><span>正在导入，请稍候…</span></div>}
        <div className="form-grid">
          <label className="field"><span>账号名 <small>留空则用渠道名</small></span><input value={draft.name} onChange={(event) => setDraft((old) => ({ ...old, name: event.target.value }))} placeholder="Kimi 订阅" disabled={importing} /></label>
          <label className="field"><span>标签 <small>逗号分隔，可留空</small></span><input value={draft.tags} onChange={(event) => setDraft((old) => ({ ...old, tags: event.target.value }))} placeholder="可留空，多个用逗号分隔" disabled={importing} /></label>
        </div>
      </div>}
    <div className="modal-actions">
      {step === 'scan'
        ? <button type="button" className="outline-button" onClick={onExit}>{exitLabel}</button>
        : <>
          <button type="button" className="outline-button" disabled={importing} onClick={start}><RefreshCw size={13} /> 重新扫码</button>
          <button type="button" className="primary-button" disabled={importing || status === 'error'} onClick={confirm}>{importing ? '正在导入…' : '完成'}</button>
        </>}
    </div>
  </>;
}

// MiMo 官方账号浏览器登录面板（无弹窗壳，两种宿主共用）：与 Kimi 扫码同一两步模式——
// 第一步主进程弹浏览器窗口实际登录小米账号（扫码 / 密码 / 短信均可，Cookie 只留在
// 主进程），登录成功窗口自动关闭并进入第二步；第二步确认账号名 / 标签后点「完成」
// 才真正导入（import 新建账号 / relogin 回写原账号）。导入动作由按钮触发（不在
// effect 里），与 KimiQrPanel 同一套防抖守卫。
function MimoBrowserLoginPanel({ mode = 'import', reloginAccount = null, onExit, onImported, onFinish, exitLabel = '退出' }) {
  const bridge = window.quotaDesk;
  const [phase, setPhase] = useState('login'); // login（浏览器登录中）| configure（确认账号信息）
  const [status, setStatus] = useState('pending'); // pending | cancelled | error
  const [message, setMessage] = useState('');
  const [code, setCode] = useState('');
  const [display, setDisplay] = useState('');
  const [importing, setImporting] = useState(false);
  const flowIdRef = useRef('');
  const codeRef = useRef('');
  const [draft, setDraft] = useState(() => mode === 'relogin'
    ? { name: reloginAccount?.name || 'Xiaomi MiMo', tags: (reloginAccount?.tags || []).join(', ') }
    : { name: 'Xiaomi MiMo', tags: '' });
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const importingRef = useRef(false);
  const onImportedRef = useRef(onImported);
  onImportedRef.current = onImported;
  const onFinishRef = useRef(onFinish);
  onFinishRef.current = onFinish;
  const start = useCallback(async () => {
    const previousFlowId = flowIdRef.current;
    if (previousFlowId) bridge?.cancelMimoLogin?.(previousFlowId, codeRef.current)?.catch(() => {});
    const flowId = globalThis.crypto?.randomUUID?.() || `mimo-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    flowIdRef.current = flowId;
    codeRef.current = '';
    importingRef.current = false;
    setImporting(false);
    setPhase('login');
    setStatus('pending');
    setMessage('');
    setCode('');
    setDisplay('');
    try {
      const result = await bridge?.startMimoLogin?.(flowId);
      if (flowIdRef.current !== flowId) {
        if (result?.code) bridge?.cancelMimoLogin?.(flowId, result.code)?.catch(() => {});
        return;
      }
      if (!result || result.cancelled || !result.code) { setStatus('cancelled'); return; }
      codeRef.current = result.code;
      setCode(result.code);
      setDisplay(result.display || '');
      setPhase('configure');
    } catch (startError) {
      if (flowIdRef.current !== flowId) return;
      setStatus('error');
      setMessage(startError.message || '登录失败，请重试');
    }
  }, [bridge]);
  useEffect(() => {
    start();
    return () => {
      const flowId = flowIdRef.current;
      const code = codeRef.current;
      flowIdRef.current = '';
      codeRef.current = '';
      if (flowId) bridge?.cancelMimoLogin?.(flowId, code)?.catch(() => {});
    };
  }, [bridge, start]);
  const confirm = () => {
    if (importingRef.current || phase !== 'configure' || !code) return;
    importingRef.current = true;
    setImporting(true);
    const options = {
      ...(mode === 'relogin' ? { accountId: reloginAccount?.id } : {}),
      name: String(draftRef.current?.name || '').trim(),
      tags: String(draftRef.current?.tags || '').split(',').map((tag) => tag.trim()).filter(Boolean),
    };
    bridge?.importMimoLogin?.(code, options).then((imported) => {
      if (imported?.duplicate) {
        // 登录属于另一个已收录账号：登录码已消费，只能换号重新登录
        importingRef.current = false;
        setImporting(false);
        setPhase('login');
        setStatus('error');
        setMessage(`该登录已是账号「${imported.name}」的登录，请换一个小米账号`);
        return;
      }
      onImportedRef.current?.('mimo', imported);
      onFinishRef.current?.();
    }).catch((importError) => {
      importingRef.current = false;
      setImporting(false);
      setStatus('error');
      setMessage(importError.message);
    });
  };
  const loginStatusCopy = {
    pending: '浏览器窗口已打开：请在其中登录小米账号（扫码 / 密码 / 短信均可），登录成功后窗口会自动关闭',
    cancelled: '未完成登录（窗口已关闭），点击重试重新打开',
    error: message || '出错了，请重试',
  }[status] || '';
  return <>
    <div className="modal-head"><div><h2>{mode === 'relogin' ? '重新登录 Xiaomi MiMo' : '添加 Xiaomi MiMo Token Plan'}<TitleHelp>{mode === 'relogin'
      ? 'MiMo 登录已失效：重新登录小米账号即可恢复额度巡检，账号名与标签在第二步可顺手修改。'
      : '浏览器登录小米账号：会话 Cookie 加密保存在本机并自动续期，读取 Token Plan 套餐 Credits 额度；按套餐周期自动区分包月（1个月窗口）与包年（1年窗口）。'}</TitleHelp></h2></div></div>
    {phase === 'login'
      ? <div className="kimi-qr-stage">
        <div className={`kimi-qr-frame ${status === 'error' || status === 'cancelled' ? 'stale' : ''}`}>
          <div className="kimi-qr-placeholder mimo-login-placeholder"><Globe size={16} className={status === 'pending' ? 'spinning' : ''} /></div>
          {(status === 'cancelled' || status === 'error') && (
            <button type="button" className="kimi-qr-refresh" title="重试" aria-label="重试" onClick={start}><RefreshCw size={22} /></button>
          )}
        </div>
        <small className={`kimi-qr-status ${status === 'error' || status === 'cancelled' ? 'fail' : ''}`}>{loginStatusCopy}</small>
      </div>
      : <div className="kimi-qr-configure">
        <div className="kimi-qr-ok">
          <span className="kimi-qr-done-icon"><Check size={18} /></span>
          <div><b>登录成功</b>{display && <small>标识：{display}</small>}</div>
        </div>
        {status === 'error' && <div className="adapter-note update-error"><AlertCircle size={15} /><span>{message}</span></div>}
        {importing && <div className="adapter-note"><RefreshCw size={15} className="spinning" /><span>正在导入，请稍候…</span></div>}
        <div className="form-grid">
          <label className="field"><span>账号名 <small>留空则用渠道名</small></span><input value={draft.name} onChange={(event) => setDraft((old) => ({ ...old, name: event.target.value }))} placeholder="Xiaomi MiMo" disabled={importing} /></label>
          <label className="field"><span>标签 <small>逗号分隔，可留空</small></span><input value={draft.tags} onChange={(event) => setDraft((old) => ({ ...old, tags: event.target.value }))} placeholder="可留空，多个用逗号分隔" disabled={importing} /></label>
        </div>
      </div>}
    <div className="modal-actions">
      {phase === 'login'
        ? <button type="button" className="outline-button" onClick={onExit}>{exitLabel}</button>
        : <>
          <button type="button" className="outline-button" disabled={importing} onClick={start}><RefreshCw size={13} /> 重新登录</button>
          <button type="button" className="primary-button" disabled={importing} onClick={confirm}>{importing ? '正在导入…' : '完成'}</button>
        </>}
    </div>
  </>;
}

// GitHub 设备码轮询的基础间隔：GitHub 给该客户端的 interval 是 5 秒，加 300ms 余量
// 避免贴着边界发被限频（slow_down 后间隔自动 +5 秒，上限 30 秒）
const COPILOT_POLL_GAP_MS = 5_300;

// GitHub Copilot 设备码登录面板（无弹窗壳，两种宿主共用）：与 Kimi 扫码同一两步模式——
// 第一步展示设备码并拉起浏览器完成 GitHub 授权，第二步确认账号名 / 标签后导入
// （import 新建账号 / relogin 回写原账号）。轮询间隔用 GitHub 返回的 interval；
// 令牌全程只留在主进程，渲染层只拿设备码与 GitHub 登录名。
function CopilotDevicePanel({ mode = 'import', reloginAccount = null, onExit, onImported, onFinish, onToast = null, exitLabel = '退出' }) {
  const bridge = window.quotaDesk;
  const [session, setSession] = useState(null); // { key, userCode, verificationUri, interval, step, status, message, display }
  const [draft, setDraft] = useState(() => mode === 'relogin'
    ? { name: reloginAccount?.name || 'GitHub Copilot', tags: (reloginAccount?.tags || []).join(', ') }
    : { name: 'GitHub Copilot', tags: '' });
  const draftRef = useRef(draft);
  draftRef.current = draft;
  // 一次性守卫：授权成功只认一次（轮询的相邻两拍都可能看到 success）；导入只允许点一次
  const settledRef = useRef(false);
  const importingRef = useRef(false);
  const onImportedRef = useRef(onImported);
  onImportedRef.current = onImported;
  const onFinishRef = useRef(onFinish);
  onFinishRef.current = onFinish;
  const confirm = () => {
    if (importingRef.current || !settledRef.current || !session?.key) return;
    importingRef.current = true;
    setSession((old) => ({ ...old, status: 'importing', message: '' }));
    const options = {
      ...(mode === 'relogin' ? { accountId: reloginAccount?.id } : {}),
      name: String(draftRef.current?.name || '').trim(),
      tags: String(draftRef.current?.tags || '').split(',').map((tag) => tag.trim()).filter(Boolean),
    };
    bridge?.importCopilotDeviceLogin?.(session.key, options).then((imported) => {
      if (imported?.duplicate) {
        // 授权的 GitHub 账号属于另一个已收录账号：device_code 已消费，只能换号重新授权
        importingRef.current = false;
        setSession((old) => ({ ...old, status: 'error', message: `该 GitHub 账号已是账号「${imported.name}」的登录，请换一个账号重新授权` }));
        return;
      }
      onImportedRef.current?.('copilot', imported);
      onFinishRef.current?.();
    }).catch((importError) => {
      importingRef.current = false;
      setSession((old) => ({ ...old, status: 'error', message: importError.message }));
    });
  };
  const start = async () => {
    settledRef.current = false;
    importingRef.current = false;
    gapRef.current = COPILOT_POLL_GAP_MS;
    lastPollAtRef.current = 0;
    setSession({ key: null, userCode: '', verificationUri: '', step: 'authorize', status: 'pending', message: '', display: '' });
    try {
      const created = await bridge?.startCopilotDeviceLogin?.();
      if (!created?.key || !created?.userCode) throw new Error('设备码创建失败');
      setSession({ key: created.key, userCode: created.userCode, verificationUri: created.verificationUri || 'https://github.com/login/device', step: 'authorize', status: 'pending', message: '', display: '' });
      // 设备码下发即拉起浏览器授权页；没自动打开时也可手动重开
      bridge?.openExternal?.(created.verificationUri || 'https://github.com/login/device');
    } catch (startError) {
      setSession({ key: null, userCode: '', verificationUri: '', step: 'authorize', status: 'error', message: startError.message, display: '' });
    }
  };
  useEffect(() => { start(); }, []);
  // GitHub 设备码限频：两次查询必须间隔 ≥ interval 秒，发快了回 slow_down 且 interval +5s。
  // 轮询节奏用「自调度 setTimeout 链」管理，间隔变化（slow_down 加长）不会重置链；
  // 自动轮询全程静默，只有用户点「立即检测」才以轻提示给出这一次的结论。
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const [checking, setChecking] = useState(false);
  const checkingRef = useRef(false);
  const lastPollAtRef = useRef(0); // 上次查询发出的时刻（手动/自动共用，限频判定）
  const gapRef = useRef(COPILOT_POLL_GAP_MS); // 当前查询间隔（slow_down 时静默加长，上限 30 秒）
  // 轮询结果统一处理（自动与手动共用）：只推进界面状态，不产生提示
  const handlePolled = (polled) => {
    if (!polled) return;
    if (polled.status === 'success') {
      if (settledRef.current) return;
      settledRef.current = true;
      setSession((old) => ({ ...old, step: 'configure', status: 'confirmed', display: polled.display || '' }));
    } else if (polled.status === 'expired') setSession((old) => ({ ...old, status: 'expired' }));
    else if (polled.status === 'denied') setSession((old) => ({ ...old, status: 'denied' }));
    else if (polled.status === 'pending') {
      if (polled.error === 'slow_down') {
        // GitHub 要求放慢：间隔 +5 秒（上限 30 秒）。只改 ref，不触碰轮询链，
        // 下一次自动查询自然用新间隔——绝不能因间隔变化重建定时器（否则节奏清零又会超频）
        gapRef.current = Math.min(30_000, gapRef.current + 5_000);
      } else if (polled.error) {
        // 其它轮询失败（网络/代理）不中断等待，错误写进状态行可见，恢复后自动继续
        setSession((old) => ({ ...old, message: String(polled.error) }));
      }
    }
  };
  const handlePolledRef = useRef(handlePolled);
  handlePolledRef.current = handlePolled;
  const sendPoll = async () => {
    const key = sessionRef.current?.key;
    if (!key) return null;
    lastPollAtRef.current = Date.now();
    try {
      const polled = await bridge?.pollCopilotDeviceLogin?.(key);
      handlePolledRef.current?.(polled);
      return polled;
    } catch (pollError) {
      const fallback = { status: 'pending', error: pollError?.message || '轮询请求失败' };
      handlePolledRef.current?.(fallback);
      return fallback;
    }
  };
  // 「我已授权」：无倒计时——限频间隔内静默等到允许时刻再发，期间只显示「检测中…」；
  // 结论以页面底部的短暂提示反馈，成功则直接进入第二步（界面切换即是反馈）
  const checkNow = async () => {
    if (checkingRef.current) return;
    checkingRef.current = true;
    setChecking(true);
    try {
      const waitMs = lastPollAtRef.current ? Math.max(0, gapRef.current - (Date.now() - lastPollAtRef.current)) : 0;
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
      if (settledRef.current || (sessionRef.current?.step || 'authorize') !== 'authorize') return;
      const polled = await sendPoll();
      if (polled?.status === 'pending') {
        onToast?.({
          id: Date.now(),
          ok: false,
          message: polled.error === 'slow_down'
            ? '查询太频繁（GitHub 限频），自动轮询稍后会继续'
            : polled.error
              ? `检测失败：${polled.error}`
              : 'GitHub 显示该设备码尚未被授权：请确认浏览器里输入的码与面板当前一致',
        });
      }
    } finally {
      checkingRef.current = false;
      setChecking(false);
    }
  };
  // 自动轮询：自调度链式 setTimeout，间隔取 gapRef 的实时值；首拍就按完整间隔发，
  // 不做提前查询（提前发会被 GitHub 判 slow_down，并连带加长间隔）
  useEffect(() => {
    if (!session?.key || session.step !== 'authorize' || session.status !== 'pending') return undefined;
    let active = true;
    let timer = null;
    const schedule = () => {
      if (!active) return;
      timer = setTimeout(async () => {
        if (!active) return;
        await sendPoll();
        schedule();
      }, gapRef.current + 300); // +300ms 余量：贴着 interval 边界发也可能被判超频
    };
    schedule();
    return () => { active = false; if (timer) clearTimeout(timer); };
    // 刻意不含 gap：间隔变化不得重置轮询链（见 handlePolled 的 slow_down 分支）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.key, session?.step, session?.status, bridge]);
  const status = session?.status || 'pending';
  const step = session?.step || 'authorize';
  const importing = status === 'importing';
  const stale = ['expired', 'denied', 'error'].includes(status);
  const statusCopy = {
    pending: session?.message
      ? `等待授权中…（轮询异常，正在重试：${session.message}；若持续失败请在「设置 → 网络代理」配置代理）`
      : '在打开的 GitHub 页面输入设备码并确认授权',
    denied: '已在 GitHub 拒绝授权，点击刷新重试',
    expired: '设备码已过期，点击刷新',
    error: session?.message || '出错了，请重试',
  }[status] || '';
  const copyUserCode = () => {
    if (!session?.userCode) return;
    navigator.clipboard?.writeText?.(session.userCode).catch(() => {});
  };
  return <>
    <div className="modal-head"><div><h2>{mode === 'relogin' ? '重新授权登录' : '添加 GitHub Copilot'}<TitleHelp>{mode === 'relogin'
      ? 'GitHub 授权已失效：重新走一次设备码授权即可恢复，账号名与标签在第二步可顺手修改。'
      : '设备码授权 GitHub 账号：令牌加密保存在本机，读取 Copilot「补充请求」月度额度（premium requests，每月 1 号重置）。'}</TitleHelp></h2></div></div>
    {step === 'authorize'
      ? <div className="copilot-device-stage">
        <div className={`copilot-code-frame ${stale ? 'stale' : ''}`} role="button" tabIndex={0} title="点击复制设备码" aria-label="复制设备码" onClick={copyUserCode} onKeyDown={(event) => { if (event.key === 'Enter') copyUserCode(); }}>
          <small>设备码（点击复制）</small>
          <b>{session?.userCode || '······-······'}</b>
        </div>
        {stale
          ? <button type="button" className="primary-button copilot-open-button" onClick={start}><RefreshCw size={13} /> 刷新设备码</button>
          : <div className="copilot-stage-actions">
            <button type="button" className="outline-button copilot-open-button" onClick={() => { if (session?.verificationUri) bridge?.openExternal?.(session.verificationUri); }}><ExternalLink size={13} /> 打开 GitHub 授权页</button>
            <button type="button" className="outline-button" disabled={checking} onClick={checkNow} title="已在浏览器完成授权？点击立即向 GitHub 查询该设备码的授权状态">{checking ? '检测中…' : '我已授权'}</button>
          </div>}
        <small className={`kimi-qr-status ${stale ? 'fail' : ''}`}>{statusCopy}</small>
      </div>
      : <div className="kimi-qr-configure">
        <div className="kimi-qr-ok">
          <span className="kimi-qr-done-icon"><Check size={18} /></span>
          <div><b>授权成功</b>{session?.display && <small>标识：{session.display}</small>}</div>
        </div>
        {status === 'error' && <div className="adapter-note update-error"><AlertCircle size={15} /><span>{statusCopy}</span></div>}
        {importing && <div className="adapter-note"><RefreshCw size={15} className="spinning" /><span>正在导入，请稍候…</span></div>}
        <div className="form-grid">
          <label className="field"><span>账号名 <small>留空则用渠道名</small></span><input value={draft.name} onChange={(event) => setDraft((old) => ({ ...old, name: event.target.value }))} placeholder="GitHub Copilot" disabled={importing} /></label>
          <label className="field"><span>标签 <small>逗号分隔，可留空</small></span><input value={draft.tags} onChange={(event) => setDraft((old) => ({ ...old, tags: event.target.value }))} placeholder="可留空，多个用逗号分隔" disabled={importing} /></label>
        </div>
      </div>}
    <div className="modal-actions">
      {step === 'authorize'
        ? <button type="button" className="outline-button" onClick={onExit}>{exitLabel}</button>
        : <>
          <button type="button" className="outline-button" disabled={importing} onClick={start}><RefreshCw size={13} /> 重新授权</button>
          <button type="button" className="primary-button" disabled={importing || status === 'error'} onClick={confirm}>{importing ? '正在导入…' : '完成'}</button>
        </>}
    </div>
  </>;
}

// Kimi 磁贴点开后的登录方式选择：扫码登录（含月订阅额度）/ API Key 登录（无月额度）。
// 两种方式同属 kimi-subscription 渠道：API Key 账号之后可在设置里扫码登录升级（API Key 保留）。
function KimiEntryChooser({ onScan, onApiKey, onBack }) {
  return <>
    <div className="modal-head"><div><h2>添加 Kimi 订阅<TitleHelp>Kimi 渠道两种登录方式：扫码登录读取官方订阅额度（5 小时 / 7 天 / 月）；API Key 登录查用量接口（5 小时 / 7 天，无月额度）。</TitleHelp></h2></div></div>
    <div className="cli-import-stage kimi-entry-stage">
      <button type="button" className="kimi-entry-option" onClick={onScan}>
        <span className="kimi-entry-icon"><QrCode size={18} /></span>
        <span className="kimi-entry-copy"><b>扫码登录</b><small>手机 Kimi App / 微信扫码，含月订阅额度</small></span>
      </button>
      <button type="button" className="kimi-entry-option" onClick={onApiKey}>
        <span className="kimi-entry-icon"><KeyRound size={18} /></span>
        <span className="kimi-entry-copy"><b>API Key 登录</b><small>填写 API Key，无法获取月额度</small></span>
      </button>
      <div className="adapter-note"><AlertCircle size={15} /><span>使用 API Key 登录无法获取到月额度；如需月订阅额度请使用扫码登录（API Key 账号之后也可在「设置 → 账号与凭据」中编辑该账号并扫码登录补全，需为同一账号）。</span></div>
    </div>
    <div className="modal-actions"><button type="button" className="outline-button" onClick={onBack}>返回</button></div>
  </>;
}

// Antigravity 磁贴点开后的登录方式选择：导入本机登录 / 独立登录其他 Google 账号（多账号不切桌面版）。
function AntigravityEntryChooser({ info, already = false, relogin = false, canOauth = false, onLocal, onOauth, onBack }) {
  const localUsable = Boolean(info?.ok && (relogin || !already));
  const localSubtitle = !info?.ok
    ? '未检测到本机登录（凭据管理器 gemini:antigravity）'
    : !relogin && already
      ? `本机登录（${info.display || '已保存'}）已收录；添加第 2 个号请用下方独立登录`
      : `已检测到本机登录：${info.display || '已登录'}`;
  return <>
    <div className="modal-head"><div><h2>{relogin ? '重新登录 Antigravity' : '添加 Antigravity'}<TitleHelp>支持同时监控多个 Antigravity 账号：通过本机 agy CLI（≥1.5.16）隔离读取各自快照的完整付费档额度，互不串号。</TitleHelp></h2></div></div>
    <div className="cli-import-stage kimi-entry-stage">
      <button type="button" className="kimi-entry-option" disabled={!localUsable} onClick={onLocal}>
        <span className="kimi-entry-icon"><Monitor size={18} /></span>
        <span className="kimi-entry-copy"><b>{relogin ? '重新导入本机登录' : '导入本机登录'}</b><small>{localSubtitle}</small></span>
      </button>
      {canOauth && <button type="button" className="kimi-entry-option" onClick={onOauth}>
        <span className="kimi-entry-icon"><Globe size={18} /></span>
        <span className="kimi-entry-copy"><b>{relogin ? '独立登录 Google 账号' : '独立登录其他 Google 账号'}</b><small>通过本机 agy CLI 独立授权，无需切换桌面版当前账号（多账号推荐）</small></span>
      </button>}
      <div className="adapter-note is-info"><ShieldCheck size={15} /><span>多账号查询依赖本机官方 <code>agy</code> CLI（≥1.5.16）在独立临时目录中读取各自快照，不触碰系统凭据管理器，桌面版开不开都能获取完整额度且不会串号。</span></div>
    </div>
    <div className="modal-actions"><button type="button" className="outline-button" onClick={onBack}>{relogin ? '取消' : '返回'}</button></div>
  </>;
}

// Antigravity 独立 Google OAuth 登录面板（agy acp --login，运行于隔离 HOME）：
// 第一步获取 Google 登录链接并粘贴授权码完成换取，第二步设置账号名 / 标签后保存为独立快照。
function AntigravityOAuthPanel({ mode = 'import', reloginAccount = null, onExit, onImported, onFinish, exitLabel = '返回' }) {
  const bridge = window.quotaDesk;
  const [session, setSession] = useState(null); // { key, url, step, status, message, display }
  const [code, setCode] = useState('');
  const [copied, setCopied] = useState(false);
  const [draft, setDraft] = useState(() => mode === 'relogin'
    ? { name: reloginAccount?.name || 'Antigravity', tags: (reloginAccount?.tags || []).join(', ') }
    : { name: 'Antigravity', tags: '' });
  const sessionRef = useRef(null);
  sessionRef.current = session;
  const mountedRef = useRef(true);
  const runIdRef = useRef(0);
  const submittingRef = useRef(false);
  const importingRef = useRef(false);
  const copyTimerRef = useRef(null);
  const onImportedRef = useRef(onImported);
  onImportedRef.current = onImported;
  const onFinishRef = useRef(onFinish);
  onFinishRef.current = onFinish;

  const cancelCurrent = useCallback(() => {
    const key = sessionRef.current?.key;
    if (key && sessionRef.current?.step !== 'done') {
      bridge?.cancelAntigravityLogin?.(key).catch(() => {});
    }
  }, [bridge]);

  const start = useCallback(async () => {
    const runId = ++runIdRef.current;
    cancelCurrent();
    submittingRef.current = false;
    importingRef.current = false;
    setCode('');
    setCopied(false);
    setSession({ key: null, url: '', step: 'authorize', status: 'loading', message: '', display: '' });
    try {
      const created = await bridge?.startAntigravityLogin?.();
      if (!mountedRef.current || runId !== runIdRef.current) {
        if (created?.key) bridge?.cancelAntigravityLogin?.(created.key).catch(() => {});
        return;
      }
      if (!created?.key || !created?.url) throw new Error('未能获取 Google 登录链接');
      setSession({ key: created.key, url: created.url, step: 'authorize', status: 'ready', message: '', display: '' });
    } catch (startError) {
      if (!mountedRef.current || runId !== runIdRef.current) return;
      setSession({ key: null, url: '', step: 'authorize', status: 'error', message: startError?.message || '启动独立登录失败', display: '' });
    }
  }, [bridge, cancelCurrent]);

  useEffect(() => {
    mountedRef.current = true;
    start();
    return () => {
      mountedRef.current = false;
      runIdRef.current += 1;
      if (copyTimerRef.current) { clearTimeout(copyTimerRef.current); copyTimerRef.current = null; }
      cancelCurrent();
    };
  }, [start, cancelCurrent]);

  const submitCode = async (event) => {
    event?.preventDefault?.();
    const trimmed = code.trim();
    if (!trimmed || !session?.key || submittingRef.current || session.status === 'submitting') return;
    submittingRef.current = true;
    setSession((old) => ({ ...old, status: 'submitting', message: '' }));
    try {
      const verified = await bridge?.submitAntigravityLoginCode?.(session.key, trimmed);
      if (!mountedRef.current) return;
      submittingRef.current = false;
      setSession((old) => ({ ...old, step: 'configure', status: 'confirmed', display: verified?.display || '', message: '' }));
    } catch (submitError) {
      submittingRef.current = false;
      if (!mountedRef.current) return;
      // 换取失败时子进程已结束清理，同时清空 key 与旧链接，避免误点已失效的授权页
      setSession((old) => ({ ...old, key: null, url: '', status: 'error', message: submitError?.message || '验证授权码失败，请重新获取链接后再试' }));
    }
  };

  const confirm = async () => {
    if (importingRef.current || !session?.key) return;
    importingRef.current = true;
    setSession((old) => ({ ...old, status: 'importing', message: '' }));
    try {
      const imported = await bridge?.importAntigravityLogin?.(session.key, {
        ...(mode === 'relogin' ? { accountId: reloginAccount?.id } : {}),
        name: String(draft.name || '').trim(),
        tags: String(draft.tags || '').split(',').map((tag) => tag.trim()).filter(Boolean),
      });
      if (!mountedRef.current) return;
      if (imported?.duplicate) {
        importingRef.current = false;
        setSession((old) => ({ ...old, key: null, status: 'error', message: `该 Google 账号已收录在账号「${imported.name}」中，请换一个账号重新登录` }));
        return;
      }
      if (sessionRef.current) sessionRef.current = { ...sessionRef.current, step: 'done', status: 'done' };
      setSession((old) => ({ ...old, step: 'done', status: 'done' }));
      onImportedRef.current?.('antigravity', imported);
      onFinishRef.current?.();
    } catch (importError) {
      if (!mountedRef.current) return;
      importingRef.current = false;
      setSession((old) => ({ ...old, status: 'error', message: importError?.message || '导入失败，请重试' }));
    }
  };

  const step = session?.step || 'authorize';
  const status = session?.status || 'loading';
  const busy = status === 'loading' || status === 'submitting' || status === 'importing';
  const formId = 'antigravity-oauth-form';

  return <>
    <div className="modal-head"><div><h2>{mode === 'relogin' ? '重新登录 Antigravity' : '独立登录 Antigravity'}<TitleHelp>通过本机 agy CLI 在隔离目录发起 Google 授权：浏览器中可选择任意 Google 账号，授权完成后把页面显示的授权码或完整回调链接粘贴回来即可，不影响桌面版当前登录。</TitleHelp></h2></div></div>
    {step === 'authorize'
      ? <form id={formId} className="cli-import-stage agy-oauth-stage" onSubmit={submitCode}>
        {status === 'loading'
          ? <div className="settings-empty agy-oauth-loading"><RefreshCw size={15} className="spinning" /><span>正在通过本机 agy CLI 获取 Google 登录链接…</span></div>
          : <>
            {session?.url && <>
              <div className="agy-oauth-card">
                <div className="agy-oauth-card-copy">
                  <b>第 1 步：打开浏览器完成 Google 授权</b>
                  <small>可自由选择任意 Google 账号，不影响桌面版当前登录</small>
                </div>
                <div className="agy-oauth-actions">
                  <button type="button" className="primary-button" onClick={() => bridge?.openExternal?.(session.url)}><ExternalLink size={13} /> 打开 Google 登录页</button>
                  <button type="button" className="outline-button" onClick={() => { navigator.clipboard?.writeText?.(session.url).catch(() => {}); setCopied(true); if (copyTimerRef.current) clearTimeout(copyTimerRef.current); copyTimerRef.current = setTimeout(() => { if (mountedRef.current) setCopied(false); }, 1800); }}><Copy size={13} /> {copied ? '已复制' : '复制链接'}</button>
                </div>
              </div>
              <label className="field agy-oauth-field">
                <span>第 2 步：粘贴授权码或回调链接 <small>完成授权后复制粘贴到这里</small></span>
                <input value={code} onChange={(event) => setCode(event.target.value)} placeholder="粘贴授权码（如 4/0A...）或完整回调地址" disabled={busy || !session?.key} />
              </label>
            </>}
            {status === 'submitting' && <div className="adapter-note is-info"><RefreshCw size={15} className="spinning" /><span>正在向 Google 换取令牌，请稍候…</span></div>}
            {status === 'error' && <div className="adapter-note update-error"><AlertCircle size={15} /><span>{session?.message}</span></div>}
          </>}
      </form>
      : <div className="kimi-qr-configure">
        <div className="kimi-qr-ok">
          <span className="kimi-qr-done-icon"><Check size={18} /></span>
          <div><b>Google 授权成功</b>{session?.display && <small>标识：{session.display}</small>}</div>
        </div>
        {status === 'error' && <div className="adapter-note update-error"><AlertCircle size={15} /><span>{session?.message}</span></div>}
        {status === 'importing' && <div className="adapter-note is-info"><RefreshCw size={15} className="spinning" /><span>正在保存快照并刷新额度，请稍候…</span></div>}
        <div className="form-grid">
          <label className="field"><span>账号名 <small>留空则用渠道名</small></span><input value={draft.name} onChange={(event) => setDraft((old) => ({ ...old, name: event.target.value }))} placeholder="Antigravity" disabled={status === 'importing'} /></label>
          <label className="field"><span>标签 <small>逗号分隔，可留空</small></span><input value={draft.tags} onChange={(event) => setDraft((old) => ({ ...old, tags: event.target.value }))} placeholder="可留空，多个用逗号分隔" disabled={status === 'importing'} /></label>
        </div>
      </div>}
    <div className="modal-actions">
      {step === 'authorize'
        ? <>
          <button type="button" className="outline-button" disabled={status === 'submitting'} onClick={() => { cancelCurrent(); onExit(); }}>{exitLabel}</button>
          {(status === 'error' || !session?.key) && status !== 'loading' && <button type="button" className="outline-button" onClick={start}><RefreshCw size={13} /> 重新获取链接</button>}
          <button type="submit" form={formId} className="primary-button" disabled={busy || !session?.key || !code.trim()}>{status === 'submitting' ? '正在验证…' : '下一步'}</button>
        </>
        : <>
          <button type="button" className="outline-button" disabled={status === 'importing'} onClick={start}><RefreshCw size={13} /> 重新登录</button>
          <button type="button" className="primary-button" disabled={status === 'importing' || status === 'error'} onClick={confirm}>{status === 'importing' ? '正在导入…' : '完成'}</button>
        </>}
    </div>
  </>;
}

function ImportCliLoginModal({ accounts, providers, reloginAccount = null, onClose, onImported, onSaveAccount, onTestDraft, onToast = null, providerOrder = null, onReorderProviders = null }) {
  const bridge = window.quotaDesk;
  const [logins, setLogins] = useState(null);
  const [error, setError] = useState('');
  const [importing, setImporting] = useState(null);
  const [imported, setImported] = useState({});
  // Kimi 订阅：同一个弹窗内切换视图（列表 ↔ 登录方式选择 ↔ 扫码 / API Key 表单），窗口尺寸恒定不变
  const [kimiEntry, setKimiEntry] = useState(null); // null | 'choose' | 'qr' | 'apikey'
  // Antigravity：支持本机登录导入 + 独立 Google OAuth（多账号不切桌面版）
  const [antigravityEntry, setAntigravityEntry] = useState(() => (reloginAccount?.providerId === 'antigravity' ? 'choose' : null)); // null | 'choose' | 'oauth'
  const [mimoLoginOpen, setMimoLoginOpen] = useState(false);
  // GitHub Copilot 设备码：与 Kimi 同一模式，列表只是入口，点击进入授权视图（同窗口）
  const [copilotOpen, setCopilotOpen] = useState(false);
  // CLI 渠道与 Kimi 同一模式：列表只是入口，点击进入渠道详情视图（同窗口）填写信息再导入
  const reloginKind = reloginAccount && reloginAccount.providerId !== 'antigravity'
    ? (CLI_LOGIN_KINDS.find((channel) => channel.providerId === reloginAccount.providerId)?.kind || null)
    : null;
  const [selectedKind, setSelectedKind] = useState(reloginKind);
  // API / 中转类厂商磁贴：点击进入固定厂商表单（厂商不可再切换，标题即厂商名）
  const [apiProviderId, setApiProviderId] = useState(null);
  // 每个渠道的导入草稿：账号名默认就是渠道名（如 Codex），标签默认留空；重新导入时保留原账号信息
  const [drafts, setDrafts] = useState({});
  // 磁贴拖拽排序：与总览卡片同一套 pointer 拖拽方案；拖动状态的项上浮，松手落位后持久化
  const [dragId, setDragId] = useState(null);
  const [overId, setOverId] = useState(null);
  const dragMovedRef = useRef(false);
  const gridRef = useRef(null);
  useEffect(() => {
    let active = true;
    bridge?.readCliLogins?.().then((result) => { if (active) setLogins(result || {}); }).catch((scanError) => { if (active) setError(scanError.message); });
    return () => { active = false; };
  }, []);
  const collected = useMemo(() => new Set(accounts.filter((account) => account.cliAuthSource === 'snapshot' && account.cliFingerprint && account.id !== reloginAccount?.id).map((account) => `${account.providerId}|${account.cliFingerprint}`)), [accounts, reloginAccount]);
  const importingRef = useRef(false);
  const importOne = async (channel, draft) => {
    if (importingRef.current) return;
    importingRef.current = true;
    setImporting(channel.kind);
    setError('');
    try {
      const result = await bridge.importCliLogin(channel.kind, {
        ...(reloginAccount?.id ? { accountId: reloginAccount.id } : {}),
        name: String(draft?.name || '').trim(),
        tags: String(draft?.tags || '').split(',').map((tag) => tag.trim()).filter(Boolean),
      });
      setImported((old) => ({ ...old, [channel.kind]: true }));
      onImported(channel.kind, result);
      setSelectedKind(null);
    } catch (importError) { setError(importError.message); }
    finally { importingRef.current = false; setImporting(null); }
  };
  // 磁贴渠道清单：默认顺序 = CLI 订阅 → Copilot → DeepSeek → Z.ai → Kimi 订阅 → MiniMax → Grok Bot → Xiaomi MiMo → wlbclub
  // → 其它 API / 中转厂商；用户拖过的自定义顺序（settings.providerOrder）叠在最前
  const tiles = useMemo(() => {
    const apiDefaults = new Map(['deepseek', 'zai', 'minimax', 'wlb'].map((id, index) => [id, index]));
    const apiProviders = (providers || [])
      .filter((provider) => !isCliProvider(provider) && provider.id !== 'mimo')
      .sort((left, right) => (apiDefaults.get(left.id) ?? 99) - (apiDefaults.get(right.id) ?? 99));
    const all = [
      ...CLI_LOGIN_KINDS,
      ...(bridge?.startCopilotDeviceLogin ? [{ kind: 'copilot', name: 'GitHub Copilot', providerId: 'copilot', copilot: true }] : []),
      ...apiProviders.map((provider) => ({ kind: provider.id, name: provider.name, providerId: provider.id, api: true })),
    ];
    const kimiTile = bridge?.startKimiQrLogin ? [{ kind: 'kimi-subscription', name: 'Kimi 订阅', providerId: 'kimi-subscription', kimi: true }] : [];
    // Kimi 订阅排在 MiniMax 之前（用户指定：第八位）；API 列表里 MiniMax 默认第三位 → 插到它前面
    const minimaxIndex = all.findIndex((channel) => channel.kind === 'minimax');
    if (minimaxIndex >= 0) all.splice(minimaxIndex, 0, ...kimiTile);
    else all.push(...kimiTile);
    // MiMo 与 Kimi 同为「先登录后建号」渠道：浏览器登录小米账号，先入列表占位（最终位置在下方调整）
    const mimoTile = bridge?.startMimoLogin ? [{ kind: 'mimo', name: 'Xiaomi MiMo', providerId: 'mimo', mimo: true }] : [];
    if (minimaxIndex >= 0) all.splice(all.findIndex((channel) => channel.kind === 'minimax') + 1, 0, ...mimoTile);
    else all.push(...mimoTile);
    // Grok Bot 默认排在 wlbclub 前面（用户指定）：从 CLI 订阅段挪出，插到 wlb 磁贴之前；
    // wlb 不在列表时退回 CLI 段原位。已保存自定义顺序时，未记录项按稳定排序保持该相对位
    const grokBotIndex = all.findIndex((channel) => channel.kind === 'grokbot');
    if (grokBotIndex >= 0) {
      const [grokBotTile] = all.splice(grokBotIndex, 1);
      const wlbIndex = all.findIndex((channel) => channel.kind === 'wlb');
      if (wlbIndex >= 0) all.splice(wlbIndex, 0, grokBotTile);
      else all.splice(grokBotIndex, 0, grokBotTile);
    }
    // Xiaomi MiMo 也默认排在 wlbclub 前面（用户指定）：从 MiniMax 之后挪到 wlb 磁贴之前，
    // 紧跟 Grok Bot；wlb 不在列表时保持紧跟 MiniMax 的原位
    const mimoIndex = all.findIndex((channel) => channel.kind === 'mimo');
    if (mimoIndex >= 0) {
      const [mimoMoved] = all.splice(mimoIndex, 1);
      const wlbIndex = all.findIndex((channel) => channel.kind === 'wlb');
      if (wlbIndex >= 0) all.splice(wlbIndex, 0, mimoMoved);
      else all.splice(mimoIndex, 0, mimoMoved);
    }
    if (!Array.isArray(providerOrder) || !providerOrder.length) return all;
    const orderIndex = new Map(providerOrder.map((id, index) => [id, index]));
    return [...all].sort((left, right) => {
      const leftIndex = orderIndex.has(left.kind) ? orderIndex.get(left.kind) : Number.MAX_SAFE_INTEGER;
      const rightIndex = orderIndex.has(right.kind) ? orderIndex.get(right.kind) : Number.MAX_SAFE_INTEGER;
      return leftIndex - rightIndex;
    });
  }, [providers, providerOrder, bridge]);
  const tileIdAt = (clientX, clientY) => {
    for (const el of document.elementsFromPoint?.(clientX, clientY) || []) {
      const id = el.closest?.('.import-tile')?.dataset?.providerId;
      if (id) return id;
    }
    return null;
  };
  const applyTileOrder = (fromId, toId) => {
    const order = tiles.map((channel) => channel.kind);
    const fromIndex = order.indexOf(fromId);
    const toIndex = order.indexOf(toId);
    if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return;
    order.splice(toIndex, 0, ...order.splice(fromIndex, 1));
    onReorderProviders?.(order);
  };
  const onTilePointerDown = (event, channel) => {
    if (!onReorderProviders || event.button !== 0) return;
    const id = channel.kind;
    const startX = event.clientX;
    const startY = event.clientY;
    dragMovedRef.current = false;
    const move = (moveEvent) => {
      if (!dragMovedRef.current && Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 6) return;
      if (!dragMovedRef.current) { dragMovedRef.current = true; setDragId(id); }
      const targetId = tileIdAt(moveEvent.clientX, moveEvent.clientY);
      setOverId(targetId && targetId !== id ? targetId : null);
    };
    const up = (upEvent) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      const targetId = tileIdAt(upEvent.clientX, upEvent.clientY);
      if (dragMovedRef.current && targetId && targetId !== id) applyTileOrder(id, targetId);
      setDragId(null);
      setOverId(null);
      // 拖拽结束的一拍内屏蔽磁贴的 click，避免松手被当成点击打开详情
      if (dragMovedRef.current) setTimeout(() => { dragMovedRef.current = false; }, 0);
    };
    const cancel = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      setDragId(null);
      setOverId(null);
      dragMovedRef.current = false;
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
  };
  const selected = tiles.find((channel) => channel.kind === selectedKind && !channel.kimi && !channel.copilot && !channel.api && !channel.mimo) || null;
  return <div className="modal-backdrop" onClick={onClose}><div className="modal compact-modal import-modal kimi-qr-modal import-window" onClick={(event) => event.stopPropagation()}>
    {antigravityEntry === 'choose'
      ? <AntigravityEntryChooser
        info={(logins || {}).antigravity || { ok: false }}
        already={collected.has(`antigravity|${(logins || {}).antigravity?.fingerprint}`)}
        relogin={reloginAccount?.providerId === 'antigravity'}
        canOauth={Boolean(bridge?.startAntigravityLogin)}
        onLocal={() => { setError(''); setAntigravityEntry(null); setSelectedKind('antigravity'); }}
        onOauth={() => { setError(''); setAntigravityEntry('oauth'); }}
        onBack={() => (reloginAccount?.providerId === 'antigravity' ? onClose() : setAntigravityEntry(null))}
      />
      : antigravityEntry === 'oauth'
      ? <AntigravityOAuthPanel
        mode={reloginAccount?.providerId === 'antigravity' ? 'relogin' : 'import'}
        reloginAccount={reloginAccount?.providerId === 'antigravity' ? reloginAccount : null}
        exitLabel="返回"
        onExit={() => setAntigravityEntry('choose')}
        onFinish={() => { setAntigravityEntry(null); if (reloginAccount?.providerId === 'antigravity') onClose(); }}
        onImported={(_kind, result) => {
          onImported('antigravity', result);
        }}
      />
      : mimoLoginOpen
      ? <MimoBrowserLoginPanel mode="import" exitLabel="返回" onExit={() => setMimoLoginOpen(false)} onFinish={() => setMimoLoginOpen(false)} onImported={(_kind, result) => {
        setImported((old) => ({ ...old, mimo: true }));
        onImported('mimo', result);
      }} />
      : kimiEntry === 'choose'
      ? <KimiEntryChooser onScan={() => setKimiEntry('qr')} onApiKey={() => setKimiEntry('apikey')} onBack={() => setKimiEntry(null)} />
      : kimiEntry === 'qr'
      ? <KimiQrPanel mode="import" exitLabel="返回" onExit={() => setKimiEntry('choose')} onFinish={() => setKimiEntry(null)} onImported={(_kind, result) => {
        setImported((old) => ({ ...old, 'kimi-subscription': true }));
        onImported('kimi-subscription', result);
      }} />
      : kimiEntry === 'apikey'
      ? <AccountModalV2 providers={providers} fixedProviderId="kimi-subscription" embedded onBack={() => setKimiEntry('choose')} onClose={onClose} onSave={onSaveAccount} onTestDraft={onTestDraft} />
      : copilotOpen
        ? <CopilotDevicePanel mode="import" exitLabel="返回" onExit={() => setCopilotOpen(false)} onFinish={onClose} onToast={onToast} onImported={(_kind, result) => {
          setImported((old) => ({ ...old, copilot: true }));
          onImported('copilot', result);
        }} />
        : apiProviderId
          ? <AccountModalV2 providers={providers} fixedProviderId={apiProviderId} embedded onBack={() => setApiProviderId(null)} onClose={onClose} onSave={onSaveAccount} onTestDraft={onTestDraft} />
          : selected
          ? (() => {
            const channel = selected;
            const info = (logins || {})[channel.kind] || { ok: false };
            const detecting = !logins && !error;
            const reloginChannel = reloginAccount && (reloginAccount.providerId === channel.providerId);
            const draft = drafts[channel.kind] || { name: reloginChannel ? reloginAccount.name : channel.name, tags: reloginChannel ? (reloginAccount.tags || []).join(', ') : '' };
            const updateDraft = (patch) => setDrafts((old) => ({ ...old, [channel.kind]: { ...draft, ...patch } }));
            const busy = importing === channel.kind;
            return <>
              <div className="modal-head"><div><h2>{reloginChannel ? `重新导入 ${channel.name}` : `添加 ${channel.name}`}<TitleHelp>{channel.hint}：把本机登录保存为独立账号快照，令牌自动续期，不受 cc-switch 切换影响。</TitleHelp></h2></div></div>
              <div className="cli-import-stage">
                {detecting
                  ? <div className="settings-empty">正在检测本机 CLI 登录…</div>
                  : <div className={`kimi-qr-ok ${info.ok ? '' : 'duplicate'}`}>
                    <span className={`kimi-qr-done-icon ${info.ok ? '' : 'duplicate'}`}>{info.ok ? <Check size={18} /> : <AlertCircle size={18} />}</span>
                    <div><b>{info.ok ? '已检测到本机登录' : '未检测到本机登录'}</b><small>{info.ok ? `标识：${info.display || '已登录'}` : `请先完成${channel.hint}（${channel.path}），再回来导入`}</small></div>
                  </div>}
                {channel.kind === 'claude' && !reloginChannel && <div className="adapter-note"><AlertCircle size={15} /><span>Claude 官方登录不支持多设备同时保活：续期凭据每次刷新都会轮换，在其它设备登录同一账号会使这里失效（届时重新导入即可）。本机 Claude Code 登录同一账号时，此处会自动跟随其凭据并代为保活。</span></div>}
                {error && <div className="adapter-note update-error"><AlertCircle size={15} /><span>{error}</span></div>}
                {busy && <div className="adapter-note"><RefreshCw size={15} className="spinning" /><span>正在导入，请稍候…</span></div>}
                <div className="form-grid">
                  <label className="field"><span>账号名 <small>留空则用渠道名</small></span><input value={draft.name} onChange={(event) => updateDraft({ name: event.target.value })} placeholder={channel.name} disabled={busy} /></label>
                  <label className="field"><span>标签 <small>逗号分隔，可留空</small></span><input value={draft.tags} onChange={(event) => updateDraft({ tags: event.target.value })} placeholder="可留空，多个用逗号分隔" disabled={busy} /></label>
                </div>
              </div>
              <div className="modal-actions">
                <button type="button" className="outline-button" disabled={busy} onClick={() => { setError(''); if (channel.kind === 'antigravity') { setSelectedKind(null); setAntigravityEntry('choose'); } else if (reloginChannel) onClose(); else setSelectedKind(null); }}>{channel.kind === 'antigravity' ? '返回' : (reloginChannel ? '取消' : '返回')}</button>
                <button type="button" className="primary-button" disabled={detecting || !info.ok || busy} onClick={() => importOne(channel, draft)}>{busy ? '正在导入…' : (reloginChannel ? '重新导入' : '完成导入')}</button>
              </div>
            </>;
          })()
          : <>
            <div className="modal-head"><div><h2>{reloginAccount ? '重新导入订阅登录' : '添加账号'}<TitleHelp>官方订阅渠道自动连接本机登录（CLI 快照 / 扫码 / 设备码），令牌自动续期；API / 中转厂商填写地址与凭据。拖动磁贴可调整顺序。</TitleHelp></h2></div></div>
          {error && <div className="adapter-note update-error"><AlertCircle size={15} /><span>{error}</span></div>}
          {!logins && !error && <div className="settings-empty">正在检测本机 CLI 登录…</div>}
          {logins && <div className="import-grid" ref={gridRef}>{tiles.map((channel) => {
            const provider = providers?.find((item) => item.id === channel.providerId);
            const tileProps = {
              'data-provider-id': channel.kind,
              className: `import-tile ${dragId === channel.kind ? 'is-dragging' : ''} ${overId === channel.kind ? 'is-over' : ''}`,
              onPointerDown: (event) => onTilePointerDown(event, channel),
            };
            if (channel.kimi) {
              const done = imported['kimi-subscription'];
              const title = done ? 'Kimi 订阅 · 本次已导入' : 'Kimi 订阅 · 扫码登录含月订阅额度，也可 API Key 登录（无月额度），点击选择';
              return <button key={channel.kind} type="button" {...tileProps} className={`${tileProps.className} ${done ? 'is-disabled' : ''}`} title={title} aria-label={title} onClick={() => { if (!done && !dragMovedRef.current) setKimiEntry('choose'); }}>
                <Logo provider={provider} interactive={false} />
              </button>;
            }
            if (channel.mimo) {
              const done = imported.mimo;
              const title = done ? 'Xiaomi MiMo · 本次已导入' : 'Xiaomi MiMo Token Plan · 浏览器登录小米账号，读取套餐 Credits 额度（自动区分包月 / 包年），点击登录';
              return <button key={channel.kind} type="button" {...tileProps} className={`${tileProps.className} ${done ? 'is-disabled' : ''}`} title={title} aria-label={title} onClick={() => { if (!done && !dragMovedRef.current) { setError(''); setMimoLoginOpen(true); } }}>
                <Logo provider={provider} interactive={false} />
              </button>;
            }
            if (channel.copilot) {
              const done = imported.copilot;
              const title = done ? 'GitHub Copilot · 本次已导入' : 'GitHub Copilot · 设备码授权 GitHub 账号，读取「补充请求」月度额度，点击导入';
              return <button key={channel.kind} type="button" {...tileProps} className={`${tileProps.className} ${done ? 'is-disabled' : ''}`} title={title} aria-label={title} onClick={() => { if (!done && !dragMovedRef.current) setCopilotOpen(true); }}>
                <Logo provider={provider} interactive={false} />
              </button>;
            }
            if (channel.api) {
              const title = `${channel.name} · API / 中转接口，填写地址与凭据`;
              return <button key={channel.kind} type="button" {...tileProps} title={title} aria-label={title} onClick={() => { if (!dragMovedRef.current) { setError(''); setApiProviderId(channel.kind); } }}>
                <Logo provider={provider} interactive={false} />
              </button>;
            }
            const info = (logins || {})[channel.kind] || { ok: false };
            const already = collected.has(`${channel.kind}|${info.fingerprint}`);
            if (channel.kind === 'antigravity' && bridge?.startAntigravityLogin) {
              const title = info.ok
                ? (already
                  ? `${channel.name} · 本机登录（${info.display || '已保存'}）已收录，点击可独立登录第 2 个 Google 账号`
                  : `${channel.name} · 已检测到本机登录（${info.display || '已登录'}），点击导入或独立登录多账号`)
                : `${channel.name} · 点击独立登录 Google 账号（支持多账号同时监控）`;
              return <button key={channel.kind} type="button" {...tileProps} title={title} aria-label={title} onClick={() => { if (!dragMovedRef.current) { setError(''); setAntigravityEntry('choose'); } }}>
                <Logo provider={provider} interactive={false} />
              </button>;
            }
            const done = imported[channel.kind] || already;
            const reloginChannel = reloginAccount && (reloginAccount.providerId === channel.providerId);
            const usable = info.ok && !done;
            const title = done
              ? (already ? `${channel.name} · 该登录已收录（标识：${info.display || '已保存'}），无需重复导入` : `${channel.name} · 本次已导入`)
              : info.ok
                ? `${channel.name} · ${channel.hint}（标识：${info.display || '已登录'}），点击${reloginChannel ? '重新导入' : '导入'}`
                : `${channel.name} · 未检测到本机登录：请先完成${channel.hint}（${channel.path}）`;
            return <button key={channel.kind} type="button" {...tileProps} className={`${tileProps.className} ${usable ? '' : 'is-disabled'}`} title={title} aria-label={title} onClick={() => { if (usable && !dragMovedRef.current) { setError(''); setSelectedKind(channel.kind); } }}>
              <Logo provider={provider} interactive={false} />
            </button>;
          })}</div>}
          <div className="modal-actions"><button type="button" className="primary-button" onClick={onClose}>退出</button></div>
        </>}
  </div></div>;
}


// 首次使用引导向导：只在「从未完成引导 且 还没有任何账号」时全屏出现。
// 五步：欢迎 → 选主题 → 从 cc-switch 导入（无 cc-switch 时整步省略）→ 接入账号 → 完成。
// 导入步在前、接入步在后：先引导迁移，再在接入步回显结果并按需手动添加。
// 完成或跳过后写入 settings.onboarded = true 永久标记；之后想再看可从设置里重开。
const ONBOARD_STEPS = [
  { key: 'welcome', label: '欢迎' },
  { key: 'theme', label: '外观' },
  { key: 'ccswitch', label: '从 cc-switch 导入' },
  { key: 'connect', label: '接入账号' },
  { key: 'done', label: '完成' },
];

// 网页演示模式没有 Electron 桥，用一份结构与主进程扫描结果一致的模拟数据驱动导入步：
// 三条可导入，另有一条与已有账号重复、一条本批次内重复，外加一条厂商不支持，用于展示不可导入的分组
const ONBOARD_CCSWITCH_MOCK = {
  candidates: [
    { key: 'zai:mock-1', providerId: 'zai', providerName: 'Z.ai / 智谱', name: 'Z.ai 主力', kind: 'key', keyTail: 'sk-…a1b2' },
    { key: 'deepseek:mock-2', providerId: 'deepseek', providerName: 'DeepSeek API', name: 'DeepSeek 余额', kind: 'key', keyTail: 'sk-…c3d4' },
    { key: 'codex:mock-3', providerId: 'codex', providerName: 'Codex', name: 'Codex 官方登录', kind: 'oauth', oauthDisplay: 'hello@northstar.dev' },
    { key: 'kimi:mock-6', providerId: 'kimi-subscription', providerName: 'Kimi 订阅', name: 'Kimi 月订阅', kind: 'oauth', oauthDisplay: '159****8821' },
    { key: 'minimax:mock-7', providerId: 'minimax', providerName: 'MiniMax Coding Plan', name: 'MiniMax 编程套餐', kind: 'key', keyTail: 'sk-…7c8d' },
    { key: 'kimi:mock-4', providerId: 'kimi-subscription', providerName: 'Kimi 订阅', name: 'Kimi 中转', kind: 'key', keyTail: 'sk-…e5f6', duplicateOfExisting: true },
    { key: 'wlb:mock-5', providerId: 'wlb', providerName: 'WLB Club', name: 'WLB 共享', kind: 'key', keyTail: 'sk-…9f0a', duplicateInBatch: true },
  ],
  unsupported: [{ name: 'Gemini CLI（cc-switch 中缺少凭据字段）' }, { name: '某中转站（厂商未适配）' }],
};

function OnboardingWizard({ settings, setSettings, accounts, providers, ccswitchAvailable, onOpenImport, onApplyCcswitch, onDeleteAccount, onFinish }) {
  const [step, setStep] = useState(0);
  const accountsCount = accounts.length;
  const theme = settings.theme === 'light' ? 'light' : 'dark';
  const pickTheme = (value) => setSettings((old) => ({ ...old, theme: value }));
  // cc-switch 不可用时（纯网页模式）整步省略，进度点与前后导航都跟着少一个
  const steps = ccswitchAvailable ? ONBOARD_STEPS : ONBOARD_STEPS.filter((item) => item.key !== 'ccswitch');
  const stepKey = steps[step]?.key;
  const goTo = (key) => { const index = steps.findIndex((item) => item.key === key); if (index >= 0) setStep(index); };
  // 导入步：进入时读一次 cc-switch 扫描结果（网页演示模式用等价结构的模拟数据），
  // 可导入项默认全选，重复 / 不支持的项只在下方作为说明列出
  const bridge = window.quotaDesk;
  const [scan, setScan] = useState(null);
  const [scanError, setScanError] = useState('');
  const [picked, setPicked] = useState({});
  const [importing, setImporting] = useState(false);
  useEffect(() => {
    if (stepKey !== 'ccswitch' || scan) return undefined;
    let active = true;
    const load = bridge?.scanCcswitchImport ? bridge.scanCcswitchImport() : Promise.resolve(ONBOARD_CCSWITCH_MOCK);
    load.then((result) => {
      if (!active) return;
      if (result?.error) { setScanError(result.error); return; }
      setScan(result);
      const defaults = {};
      for (const item of result.candidates || []) if (!item.duplicateOfExisting && !item.duplicateInBatch) defaults[item.key] = true;
      setPicked(defaults);
    }).catch((error) => { if (active) setScanError(error.message); });
    return () => { active = false; };
  }, [stepKey, scan]);
  const candidates = scan?.candidates || [];
  const importable = candidates.filter((item) => !item.duplicateOfExisting && !item.duplicateInBatch);
  const blocked = [
    ...candidates.filter((item) => item.duplicateOfExisting || item.duplicateInBatch).map((item) => ({ ...item, reason: item.duplicateOfExisting ? '本机已有该凭据' : '本次重复' })),
    ...(scan?.unsupported || []).map((item) => ({ key: `unsupported:${item.name}`, name: item.name, reason: '暂不支持' })),
  ];
  const pickedCount = importable.filter((item) => picked[item.key]).length;
  const applyImport = async () => {
    const chosen = importable.filter((item) => picked[item.key]);
    if (!chosen.length) { goTo('connect'); return; }
    setImporting(true);
    setScanError('');
    try {
      await onApplyCcswitch(chosen.map((item) => item.key), chosen);
      goTo('connect');
    } catch (error) { setScanError(error.message); } finally { setImporting(false); }
  };

  // 记住进入引导时的账号数：完成步据此区分「刚接入第一个账号」与「从设置里重看引导」
  const initialCountRef = useRef(accountsCount);
  const justConnected = initialCountRef.current === 0 && accountsCount > 0;
  // 引导过程中导入成功（账号 0 → 有）时自动前进：在导入步就去看接入结果，在接入步则直接收尾。
  // 用上一次的账号数判断“刚变有”，从设置里重开引导时本来就有账号，不会一打开就被推走。
  const prevCountRef = useRef(accountsCount);
  useEffect(() => {
    const was = prevCountRef.current;
    prevCountRef.current = accountsCount;
    if (was !== 0 || accountsCount === 0) return;
    if (stepKey === 'ccswitch') goTo('connect');
    else if (stepKey !== 'done') goTo('done');
  }, [accountsCount]);
  return <div className="onboard-shell">
    <div className="onboard-card">
      {/* 进度点：四 / 五步共用同一行，固定卡片顶部 */}
      <div className="onboard-steps" aria-label="引导进度">
        {steps.map((item, index) => <span key={item.key} className={`onboard-dot ${index < step ? 'past' : ''} ${index === step ? 'active' : ''}`} title={item.label} />)}
      </div>

      {(stepKey === 'welcome' || stepKey === 'done')
        /* 欢迎页 / 完成页：图标、标题、副标题、按钮作为同一个 group 整体垂直居中，间距固定，
           两页图标外框都是 80px，所以按钮落点完全一致 */
        ? <div className="onboard-body is-hero">
          <div className="onboard-group">
            {stepKey === 'welcome'
              ? <div className="onboard-hero"><img src="./quota-desk.svg" alt="Quota Desk" /></div>
              : <div className="onboard-hero onboard-hero-done"><span><Check size={30} /></span></div>}
            <h1>{stepKey === 'welcome' ? '欢迎使用 Quota Desk' : (justConnected ? '账号已接入，一切就绪' : '设置完成')}</h1>
            <p className="onboard-sub">{stepKey === 'welcome'
              ? '一个运行在桌面上的 Coding Plan 额度监控小工具'
              : (justConnected ? '额度正在后台刷新，稍等片刻即可在总览中看到数据' : '之后可以通过设置随时添加账号')}</p>
            <button type="button" className="primary-button onboard-cta" onClick={stepKey === 'welcome' ? () => goTo('theme') : onFinish}>{stepKey === 'welcome' ? '开始设置' : '开始使用'}</button>
          </div>
        </div>
        /* 其余步骤：标题副标题固定顶部，中间内容区自适应，导航按钮固定托底 */
        : <>
          <div className="onboard-head">
            {stepKey === 'theme' && <>
              <h1>选择喜欢的外观</h1>
              <p className="onboard-sub">主窗口与桌面浮窗会同步应用，之后可以随时在设置中更换</p>
            </>}
            {stepKey === 'connect' && <>
              <h1>接入你的账号</h1>
              <p className="onboard-sub">{accountsCount === 0 ? '还没有账号，点右上角 + 手动添加' : `已成功接入 ${accountsCount} 个账号，你可以继续添加或直接下一步`}</p>
            </>}
            {stepKey === 'ccswitch' && <>
              <h1>从 cc-switch 导入</h1>
              <p className="onboard-sub">勾选要迁移的账号，凭据仍加密保存在本机</p>
            </>}
          </div>
          <div className={`onboard-body${stepKey === 'connect' ? ' is-connect' : ''}${stepKey === 'ccswitch' ? ' is-ccswitch' : ''}`}>
            {stepKey === 'theme' && <div className="onboard-theme-grid" role="radiogroup" aria-label="界面主题">
              <button type="button" role="radio" aria-checked={theme === 'dark'} className={`onboard-theme-card ${theme === 'dark' ? 'selected' : ''}`} onClick={() => pickTheme('dark')}>
                <span className="onboard-theme-preview preview-dark"><i /><i /><i /></span>
                <b>暗色</b><small>夜间编码，柔和护眼</small>
                {theme === 'dark' && <span className="onboard-theme-check"><Check size={13} /></span>}
              </button>
              <button type="button" role="radio" aria-checked={theme === 'light'} className={`onboard-theme-card ${theme === 'light' ? 'selected' : ''}`} onClick={() => pickTheme('light')}>
                <span className="onboard-theme-preview preview-light"><i /><i /><i /></span>
                <b>亮色</b><small>白天使用，清爽通透</small>
                {theme === 'light' && <span className="onboard-theme-check"><Check size={13} /></span>}
              </button>
            </div>}
            {stepKey === 'connect' && <>
              {/* 展示区：右上角是手动添加入口，下面是账号网格（或空态占位）；
                  网格最高 140px，账号更多时在网格内部滚动 */}
              <div className="onboard-slots">
                <div className="onboard-slots-bar">
                  <button type="button" className="onboard-slots-add" title="手动添加账号" aria-label="手动添加账号" onClick={onOpenImport}><Plus size={14} /></button>
                </div>
                {accountsCount === 0
                  ? <div className="onboard-empty">
                    <CircleGauge size={24} />
                    <span>暂无账号</span>
                  </div>
                  : <div className="onboard-grid">
                    {accounts.map((account) => {
                      const provider = providers.find((item) => item.id === account.providerId);
                      return <div className="onboard-cell" key={account.id}>
                        <Logo provider={provider} size="sm" interactive={false} />
                        <b title={account.name}>{account.name}</b>
                        {/* 默认只露一个状态圆点；悬停整格时它平滑换成垃圾桶，点掉即删（仍走应用的确认弹窗） */}
                        <button type="button" className="onboard-cell-remove" title={`删除 ${account.name}`} aria-label={`删除 ${account.name}`} onClick={() => onDeleteAccount(account)}>
                          <i className={`onboard-cell-dot${account.disabled ? ' off' : ''}`} />
                          <Trash2 size={13} />
                        </button>
                      </div>;
                    })}
                  </div>}
              </div>
            </>}
            {stepKey === 'ccswitch' && <div className="onboard-import">
              {/* 左侧：能导入的账号清单，占主要空间，可勾选、可滚动 */}
              <div className="onboard-import-main">
                {scanError && <div className="onboard-scan-error"><AlertCircle size={14} /><span>{scanError}</span></div>}
                {!scan && !scanError && <div className="onboard-import-hint"><RefreshCw size={18} className="spinning" /><span>正在读取 cc-switch 数据…</span></div>}
                {scan && importable.length === 0 && <div className="onboard-import-hint">
                  <CircleGauge size={22} />
                  <b>没有检测到可导入的账号</b>
                  <span>cc-switch 未安装或其中没有已配置的账号，可以直接进入下一步手动添加</span>
                </div>}
                {scan && importable.length > 0 && <div className="onboard-scan-list">
                  {importable.map((item) => <label className="onboard-scan-row" key={item.key}>
                    <input type="checkbox" checked={Boolean(picked[item.key])} onChange={(event) => setPicked((old) => ({ ...old, [item.key]: event.target.checked }))} />
                    <span className="onboard-scan-copy"><b title={item.name}>{item.name}</b><small>{item.providerName}{item.kind === 'oauth' ? ` · 官方登录${item.oauthDisplay ? ` · ${item.oauthDisplay}` : ''}` : item.keyTail ? ` · ${item.keyTail}` : ''}</small></span>
                    <Check size={14} className="onboard-scan-ok" />
                  </label>)}
                </div>}
              </div>
              {/* 右侧：先列无法导入的原因（只显示前几条，完整原因悬停可见），导入按钮固定在最下方 */}
              <div className="onboard-import-side">
                {blocked.length > 0 && <div className="onboard-import-blocked">
                  <span className="onboard-import-blocked-title">无法导入 {blocked.length} 条</span>
                  {blocked.slice(0, 2).map((item) => <div className="onboard-blocked-row" key={item.key} title={`${item.name}：${item.reason}`}>
                    <X size={11} /><b>{item.name}</b><small>{item.reason}</small>
                  </div>)}
                  {blocked.length > 2 && <div className="onboard-blocked-row is-more" title={blocked.slice(2).map((item) => `${item.name}：${item.reason}`).join('\n')}><Ellipsis size={11} /><b>还有 {blocked.length - 2} 条</b><small>悬停查看</small></div>}
                </div>}
                <button type="button" className="primary-button onboard-import-go" disabled={importing || !scan || pickedCount === 0} onClick={applyImport}>{importing ? '正在导入…' : `导入所选（${pickedCount}）`}</button>
              </div>
            </div>}
          </div>
          <div className="onboard-foot">
            <button type="button" className="outline-button" onClick={() => setStep(step - 1)}>上一步</button>
            {/* 导入不是必做项：不选任何条目也能直接进入下一步 */}
            <button type="button" className="primary-button" onClick={() => setStep(step + 1)}>下一步</button>
          </div>
        </>}
    </div>
  </div>;
}

function UpdateModal({ update, version, onIgnore, onClose }) {
  const notes = update?.releaseNotes?.trim();
  const status = update?.status;
  const manualDownload = Boolean(update?.manualDownload);
  // 下载失败的重试直接重新下载；检查失败的重试才需要重新检查
  const retryUpdate = () => (update?.errorKind === 'download' ? window.quotaDesk?.downloadUpdate() : window.quotaDesk?.checkForUpdates());
  return <div className="modal-backdrop" onClick={onClose}><div className="modal compact-modal update-modal" onClick={(event) => event.stopPropagation()}>
    <div className="modal-head"><div><h2>发现新版本 v{update?.version}</h2></div></div>
    <div className="adapter-note"><Download size={15} /><span>当前版本 v{version}，可升级到 v{update?.version}。</span></div>
    {status === 'error' && <div className="adapter-note update-error"><AlertCircle size={15} /><span>{update?.message || '检查更新失败，请稍后重试。'}</span></div>}
    {manualDownload && status === 'available' && <div className="adapter-note"><ExternalLink size={15} /><span>当前版本不支持应用内升级，将打开 GitHub 发布页手动下载。</span></div>}
    {notes ? <div className="release-notes">{notes}</div> : <div className="settings-empty">该版本没有提供更新说明</div>}
    {status === 'downloading' && <div className="update-progress" role="progressbar" aria-valuenow={update?.percent || 0}><i style={{ width: `${update?.percent || 0}%` }} /></div>}
    <div className="modal-actions">
      {status === 'available' && <button type="button" className="outline-button ignore-button" title="忽略该版本，不再主动提醒；后续新版本仍会正常提醒，可在设置中恢复" onClick={onIgnore}><BellOff size={14} /> 不提醒</button>}
      <button type="button" className="outline-button" onClick={onClose}>{status === 'downloaded' ? '稍后重启' : '暂不升级'}</button>
      {status === 'available' && <button type="button" className="primary-button" onClick={() => window.quotaDesk?.downloadUpdate()}>{manualDownload ? <ExternalLink size={14} /> : <Download size={14} />} {manualDownload ? '前往发布页下载' : '立即升级'}</button>}
      {status === 'downloading' && <button type="button" className="primary-button" disabled>下载中 {update?.percent || 0}%</button>}
      {status === 'downloaded' && <button type="button" className="primary-button" onClick={() => window.quotaDesk?.installUpdate()}><Power size={14} /> 重启并安装</button>}
      {status === 'error' && <button type="button" className="primary-button" onClick={retryUpdate}><RefreshCw size={14} /> 重试</button>}
    </div>
  </div></div>;
}

// 应用内操作确认弹窗：删除账号 / 清除历史 / 停用账号的确认都走这里，
// 不用 window.confirm 的系统级对话框，视觉与交互都留在应用界面内
function ConfirmModal({ confirm, onClose }) {
  return <div className="modal-backdrop" onClick={onClose}><div className="modal compact-modal confirm-modal" onClick={(event) => event.stopPropagation()}>
    <div className="modal-head"><div><h2>{confirm.title}</h2></div></div>
    <p className="confirm-message">{confirm.message}</p>
    <div className="modal-actions">
      <button type="button" className="outline-button" onClick={onClose}>取消</button>
      <button type="button" className={confirm.danger ? 'danger-button' : 'primary-button'} onClick={() => { onClose(); confirm.action?.(); }}>{confirm.confirmLabel || '确认'}</button>
    </div>
  </div></div>;
}

function App() {
  const bridge = window.quotaDesk;
  const [pinned, setPinned] = useState(false);
  useEffect(() => { if (bridge?.getPin) bridge.getPin().then(setPinned).catch(() => {}); }, [bridge]);
  // 最大化状态：按钮点击/双击标题栏/Aero 吸附都会在主进程侧变化，以广播为准同步图标
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    if (!bridge?.getMaximized) return undefined;
    bridge.getMaximized().then((value) => setMaximized(Boolean(value))).catch(() => {});
    return bridge.onMaximizedChange?.((value) => setMaximized(Boolean(value)));
  }, [bridge]);
  const [update, setUpdate] = useState(null);
  const [updateOpen, setUpdateOpen] = useState(false);
  const [autoLaunch, setAutoLaunch] = useState(false);
  const [appVersion, setAppVersion] = useState('');
  useEffect(() => {
    if (!bridge) return undefined;
    bridge.getUpdateStatus?.().then((status) => status && setUpdate(status)).catch(() => {});
    bridge.getVersion?.().then(setAppVersion).catch(() => {});
    bridge.getAutoLaunch?.().then(setAutoLaunch).catch(() => {});
    return bridge.onUpdateStatus?.((status) => {
      setUpdate(status);
      // 手动点击“检查更新”的反馈：有更新弹窗、无更新/失败弹 toast；自动检查不打扰
      if (!status?.manual) return;
      if (status.status === 'available') setUpdateOpen(true);
      else if (status.status === 'none') setToast({ id: Date.now(), ok: true, message: '当前已是最新版本' });
      else if (status.status === 'error') setToast({ id: Date.now(), ok: false, message: status.message || '检查更新失败，请检查网络后重试' });
    });
  }, [bridge]);
  const onCheckUpdate = async () => {
    if (!bridge?.checkForUpdates) return;
    const ok = await bridge.checkForUpdates();
    if (ok === false) setToast({ id: Date.now(), ok: false, message: '当前环境不支持检查更新（仅打包后的应用可用）' });
  };
  // “不提醒”只忽略当前这一个版本：状态栏不再显示它的更新徽章，设置里仍可手动更新；
  // 记在 settings 里持久化，出现更新的版本号后自动恢复提醒
  const ignoreUpdate = () => {
    if (!update?.version) return;
    setSettings((old) => ({ ...old, ignoredUpdateVersion: update.version }));
    setUpdateOpen(false);
    setToast({ id: Date.now(), ok: true, message: `已忽略 v${update.version}，后续新版本仍会提醒` });
  };
  const toggleAutoLaunch = async (value) => { if (bridge?.setAutoLaunch) setAutoLaunch(await bridge.setAutoLaunch(value)); };
  const [overviewMode, setOverviewMode] = useState('rings');
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  // 从设置「用量档案」单独查看某个档案时,本机用量页只显示该档案({ sourceId, label })
  const [localUsageSource, setLocalUsageSource] = useState(null);
  // 额度历史折线图视图：点账号卡片进入，返回按钮或右上角视图切换退出
  const [historyAccountId, setHistoryAccountId] = useState(null);
  // 用量与浪费分别从菜单进入，刷新只读取当前内容。
  const localUsageApiRef = useRef(null);
  const [localUsageMeta, setLocalUsageMeta] = useState(null);
  const handleLocalUsageMeta = useCallback((next) => {
    setLocalUsageMeta((previous) => previous?.scanning === next.scanning && previous?.lastScannedAt === next.lastScannedAt ? previous : next);
  }, []);
  const wasteApiRef = useRef(null);
  const [wasteMeta, setWasteMeta] = useState(null);
  const inLocalUsageView = overviewMode === 'local-usage' && !historyAccountId;
  const inWasteView = overviewMode === 'waste' && !historyAccountId;
  const inUsageView = inLocalUsageView || inWasteView;
  const [accounts, setAccounts] = useState(bridge ? [] : initialAccounts);
  const [providers, setProviders] = useState(providerCatalog);
  const [settings, setSettings] = useState(() => normalizeSettings(!bridge && new URLSearchParams(window.location.search).get('theme') === 'light' ? { theme: 'light' } : {}));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [modal, setModal] = useState(null);
  const [confirmState, setConfirmState] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [dataBusy, setDataBusy] = useState(null);
  const [widgetIndex, setWidgetIndex] = useState(0);
  const [lastSync, setLastSync] = useState(new Date().toISOString());
  const [toast, setToast] = useTransientToast();
  const setDesktopError = useCallback((message) => {
    if (message) setToast({ id: Date.now(), ok: false, message });
  }, [setToast]);
  const [runtime, setRuntime] = useState({ running: Boolean(bridge), checking: false, nextPollAt: null });
  const [testingAccountId, setTestingAccountId] = useState(null);
  const [testResults, setTestResults] = useState({});
  const [tick, setTick] = useState(0);
  const hydrated = useRef(!bridge);
  // ref 的变化不会触发重渲染：首次引导的判定 effect 要在数据加载完成时再跑一次，所以同步存一份 state
  const [isHydrated, setIsHydrated] = useState(!bridge);
  const lastSaved = useRef('');

  const serializableState = (next = {}) => ({
    accounts: next.accounts || accounts,
    providers: next.providers || providers,
    settings: { ...(next.settings || settings), widgetPreview: false },
    lastSync: next.lastSync || lastSync,
  });

  useEffect(() => {
    if (!bridge) return undefined;
    let active = true;
    let unsubscribe;
    const applyState = (state) => {
      if (!active || !state) return;
      const normalized = { accounts: state.accounts || [], providers: state.providers || [], settings: normalizeSettings({ ...state.settings, widgetPreview: false }), lastSync: state.lastSync || new Date().toISOString() };
      lastSaved.current = JSON.stringify(normalized);
      setAccounts(normalized.accounts);
      setProviders(normalized.providers);
      setSettings(normalized.settings);
      setLastSync(normalized.lastSync);
      if (state.runtime) setRuntime(state.runtime);
    };
    bridge.loadState().then(async (state) => {
      if (state) applyState(state);
      else {
        const initial = serializableState();
        lastSaved.current = JSON.stringify(initial);
        await bridge.saveState(initial);
      }
      hydrated.current = true;
      setIsHydrated(true);
    }).catch((error) => setDesktopError(error.message));
    unsubscribe = bridge.onStateUpdated(applyState);
    return () => { active = false; unsubscribe?.(); };
  }, []);

  useEffect(() => {
    if (!bridge || !hydrated.current) return undefined;
    const state = serializableState();
    const serialized = JSON.stringify(state);
    if (serialized === lastSaved.current) return undefined;
    const timer = setTimeout(() => {
      lastSaved.current = serialized;
      bridge.saveState(state).catch((error) => setDesktopError(error.message));
    }, 250);
    return () => clearTimeout(timer);
  }, [accounts, providers, settings, lastSync]);

  useEffect(() => { const timer = setInterval(() => setWidgetIndex((index) => (index + 1) % Math.max(accounts.length, 1)), 6000); return () => clearInterval(timer); }, [accounts.length]);
  useEffect(() => { const timer = setInterval(() => setTick((value) => value + 1), 60_000); return () => clearInterval(timer); }, []);
  useEffect(() => { if (bridge && hydrated.current) bridge.setWidgetVisible(Boolean(settings.widget)).catch((error) => setDesktopError(error.message)); }, [settings.widget]);
  useEffect(() => { document.documentElement.dataset.theme = settings.theme === 'light' ? 'light' : 'dark'; }, [settings.theme]);
  useEffect(() => { if (bridge && hydrated.current) bridge.setTheme?.(settings.theme === 'light' ? 'light' : 'dark').catch(() => {}); }, [settings.theme]);
  useEffect(() => { if (bridge && hydrated.current) bridge.setWidgetSize?.({ scale: clampWidgetScale(settings.widgetScale), length: clampWidgetLength(settings.widgetLength) }).catch(() => {}); }, [settings.widgetScale, settings.widgetLength]);

  // 浮窗预览跟随浮窗口径：只展示未停用的账号
  const activeAccounts = accounts.filter((item) => !item.disabled);
  const currentWidgetAccount = activeAccounts[widgetIndex % Math.max(activeAccounts.length, 1)];
  const currentWidgetProvider = providers.find((item) => item.id === currentWidgetAccount?.providerId);
  const refreshAll = async () => {
    setRefreshing(true);
    setDesktopError('');
    try {
      if (bridge) {
        const state = await bridge.pollAll();
        setAccounts(state.accounts); setLastSync(state.lastSync);
        setToast(accountRefreshFeedback(state.accounts));
      } else {
        await new Promise((resolve) => setTimeout(resolve, 500));
        setAccounts((old) => old.map((account) => ({ ...account, lastChecked: new Date().toISOString() })));
        setLastSync(new Date().toISOString());
        setToast(accountRefreshFeedback(accounts));
      }
    } catch { setToast(accountRefreshFeedback(accounts, { allFailed: true })); }
    finally { setRefreshing(false); }
  };
  const testAccount = async (account) => {
    setTestingAccountId(account.id);
    setDesktopError('');
    try {
      if (bridge) {
        const result = await bridge.testAccount(account.id);
        setAccounts(result.state.accounts);
        setLastSync(result.state.lastSync);
        if (result.state.runtime) setRuntime(result.state.runtime);
        setTestResults((old) => ({ ...old, [account.id]: result }));
        setToast({ id: Date.now(), ok: result.ok, message: `${account.name}：${result.message}` });
        return result;
      }
      await new Promise((resolve) => setTimeout(resolve, 450));
      const result = { ok: true, message: `成功读取 ${account.windows.length} 个额度窗口` };
      setTestResults((old) => ({ ...old, [account.id]: result }));
      setToast({ id: Date.now(), ok: true, message: `${account.name}：${result.message}` });
      return result;
    } catch (error) {
      setToast({ id: Date.now(), ok: false, message: `${account.name}：${error.message}` });
      return { ok: false, message: error.message };
    } finally { setTestingAccountId(null); }
  };
  // 表单草稿连通性测试：走主进程 quota:test-draft，不保存任何东西；网页演示模式模拟通过
  const testDraft = async (draft) => {
    if (bridge?.testDraft) {
      try { return await bridge.testDraft(draft); }
      catch (error) { return { ok: false, message: error.message }; }
    }
    await new Promise((resolve) => setTimeout(resolve, 450));
    return { ok: true, message: '模拟测试通过（网页演示模式）' };
  };
  const reorderAccounts = async (fromId, toId) => {
    const nextAccounts = reorderById(accounts, fromId, toId);
    if (nextAccounts === accounts) return;
    if (bridge) {
      const state = serializableState({ accounts: nextAccounts });
      lastSaved.current = JSON.stringify(state);
      await bridge.saveState(state);
    }
    setAccounts(nextAccounts);
  };
  const saveAccount = async (draft) => {
    const id = `${draft.providerId}-${Date.now()}`;
    const account = { id, providerId: draft.providerId, name: draft.name, identity: draft.identity, tags: draft.tags, endpoint: draft.endpoint, variables: draft.variables || {}, windowKeys: draft.windowKeys, timeoutSeconds: clampAccountTimeout(draft.timeoutSeconds), status: 'warning', lastChecked: new Date().toISOString(), lastError: '等待首次连接测试', windows: [] };
    const nextAccounts = [...accounts, account];
    if (bridge) {
      if (draft.credential || Object.keys(draft.secretVariables || {}).length) await bridge.saveCredential(id, draft.credential, draft.secretVariables || {});
      const state = serializableState({ accounts: nextAccounts });
      lastSaved.current = JSON.stringify(state);
      await bridge.saveState(state);
    }
    setAccounts(nextAccounts);
    setModal(null);
    if (!draft.connectUsageAfterSave || !bridge?.connectProviderUsage) return;
    try {
      const result = await bridge.connectProviderUsage(id);
      if (result?.state) applyProviderUsageState(result.state);
      setToast({
        id: Date.now(),
        ok: !result?.cancelled,
        message: result?.cancelled
          ? '账号已保存；官方账号登录未完成，可稍后在账号编辑中连接'
          : (PROVIDER_USAGE_COPY[draft.providerId]?.savedToast || `账号已保存，并已连接 ${PROVIDER_USAGE_COPY[draft.providerId]?.display || ''}官方用量`),
      });
    } catch (error) {
      setToast({ id: Date.now(), ok: false, message: `账号已保存；官方用量连接失败：${error?.message || '请稍后重试'}` });
    }
  };
  const updateAccount = async ({ account, name, identity, tags, endpoint, windowKeys, timeoutSeconds, variables, secretVariables, credential }) => {
    const nextAccounts = accounts.map((item) => {
      if (item.id !== account.id) return item;
      // 标识被用户改过（含清空）就锁定：CLI 账号轮询的自动回填（cliIdentityPatch）从此尊重用户值
      const identityChanged = identity !== (item.identity ?? '');
      return { ...item, name, identity, tags, endpoint, variables: variables || {}, windowKeys, timeoutSeconds: clampAccountTimeout(timeoutSeconds), ...(identityChanged ? { identityLocked: true } : {}) };
    });
    if (bridge) {
      // 凭据/API Key 允许更换：credential 传空表示保留原值，密钥变量同样只覆盖填了值的项
      if (credential || Object.keys(secretVariables || {}).length) await bridge.saveCredential(account.id, credential || '', secretVariables || {});
      const state = serializableState({ accounts: nextAccounts });
      lastSaved.current = JSON.stringify(state);
      await bridge.saveState(state);
    }
    setAccounts(nextAccounts);
    setModal(null);
  };
  const deleteAccount = (account) => setConfirmState({
    title: `删除账号「${account.name}」？`,
    message: '将同时删除该账号的本地凭据与额度历史，此操作不可恢复。只想暂停监控的话，停用账号即可保留历史。',
    confirmLabel: '删除',
    danger: true,
    action: async () => {
      const nextAccounts = accounts.filter((item) => item.id !== account.id);
      if (bridge) {
        await bridge.deleteCredential(account.id);
        const state = serializableState({ accounts: nextAccounts });
        lastSaved.current = JSON.stringify(state);
        await bridge.saveState(state);
      }
      if (historyAccountId === account.id) setHistoryAccountId(null);
      setAccounts(nextAccounts);
    },
  });
  // 账号停用 / 启用：只翻转 disabled 标记，账号与历史、周期档案、凭据都原地保留，
  // 重新启用后巡检接续（归档逻辑全量扫描历史，能识别停用空窗前后分属不同周期）
  const applyAccountDisabled = async (account, disabling) => {
    const nextAccounts = accounts.map((item) => item.id === account.id
      ? { ...item, disabled: disabling || undefined, disabledAt: disabling ? new Date().toISOString() : undefined }
      : item);
    if (bridge) {
      const state = serializableState({ accounts: nextAccounts });
      lastSaved.current = JSON.stringify(state);
      await bridge.saveState(state);
    }
    setAccounts(nextAccounts);
    if (disabling) setToast({ id: Date.now(), ok: true, message: `已停用「${account.name}」，历史数据已保留` });
    else {
      setToast({ id: Date.now(), ok: true, message: `已启用「${account.name}」，正在刷新额度` });
      // 启用后立即点名巡检一次，不等下一个轮询周期，让数据尽快接上
      bridge?.pollAccount?.(account.id).catch(() => {});
    }
  };
  const toggleAccountDisabled = (account) => {
    if (account.disabled) { applyAccountDisabled(account, false); return; }
    setConfirmState({
      title: `停用账号「${account.name}」？`,
      message: '停用后不再巡检该账号，桌面浮窗也不再显示；历史数据完整保留，可随时重新启用。',
      confirmLabel: '停用',
      action: () => applyAccountDisabled(account, true),
    });
  };
  const clearHistory = () => setConfirmState({
    title: '清除全部历史记录？',
    message: '所有账号已保存的额度历史都会被删除，此操作不可恢复。',
    confirmLabel: '清除',
    danger: true,
    action: async () => {
      if (bridge) await bridge.clearHistory?.().catch(() => {});
      setToast({ id: Date.now(), ok: true, message: '额度历史记录已清除' });
    },
  });
  const exportData = async () => {
    if (!bridge?.exportData) {
      setToast({ id: Date.now(), ok: false, message: '数据导出仅支持桌面版应用' });
      return;
    }
    setDataBusy('export');
    try {
      const result = await bridge.exportData({ includeCredentials: true });
      if (result?.canceled) return;
      const counts = result?.counts || {};
      setToast({ id: Date.now(), ok: true, message: `已导出 ${counts.accounts || 0} 个账号、${counts.historyPoints || 0} 条历史记录` });
    } catch (error) {
      setToast({ id: Date.now(), ok: false, message: error.message || '导出数据失败' });
    } finally { setDataBusy(null); }
  };
  const importData = async () => {
    if (!bridge?.importData) {
      setToast({ id: Date.now(), ok: false, message: '数据导入仅支持桌面版应用' });
      return;
    }
    setDataBusy('import');
    try {
      const result = await bridge.importData();
      if (result?.canceled) return;
      if (result?.state) {
        setAccounts(result.state.accounts || []);
        setProviders(result.state.providers || []);
        setLastSync(result.state.lastSync || new Date().toISOString());
        if (result.state.runtime) setRuntime(result.state.runtime);
      }
      const stats = result?.stats || {};
      setToast({ id: Date.now(), ok: !stats.credentialsFailed, message: `已导入数据：新增 ${stats.importedAccounts ?? stats.accounts ?? 0} 个账号、${stats.importedProviders ?? stats.providers ?? 0} 个厂商，合并 ${stats.importedHistory ?? stats.history ?? 0} 条历史记录${(stats.duplicateAccounts || stats.duplicateProviders) ? `，跳过重复 ${Number(stats.duplicateAccounts || 0) + Number(stats.duplicateProviders || 0)} 项` : ''}${stats.credentialsFailed ? `；${stats.credentialsFailed} 个账号凭据保存失败` : ''}` });
    } catch (error) {
      setToast({ id: Date.now(), ok: false, message: error.message || '导入数据失败' });
    } finally { setDataBusy(null); }
  };
  const saveProvider = async (draft) => {
    const id = draft.id || draft.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || `provider-${Date.now()}`;
    const old = providers.find((item) => item.id === id);
    const provider = { ...old, id, name: draft.name, legalName: draft.name, monogram: draft.name.slice(0, 1).toUpperCase(), tone: old?.tone || 'slate', adapter: draft.adapter, logo: draft.logo, website: String(draft.website || '').trim(), localAnalysis: cloneLocalAnalysis(draft.localAnalysis), requestConfig: draft.requestConfig };
    delete provider.baseUrl;
    delete provider.domain;
    const nextProviders = old ? providers.map((item) => item.id === id ? provider : item) : [...providers, provider];
    setProviders(nextProviders);
    if (bridge) { const state = serializableState({ providers: nextProviders }); lastSaved.current = JSON.stringify(state); await bridge.saveState(state); }
    setModal(null);
  };
  const editProvider = (provider) => setModal({ type: 'provider-edit', provider });
  // usage:connect/disconnect 会返回完整公开 state；立即采纳以避免等待 IPC 广播时
  // 弹窗和历史页短暂显示旧连接状态。敏感登录凭据从不在该 state 中。
  const applyProviderUsageState = (state) => {
    if (!state) return;
    if (Array.isArray(state.accounts)) setAccounts(state.accounts);
    if (Array.isArray(state.providers)) setProviders(state.providers);
    if (state.lastSync) setLastSync(state.lastSync);
    if (state.runtime) setRuntime(state.runtime);
  };
  const historyAccount = historyAccountId ? accounts.find((item) => item.id === historyAccountId) : null;
  // 打开 / 返回额度趋势：开启动画时用共享元素过渡，被点的卡片放大成趋势页，返回时缩回看板上的原卡片
  const historyNavigation = { setAccountId: setHistoryAccountId, animate: motionAllowed(settings.accountOpenAnimation), speed: settings.accountAnimationSpeed };
  const openHistory = (account, sourceEl) => openAccountHistory(account, sourceEl, historyNavigation);
  const closeHistory = () => closeAccountHistory(historyAccountId, historyNavigation);

  const handleGlobalRefresh = () => {
    if (!inUsageView) { refreshAll(); return; }
    setRefreshing(true);
    const api = inLocalUsageView ? localUsageApiRef.current : wasteApiRef.current;
    Promise.resolve(api?.refresh?.()).then(() => {
      setToast({ id: Date.now(), ok: true, message: '数据已刷新' });
    }).catch((error) => {
      setToast({ id: Date.now(), ok: false, message: error.message || '数据刷新失败' });
    }).finally(() => { setRefreshing(false); });
  };

  // 首次引导：仅在没有账号 且 未标记完成时出现；老用户升级后已有账号 → 启动时自动补记 onboarded
  // ?onboard=1 可强制打开向导（预览 / 截图 / 调试）
  const [onboardOpen, setOnboardOpen] = useState(() => new URLSearchParams(window.location.search).get('onboard') === '1');
  useEffect(() => {
    if (!isHydrated) return;
    if (settings.onboarded) return;
    if (accounts.length > 0) { setSettings((old) => ({ ...old, onboarded: true })); return; }
    setOnboardOpen(true);
  }, [isHydrated, settings.onboarded, accounts.length]);
  const finishOnboarding = () => {
    setSettings((old) => ({ ...old, onboarded: true }));
    setOnboardOpen(false);
  };

  const boardPull = useBoardPullRefresh({
    enabled: !inUsageView && !onboardOpen && accounts.length > 0 && !historyAccount && !settingsOpen && !modal && !viewMenuOpen,
    refreshing,
    onRefresh: refreshAll,
  });

  const appShellControls = <>
    <span className="last-checked" title={inLocalUsageView ? '最后一次本机用量扫描时间' : inWasteView ? '最后一次历史周期读取时间' : '最后一次额度检查时间'}><Clock3 size={11} />{inLocalUsageView ? (localUsageMeta?.lastScannedAt ? formatChecked(localUsageMeta.lastScannedAt) : '未扫描') : inWasteView ? (wasteMeta?.loadedAt ? formatChecked(wasteMeta.loadedAt) : '未读取') : formatChecked(lastSync)}</span>
    {update && ['available', 'downloading', 'downloaded', 'error'].includes(update.status) && !(update.status === 'available' && update.version && update.version === settings.ignoredUpdateVersion) && <button className={`update-badge ${update.status}`} onClick={() => setUpdateOpen(true)} title="查看版本更新"><Download size={11} />{update.status === 'available' && `v${update.version} 可更新`}{update.status === 'downloading' && `下载中 ${update.percent || 0}%`}{update.status === 'downloaded' && '重启升级'}{update.status === 'error' && '更新失败'}</button>}
    <button className="control-solo" onClick={handleGlobalRefresh} disabled={refreshing || (inWasteView && wasteMeta?.loading)} title={inLocalUsageView ? '重新扫描本机用量' : inWasteView ? '重新读取历史浪费' : '立即刷新全部账号'} aria-label={inLocalUsageView ? '重新扫描本机用量' : inWasteView ? '重新读取历史浪费' : '立即刷新全部账号'}><RefreshCw size={13} className={refreshing || (inLocalUsageView && localUsageMeta?.scanning) || (inWasteView && wasteMeta?.loading) ? 'spinning' : ''} /></button>
    <ViewMenu current={overviewMode} onChange={(key) => { setHistoryAccountId(null); setLocalUsageSource(null); setOverviewMode(key); }} open={viewMenuOpen} onOpenChange={setViewMenuOpen} />
  </>;
  const appShellActions = <>
    <button title="设置" aria-label="打开设置" onClick={() => { setViewMenuOpen(false); setSettingsOpen(true); }}><Settings2 size={13} /></button>
    {bridge && !bridge.isDemo && <><button className={pinned ? 'active' : ''} title={pinned ? '取消固定' : '固定在桌面最前面'} aria-label="固定在桌面最前面" onClick={async () => setPinned(await bridge.togglePin())}><Pin size={13} /></button><button title={maximized ? '还原' : '最大化'} aria-label={maximized ? '还原' : '最大化'} onClick={async () => setMaximized(Boolean(await bridge.toggleMaximize()))}>{maximized ? <Copy size={12} /> : <Square size={11} />}</button><button title="关闭到托盘" aria-label="关闭到托盘" onClick={() => bridge.closeMainWindow()}><X size={14} /></button></>}
  </>;

  return <AppShell controls={appShellControls} actions={appShellActions}>
    <TransientToast toast={toast} />
    <main ref={boardPull.ref} className={`main-shell${inUsageView ? ' local-usage-mode' : ''}`}>
      <BoardPullRefreshIndicator pull={boardPull} />
      <div className={`content-area${inUsageView ? ' local-usage-mode' : ''}`}><ErrorBoundary>{inUsageView ? <StatisticsView mode={overviewMode} showNavigation={false} accounts={accounts} providers={providers} settings={settings} setSettings={setSettings} Logo={Logo} api={bridge} sourceFilter={localUsageSource} onClearSourceFilter={() => setLocalUsageSource(null)} onLocalApi={(api) => { localUsageApiRef.current = api; }} onLocalMeta={handleLocalUsageMeta} onWasteApi={(api) => { wasteApiRef.current = api; }} onWasteMeta={setWasteMeta} /> : onboardOpen ? <OnboardingWizard settings={settings} setSettings={setSettings} accounts={accounts} providers={providers} ccswitchAvailable={Boolean(bridge?.scanCcswitchImport) || new URLSearchParams(window.location.search).get('onboard') === '1'} onOpenImport={() => setModal('account')} onApplyCcswitch={async (keys, chosen) => {
        if (!bridge) {
          // 网页演示模式：直接把选中的模拟条目变成账号，走与真实导入一致的落库形态
          const stamp = Date.now();
          const created = chosen.map((item, index) => ({
            id: `mock-ccs-${stamp}-${index}`,
            providerId: item.providerId,
            name: item.name,
            identity: item.oauthDisplay || '',
            tags: [],
            windowKeys: providers.find((entry) => entry.id === item.providerId)?.requestConfig?.windows?.length ? providers.find((entry) => entry.id === item.providerId).requestConfig.windows : ['five_hour', 'weekly', 'monthly'],
            windows: [],
            status: 'active',
            lastError: null,
            lastChecked: null,
          }));
          setAccounts((old) => [...old, ...created]);
          setToast({ id: Date.now(), ok: true, message: `已从 cc-switch 导入 ${created.length} 个账号` });
          return;
        }
        const result = await bridge.applyCcswitchImport(keys);
        if (result?.state) { setAccounts(result.state.accounts || []); setProviders(result.state.providers || []); setLastSync(result.state.lastSync || new Date().toISOString()); if (result.state.runtime) setRuntime(result.state.runtime); }
        setToast({ id: Date.now(), ok: result?.imported > 0, message: result?.imported > 0 ? `已从 cc-switch 导入 ${result.imported} 个账号` : '没有导入新账号（凭据都已存在）' });
      }} onDeleteAccount={deleteAccount} onFinish={finishOnboarding} /> : accounts.length === 0 ? <EmptyWorkspace onAddAccount={() => setModal('account')} onOpenSettings={() => setSettingsOpen(true)} onImport={window.quotaDesk?.scanCcswitchImport ? () => setModal('import-ccswitch') : undefined} /> : historyAccount ? <HistoryView account={historyAccount} provider={providers.find((item) => item.id === historyAccount.providerId)} onBack={closeHistory} onProviderUsageState={applyProviderUsageState} settings={settings} setSettings={setSettings} onToast={setToast} /> : <StatusView accounts={accounts} providers={providers} reminderRules={settings.alerts === false ? [] : settings.reminderRules} mode={overviewMode} onModeChange={setOverviewMode} runtime={runtime} onTestAccount={testAccount} testingAccountId={testingAccountId} testResults={testResults} onOpenSettings={() => setSettingsOpen(true)} lastSync={lastSync} onRefresh={refreshAll} refreshing={refreshing} onOpenHistory={openHistory} onReorderAccounts={reorderAccounts} sortWeights={{ fiveHourRemaining: settings.periodSort5hRemaining, otherRemaining: settings.periodSortLongRemaining }} onRelogin={(account) => { const provider = providers.find((item) => item.id === account.providerId); const kind = reloginChannel(provider)?.kind || 'kimi'; setModal({ type: `${kind}-relogin`, account }); }} />}</ErrorBoundary></div>
    </main>
    {settings.showUpcomingRefresh !== false && !inUsageView && !onboardOpen && !historyAccount && accounts.length > 0 && <UpcomingRefreshBar accounts={accounts} providers={providers} onOpenHistory={openHistory} />}
    {settingsOpen && <SettingsDrawer accounts={accounts} providers={providers} settings={settings} setSettings={setSettings} onClose={() => setSettingsOpen(false)} openModal={setModal} onDeleteAccount={deleteAccount} onToggleAccountDisabled={toggleAccountDisabled} onTestAccount={testAccount} testingAccountId={testingAccountId} onEditProvider={editProvider} autoLaunch={autoLaunch} onToggleAutoLaunch={toggleAutoLaunch} appVersion={appVersion} update={update} onOpenUpdate={() => setUpdateOpen(true)} onCheckUpdate={onCheckUpdate} onClearHistory={clearHistory} runtime={runtime} onExportData={exportData} onImportData={importData} dataBusy={dataBusy} onViewUsageArchive={(source) => { setSettingsOpen(false); setHistoryAccountId(null); setOverviewMode('local-usage'); setLocalUsageSource(source); }} onReopenOnboarding={() => { setSettingsOpen(false); setHistoryAccountId(null); setOnboardOpen(true); }} onOpenDevTools={bridge?.toggleDevTools ? () => bridge.toggleDevTools() : null} />}
    {confirmState && <ConfirmModal confirm={confirmState} onClose={() => setConfirmState(null)} />}
    {updateOpen && update && <UpdateModal update={update} version={appVersion} onIgnore={ignoreUpdate} onClose={() => setUpdateOpen(false)} />}
    {settings.widgetPreview && <WidgetPreview account={currentWidgetAccount} provider={currentWidgetProvider} tagLimit={Number(settings.widgetTagLimit ?? 2)} scale={settings.widgetScale} length={settings.widgetLength} onClose={() => setSettings((old) => ({ ...old, widgetPreview: false }))} />}
    {(modal === 'account' || modal === 'import-cli') && <ImportCliLoginModal accounts={accounts} providers={providers} onClose={() => setModal(null)} onSaveAccount={saveAccount} onTestDraft={testDraft} onToast={setToast} providerOrder={settings.providerOrder} onReorderProviders={(order) => setSettings((old) => ({ ...old, providerOrder: order }))} onImported={(_kind, result) => {
      if (result?.state) { setAccounts(result.state.accounts || []); setProviders(result.state.providers || []); setLastSync(result.state.lastSync || new Date().toISOString()); if (result.state.runtime) setRuntime(result.state.runtime); }
      lastSaved.current = '';
      setToast({ id: Date.now(), ok: !result?.duplicate, message: result?.duplicate ? `该登录已收录在账号「${result.name}」中` : `已导入「${result.name}」，正在刷新额度` });
    }} />}
    {modal?.type === 'account-edit' && <AccountEditModalV2 account={accounts.find((item) => item.id === modal.account.id) || modal.account} provider={providers.find((item) => item.id === modal.account.providerId)} onClose={() => setModal(null)} onSave={updateAccount} onTestDraft={testDraft} onProviderUsageState={applyProviderUsageState} onScanLogin={() => setModal({ type: 'kimi-relogin', account: modal.account })} onReloginCli={() => setModal({ type: 'cli-relogin', account: modal.account })} />}
    {modal === 'provider' && <ProviderModalV2 onClose={() => setModal(null)} onSave={saveProvider} />}
    {modal?.type === 'provider-edit' && <ProviderModalV2 provider={modal.provider} onClose={() => setModal(null)} onSave={saveProvider} />}
    {modal === 'import-ccswitch' && <ImportCcswitchModal onClose={() => setModal(null)} onApplied={(result) => {
      if (result?.state) { setAccounts(result.state.accounts || []); setProviders(result.state.providers || []); setLastSync(result.state.lastSync || new Date().toISOString()); if (result.state.runtime) setRuntime(result.state.runtime); }
      lastSaved.current = '';
      setModal(null);
      setToast({ id: Date.now(), ok: result?.imported > 0, message: result?.imported > 0
        ? `已从 cc-switch 导入 ${result.imported} 个账号${result?.kimiApiKeyImported > 0 ? '；Kimi API Key 账号无法获取月额度，可在设置中扫码登录补全' : ''}`
        : '没有导入新账号（Key 都已存在）' });
    }} />}
    {(modal?.type === 'grok-relogin' || modal?.type === 'cli-relogin') && <ImportCliLoginModal accounts={accounts} providers={providers} reloginAccount={modal.account} onSaveAccount={saveAccount} onTestDraft={testDraft} onClose={() => setModal(null)} onToast={setToast} providerOrder={settings.providerOrder} onReorderProviders={(order) => setSettings((old) => ({ ...old, providerOrder: order }))} onImported={(_kind, result) => {
      if (result?.state) { setAccounts(result.state.accounts || []); setProviders(result.state.providers || []); setLastSync(result.state.lastSync || new Date().toISOString()); if (result.state.runtime) setRuntime(result.state.runtime); }
      lastSaved.current = '';
      setModal(null);
      setToast({ id: Date.now(), ok: !result?.duplicate, message: result?.duplicate ? `该登录已收录在账号「${result.name}」中` : `已重新导入「${result.name}」，正在刷新额度` });
    }} />}
    {modal?.type === 'kimi-relogin' && <div className="modal-backdrop" onClick={() => setModal(null)}><div className="modal compact-modal import-modal kimi-qr-modal import-window" onClick={(event) => event.stopPropagation()}>
      <KimiQrPanel mode="relogin" reloginAccount={modal.account} onExit={() => setModal(null)} onFinish={() => setModal(null)} onImported={(_kind, result) => {
        if (result?.state) { setAccounts(result.state.accounts || []); setProviders(result.state.providers || []); setLastSync(result.state.lastSync || new Date().toISOString()); if (result.state.runtime) setRuntime(result.state.runtime); }
        lastSaved.current = '';
        setToast({ id: Date.now(), ok: !result?.duplicate, message: result?.duplicate ? `该登录已收录在账号「${result.name}」中，请换一个账号扫码` : (!modal.account.cliAuthSource ? `已为「${result.name}」切换为扫码登录（API Key 已保留），正在刷新额度` : `已重新登录「${result.name}」，正在刷新额度`) });
      }} />
    </div></div>}
    {modal?.type === 'mimo-relogin' && <div className="modal-backdrop" onClick={() => setModal(null)}><div className="modal compact-modal import-modal kimi-qr-modal import-window" onClick={(event) => event.stopPropagation()}>
      <MimoBrowserLoginPanel mode="relogin" reloginAccount={modal.account} onExit={() => setModal(null)} onFinish={() => setModal(null)} onImported={(_kind, result) => {
        if (result?.state) { setAccounts(result.state.accounts || []); setProviders(result.state.providers || []); setLastSync(result.state.lastSync || new Date().toISOString()); if (result.state.runtime) setRuntime(result.state.runtime); }
        lastSaved.current = '';
        setToast({ id: Date.now(), ok: !result?.duplicate, message: result?.duplicate ? `该登录已收录在账号「${result.name}」中，请换一个小米账号` : `已重新登录「${result.name}」，正在刷新额度` });
      }} />
    </div></div>}
    {modal?.type === 'copilot-relogin' && <div className="modal-backdrop" onClick={() => setModal(null)}><div className="modal compact-modal import-modal kimi-qr-modal import-window" onClick={(event) => event.stopPropagation()}>
      <CopilotDevicePanel mode="relogin" reloginAccount={modal.account} onExit={() => setModal(null)} onFinish={() => setModal(null)} onToast={setToast} onImported={(_kind, result) => {
        if (result?.state) { setAccounts(result.state.accounts || []); setProviders(result.state.providers || []); setLastSync(result.state.lastSync || new Date().toISOString()); if (result.state.runtime) setRuntime(result.state.runtime); }
        lastSaved.current = '';
        setToast({ id: Date.now(), ok: !result?.duplicate, message: result?.duplicate ? `该 GitHub 账号已收录在账号「${result.name}」中，请换一个账号授权` : `已重新授权「${result.name}」，正在刷新额度` });
      }} />
    </div></div>}
  </AppShell>;
}

export default App;
export { HistoryView, ProviderUsageView, SettingsDrawer, SharedSettingsPanel, StatusView, UpcomingRefreshBar };

const widgetMode = new URLSearchParams(window.location.search).get('widget') === '1';
const rootElement = document.getElementById('root');
async function mountApp() {
  // Keep the fixture out of production and never replace the real Electron API.
  if (import.meta.env.DEV && !window.quotaDesk && new URLSearchParams(window.location.search).get('demo') !== '0') {
    const { installBrowserDemo } = await import('./demo/install.js');
    installBrowserDemo();
  }
  createRoot(rootElement).render(widgetMode ? <WidgetApp /> : <ErrorBoundary page><App /></ErrorBoundary>);
}
if (rootElement) mountApp();
