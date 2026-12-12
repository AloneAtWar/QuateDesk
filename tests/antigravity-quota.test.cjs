const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { queryAccount } = require('../electron/poller.cjs');
const { __antigravity } = require('../electron/cli-quota.cjs');
const { builtinConfigs } = require('../electron/builtin-configs.cjs');
const cliAuth = require('../electron/cli-auth.cjs');
const agyCli = require('../electron/antigravity-cli.cjs');

const { SNAPSHOT_KEY, cliIdentity, refreshCliAuth, __antigravity: agyAuthHelpers, __constants } = cliAuth;
const { buildAntigravityWindows, AGY_HOST_PROD, AGY_HOST_DAILY } = __antigravity;
const { antigravityAuthFromBlob, antigravityAuthToBlob } = agyAuthHelpers;

const antigravityProvider = { id: 'antigravity', name: 'Antigravity', requestConfig: builtinConfigs.antigravity };
const meter = (key, remaining, total = 100, unit = '%', resetAt = null, extra = {}) => ({ key, remaining, used: total - remaining, total, unit, resetAt, available: extra.available ?? true, ...extra });

// 形态对齐 2026-11 实测响应：fetchAvailableModels 的 quotaInfo 是逐模型 5h 读数
//（同池相同），retrieveUserQuotaSummary 是分组池（5h + weekly 双桶）
const modelsPayload = {
  models: {
    'gemini-3-flash': { displayName: 'Gemini 3 Flash', quotaInfo: { remainingFraction: 0.55835575, resetTime: '2026-11-19T07:39:27Z' } },
    'gemini-2.5-pro': { displayName: 'Gemini 2.5 Pro', quotaInfo: { remainingFraction: 0.55835575, resetTime: '2026-11-19T07:39:27Z' } },
    'claude-opus-5-5-high': { displayName: 'Claude Opus 5.5 (High)', quotaInfo: { remainingFraction: 1, resetTime: '2026-11-19T11:51:37Z' } },
    'gpt-oss-120b-medium': { displayName: 'GPT-OSS 120B (Medium)', quotaInfo: { remainingFraction: 1, resetTime: '2026-11-19T11:51:37Z' } },
    // 内部补全模型（chat_/tab_ 前缀）不进池成员
    tab_jump_flash_lite_preview: { quotaInfo: { remainingFraction: 1 } },
  },
};
const summaryPayload = {
  groups: [
    {
      displayName: 'Claude and GPT models',
      description: 'Models within this group: Claude Opus 5.5, GPT-OSS 120B',
      buckets: [
        { bucketId: '3p-weekly', window: 'weekly', resetTime: '2026-11-26T06:51:39Z', remainingFraction: 1, displayName: 'Weekly Limit Remaining' },
        { bucketId: '3p-5h', window: '5h', resetTime: '2026-11-19T11:51:39Z', remainingFraction: 1, displayName: 'Five Hour Limit Remaining' },
      ],
    },
  ],
};

test('内置渠道配置：antigravity 走专属适配，不预设浪费窗口（7 天池自动纳入浪费统计）', () => {
  assert.equal(builtinConfigs.antigravity.adapterMode, 'antigravity');
  assert.deepEqual(builtinConfigs.antigravity.windows, ['agy_gemini_5h', 'agy_gemini_7d', 'agy_claudegpt_5h', 'agy_claudegpt_7d']);
  // 没有预设 wasteWindows：自动判定 = 配置窗口 ∪ 账号实际出现的 7 天池（含动态特例池），
  // 免费档只有部分池、付费档多池都跟着档位走，不写死
  assert.equal(builtinConfigs.antigravity.wasteWindows, undefined);
  assert.equal(builtinConfigs.antigravity.credentialRequired, false);
});

test('池化解析：summary 组出 5h+7d 双桶，free-tier 缺的 Gemini 组从逐模型读数推导', () => {
  const windows = buildAntigravityWindows(modelsPayload, summaryPayload, meter);
  assert.deepEqual(windows.map((item) => item.key), ['agy_claudegpt_5h', 'agy_claudegpt_7d', 'agy_gemini_5h']);
  // remainingFraction 0-1 → 剩余百分比；resetTime 原样透传
  const claude5h = windows.find((item) => item.key === 'agy_claudegpt_5h');
  assert.equal(claude5h.remaining, 100);
  assert.equal(claude5h.resetAt, '2026-11-19T11:51:39Z');
  const gemini5h = windows.find((item) => item.key === 'agy_gemini_5h');
  assert.ok(Math.abs(gemini5h.remaining - 55.835575) < 0.001);
  assert.equal(gemini5h.resetAt, '2026-11-19T07:39:27Z');
  // 成员模型名单挂在 meter.models（同读数的模型聚成一簇），内部模型不进名单
  assert.deepEqual(gemini5h.models, ['Gemini 3 Flash', 'Gemini 2.5 Pro']);
  assert.deepEqual(claude5h.models, ['Claude Opus 5.5 (High)', 'GPT-OSS 120B (Medium)']);
});

// 本地守护进程（桌面版运行时）的付费档全量视图：与 2026-11 实测的 daemon 响应同构
const daemonSummary = {
  groups: [
    { displayName: 'Gemini Models', description: 'Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen', buckets: [
      { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.6718359, resetTime: '2026-11-25T17:26:56Z' },
      { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.43152887, resetTime: '2026-11-19T12:39:27Z' },
    ] },
    { displayName: 'Claude and GPT models', description: 'Models within this group: Claude Opus 5.5, GPT-OSS 120B', buckets: [
      { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1, resetTime: '2026-11-26T10:18:46Z' },
      { bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: '2026-11-19T15:18:46Z' },
    ] },
    { displayName: 'Gemini 4 Argon', description: 'For paid Pro plans, Argon quota is separate.', buckets: [
      { bucketId: 'gemini-argon-wtu-weekly', window: 'weekly', remainingFraction: 0.6503605, resetTime: '2026-11-25T16:11:16Z' },
    ] },
  ],
};
const daemonModels = {
  models: {
    'gemini-4-neon-low': { displayName: 'Gemini 4 Neon (Low)', quotaInfo: { remainingFraction: 0.43152887, resetTime: '2026-11-19T12:39:27Z' } },
    'gemini-4-argon-low': { displayName: 'Gemini 4 Argon (Low)', quotaInfo: { remainingFraction: 0.6503605, resetTime: '2026-11-25T16:11:16Z' } },
    'claude-opus-5-5-low': { displayName: 'Claude Opus 5.5 (Low)', quotaInfo: { remainingFraction: 1, resetTime: '2026-11-19T15:18:46Z' } },
  },
};

test('本地守护进程（无 agy CLI 回落）：本机同账号走守护进程取付费档全量 5 窗口，Argon 成员不混入 Gemini 池', async () => {
  const previousHomedir = os.homedir;
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-daemon-'));
  try {
    os.homedir = () => tempHome;
    const daemonDir = path.join(tempHome, '.gemini', 'antigravity', 'daemon');
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.writeFileSync(path.join(daemonDir, 'hub_2726.json'), JSON.stringify({ pid: 1, httpPort: 2726, httpsPort: 2725, csrfToken: 'csrf-test' }));
    const seen = [];
    const fetcher = async (url, init = {}) => {
      seen.push({ url, init });
      if (url.startsWith('http://127.0.0.1:2726/')) {
        if (!url.includes('x-codeium')) assert.equal(init.headers['x-codeium-csrf-token'], 'csrf-test');
        assert.equal(init.headers['connect-protocol-version'], '1');
        if (url.endsWith('RetrieveUserQuotaSummary')) return { ok: true, status: 200, json: async () => ({ response: daemonSummary }) };
        if (url.endsWith('GetAvailableModels')) return { ok: true, status: 200, json: async () => ({ response: daemonModels }) };
      }
      throw new Error(`不应有其它请求：${url}`);
    };
    const snapshot = { access_token: 'ya.test', refresh_token: '1//test', email: 'same@example.com' };
    const windows = await queryAccount(
      { id: 'a1' },
      antigravityProvider,
      '',
      fetcher,
      { [SNAPSHOT_KEY]: JSON.stringify(snapshot) },
      { agyCli: false, readLiveAuth: () => ({ access_token: 'ya.live', refresh_token: '1//live', email: 'same@example.com' }) },
    );

    // 全部走本地 daemon，没有 cloudcode 请求
    assert.equal(seen.length, 2);
    assert.ok(seen.every((item) => item.url.startsWith('http://127.0.0.1:2726/')));
    // 5 个窗口：Gemini 5h+7d、Claude/GPT 5h+7d、Argon 独立周池
    assert.deepEqual(windows.map((item) => item.key), ['agy_gemini_5h', 'agy_gemini_7d', 'agy_claudegpt_5h', 'agy_claudegpt_7d', 'agy_pool_gemini-4-argon_7d']);
    // 读数与重置时间对齐 daemon 响应
    const gemini5h = windows.find((item) => item.key === 'agy_gemini_5h');
    assert.ok(Math.abs(gemini5h.remaining - 43.152887) < 0.001);
    assert.equal(gemini5h.resetAt, '2026-11-19T12:39:27Z');
    // Argon 独立周池：动态 key + label 随 meter 下发，成员是 Argon 模型
    const argon = windows.find((item) => item.key === 'agy_pool_gemini-4-argon_7d');
    assert.ok(Math.abs(argon.remaining - 65.03605) < 0.001);
    assert.equal(argon.label, 'Gemini 4 Argon · 7 天');
    assert.deepEqual(argon.models, ['Gemini 4 Argon (Low)']);
    // Argon 模型不进 Gemini 家族池成员
    assert.deepEqual(gemini5h.models, ['Gemini 4 Neon (Low)']);
  } finally {
    os.homedir = previousHomedir;
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

test('本地守护进程防串号：非本机当前登录账号绝不读桌面版守护进程，直接走自身快照', async () => {
  const previousHomedir = os.homedir;
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-daemon-iso-'));
  try {
    os.homedir = () => tempHome;
    const daemonDir = path.join(tempHome, '.gemini', 'antigravity', 'daemon');
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.writeFileSync(path.join(daemonDir, 'hub_2726.json'), JSON.stringify({ pid: 1, httpPort: 2726, csrfToken: 'csrf-a' }));
    const seen = [];
    const fetcher = async (url) => {
      seen.push(url);
      if (url.startsWith('http://127.0.0.1:2726/')) throw new Error('不应命中 A 号的本地守护进程');
      if (url.includes('loadCodeAssist')) return { ok: true, status: 200, json: async () => ({ cloudaicompanionProject: 'p-b' }) };
      if (url.includes('fetchAvailableModels')) return { ok: true, status: 200, json: async () => modelsPayload };
      if (url.includes('retrieveUserQuotaSummary')) return { ok: true, status: 200, json: async () => summaryPayload };
      throw new Error(`意外请求：${url}`);
    };
    const snapshotB = { access_token: 'ya.b', refresh_token: '1//b', email: 'account-b@example.com' };
    const windows = await queryAccount(
      { id: 'b1' },
      antigravityProvider,
      '',
      fetcher,
      { [SNAPSHOT_KEY]: JSON.stringify(snapshotB) },
      { agyCli: false, readLiveAuth: () => ({ access_token: 'ya.a', refresh_token: '1//a', email: 'account-a@example.com' }) },
    );
    assert.ok(seen.every((url) => !url.startsWith('http://127.0.0.1:')));
    assert.deepEqual(windows.map((item) => item.key), ['agy_claudegpt_5h', 'agy_claudegpt_7d', 'agy_gemini_5h']);
  } finally {
    os.homedir = previousHomedir;
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

test('本地守护进程不可用时回落 cloudcode 直查', async () => {
  const previousHomedir = os.homedir;
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-daemon-dead-'));
  try {
    os.homedir = () => tempHome;
    // daemon 端口拒绝连接（模拟桌面版未运行 / 端口失效）
    const daemonDir = path.join(tempHome, '.gemini', 'antigravity', 'daemon');
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.writeFileSync(path.join(daemonDir, 'hub_9.json'), JSON.stringify({ httpPort: 9, csrfToken: 'x' }));
    fs.mkdirSync(path.join(tempHome, '.gemini', 'antigravity-cli', 'cache'), { recursive: true });
    fs.writeFileSync(path.join(tempHome, '.gemini', 'antigravity-cli', 'cache', 'default_project_id.txt'), 'default-cli-project\n');
    const fetcher = async (url, init = {}) => {
      if (url.startsWith('http://127.0.0.1:9/')) throw new Error('fetch failed');
      if (url.includes('loadCodeAssist')) return { ok: true, status: 200, json: async () => ({ cloudaicompanionProject: 'aicode-consumers' }) };
      if (url.includes('fetchAvailableModels')) return { ok: true, status: 200, json: async () => modelsPayload };
      if (url.includes('retrieveUserQuotaSummary')) return { ok: true, status: 200, json: async () => summaryPayload };
      throw new Error(`意外的请求：${url}`);
    };
    const snapshot = { access_token: 'ya.test', refresh_token: '1//test', email: 'same@example.com' };
    const windows = await queryAccount(
      { id: 'a1' },
      antigravityProvider,
      '',
      fetcher,
      { [SNAPSHOT_KEY]: JSON.stringify(snapshot) },
      { agyCli: false, readLiveAuth: () => snapshot },
    );
    assert.deepEqual(windows.map((item) => item.key), ['agy_claudegpt_5h', 'agy_claudegpt_7d', 'agy_gemini_5h']);
  } finally {
    os.homedir = previousHomedir;
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

test('池化解析：耗尽的桶 remainingFraction 缺省按 0、disabled 桶跳过、未知组走动态 key', () => {
  const exhausted = buildAntigravityWindows({}, {
    groups: [{ displayName: 'Gemini Models', buckets: [
      { window: '5h', remainingFraction: undefined, resetTime: '2026-11-19T07:39:27Z' },
      { window: 'weekly', remainingFraction: 0.4, resetTime: '2026-11-26T06:51:39Z' },
      { window: '5h', disabled: true, remainingFraction: 0.9 },
    ] }],
  }, meter);
  assert.equal(exhausted.find((item) => item.key === 'agy_gemini_5h').remaining, 0);
  assert.equal(exhausted.find((item) => item.key === 'agy_gemini_7d').remaining, 40);
  assert.equal(exhausted.length, 2);

  // 单模型特例组（如 Gemini 4 Argon，独立周桶）：动态 key + label 随 meter 下发
  const versioned = buildAntigravityWindows({}, {
    groups: [{ displayName: 'Gemini 4 Argon', buckets: [{ window: 'weekly', remainingFraction: 0.25, resetTime: '2026-11-26T06:51:39Z' }] }],
  }, meter);
  assert.equal(versioned.length, 1);
  assert.equal(versioned[0].key, 'agy_pool_gemini-4-argon_7d');
  assert.equal(versioned[0].label, 'Gemini 4 Argon · 7 天');

  // summary 整体失败：两池都从逐模型读数聚类推导
  const derived = buildAntigravityWindows(modelsPayload, null, meter);
  assert.deepEqual(derived.map((item) => item.key), ['agy_gemini_5h', 'agy_claudegpt_5h']);
  // 没有任何可用读数时显式报错
  assert.throws(() => buildAntigravityWindows({}, {}, meter), /额度池/);
});

test('账号查询：额度视图挂 CLI 默认项目（default-cli-project），不用 loadCodeAssist 的项目', async () => {
  const previousHomedir = os.homedir;
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-project-'));
  try {
    os.homedir = () => tempHome;
    fs.mkdirSync(path.join(tempHome, '.gemini', 'antigravity-cli', 'cache'), { recursive: true });
    fs.writeFileSync(path.join(tempHome, '.gemini', 'antigravity-cli', 'cache', 'default_project_id.txt'), 'default-cli-project\n');
    const seen = [];
    const fetcher = async (url, init = {}) => {
      seen.push({ url, init });
      if (url.includes('loadCodeAssist')) {
        return { ok: true, status: 200, json: async () => ({ cloudaicompanionProject: 'aicode-consumers', currentTier: { id: 'free-tier', name: 'Antigravity' }, paidTier: { id: 'g1-pro-tier' } }) };
      }
      if (url.includes('fetchAvailableModels')) {
        // loadCodeAssist 的项目只回空读数；默认项目回真实读数（94.5%）
        const body = JSON.parse(init.body || '{}');
        if (body.project === 'default-cli-project') {
          return { ok: true, status: 200, json: async () => modelsPayload };
        }
        return { ok: true, status: 200, json: async () => ({ models: { 'gemini-3-flash': { displayName: 'Gemini 3 Flash', quotaInfo: { remainingFraction: 1, resetTime: '2026-11-19T12:39:27Z' } } } }) };
      }
      if (url.includes('retrieveUserQuotaSummary')) {
        return { ok: true, status: 200, json: async () => summaryPayload };
      }
      throw new Error(`意外的请求：${url}`);
    };
    const snapshot = { access_token: 'ya.test', refresh_token: '1//test', email: 'alone@example.com' };
    const windows = await queryAccount({ id: 'a1' }, antigravityProvider, '', fetcher, { [SNAPSHOT_KEY]: JSON.stringify(snapshot) }, { agyCli: false, readLiveAuth: () => null });

    // loadCodeAssist 走生产 host，额度两步走 daily host 且都挂默认项目
    assert.equal(seen.length, 3);
    assert.equal(seen[0].url, `${AGY_HOST_PROD}/v1internal:loadCodeAssist`);
    assert.equal(JSON.parse(seen[0].init.body).metadata.ideType, 'ANTIGRAVITY');
    assert.equal(seen[1].url, `${AGY_HOST_DAILY}/v1internal:fetchAvailableModels`);
    assert.equal(JSON.parse(seen[1].init.body).project, 'default-cli-project');
    // 不发 entitlement：对导入的 consumer 凭据一律 INVALID_ARGUMENT
    assert.equal(JSON.parse(seen[1].init.body).entitlement, undefined);
    assert.equal(seen[2].url, `${AGY_HOST_DAILY}/v1internal:retrieveUserQuotaSummary`);
    assert.equal(JSON.parse(seen[2].init.body).project, 'default-cli-project');
    // UA 按 Antigravity 客户端伪装
    assert.match(seen[1].init.headers['User-Agent'], /^antigravity\/hub\//);
    // 读数来自默认项目的真实响应（Gemini 55.8%，而非 aicode-consumers 的 100%）
    assert.deepEqual(windows.map((item) => item.key), ['agy_claudegpt_5h', 'agy_claudegpt_7d', 'agy_gemini_5h']);
    assert.ok(Math.abs(windows.find((item) => item.key === 'agy_gemini_5h').remaining - 55.835575) < 0.001);
  } finally {
    os.homedir = previousHomedir;
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

test('账号查询：默认项目文件缺失用常量兜底，被 4xx 拒绝时回落 loadCodeAssist 项目', async () => {
  const previousHomedir = os.homedir;
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fallback-'));
  try {
    os.homedir = () => tempHome; // 无 default_project_id.txt → 常量 default-cli-project
    const seen = [];
    const fetcher = async (url, init = {}) => {
      seen.push({ url, body: JSON.parse(init.body || '{}') });
      if (url.includes('loadCodeAssist')) return { ok: true, status: 200, json: async () => ({ cloudaicompanionProject: 'fallback-project' }) };
      if (url.includes('fetchAvailableModels')) {
        // 默认项目被拒（如项目形态变更），回落 loadCodeAssist 项目成功
        if (JSON.parse(init.body || '{}').project === 'default-cli-project') return { ok: false, status: 404, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => modelsPayload };
      }
      if (url.includes('retrieveUserQuotaSummary')) return { ok: true, status: 200, json: async () => summaryPayload };
      throw new Error(`意外的请求：${url}`);
    };
    const snapshot = { access_token: 'ya.test', refresh_token: '1//test' };
    const windows = await queryAccount({ id: 'a1' }, antigravityProvider, '', fetcher, { [SNAPSHOT_KEY]: JSON.stringify(snapshot) }, { agyCli: false, readLiveAuth: () => null });
    const famCalls = seen.filter((item) => item.url.includes('fetchAvailableModels'));
    assert.equal(famCalls.length, 2);
    assert.equal(famCalls[0].body.project, 'default-cli-project');
    assert.equal(famCalls[1].body.project, 'fallback-project');
    // summary 跟随最终成功的项目
    assert.equal(seen[seen.length - 1].body.project, 'fallback-project');
    assert.equal(windows.length, 3);
  } finally {
    os.homedir = previousHomedir;
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

test('账号查询：summary 失败可容忍（逐模型读数兜底），401 报重新授权', async () => {
  const snapshot = { access_token: 'ya.test', refresh_token: '1//test' };
  const fetcher = async (url, init = {}) => {
    if (url.includes('loadCodeAssist')) return { ok: true, status: 200, json: async () => ({ cloudaicompanionProject: 'p1' }) };
    if (url.includes('retrieveUserQuotaSummary')) return { ok: false, status: 500, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => modelsPayload };
  };
  const windows = await queryAccount({ id: 'a1' }, antigravityProvider, '', fetcher, { [SNAPSHOT_KEY]: JSON.stringify(snapshot) }, { agyCli: false, readLiveAuth: () => null });
  assert.deepEqual(windows.map((item) => item.key), ['agy_gemini_5h', 'agy_claudegpt_5h']);

  // 无 refresh_token 的快照：401 不会触发续期，直接判凭据被拒
  await assert.rejects(
    () => queryAccount({ id: 'a1' }, antigravityProvider, '', async () => ({ ok: false, status: 401, json: async () => ({}) }), { [SNAPSHOT_KEY]: JSON.stringify({ access_token: 'ya.expired' }) }, { agyCli: false, readLiveAuth: () => null }),
    (error) => error.authStatus === 'reauth_required' && /Antigravity 凭据被拒绝/.test(error.message),
  );
});

test('凭据 blob 归一化与还原：保留 expiry / auth_method / token_type / writer_id，历史旧快照自动补过期时间促续期', () => {
  const normalized = antigravityAuthFromBlob({
    token: { access_token: 'ya.a', refresh_token: '1//r', token_type: 'Bearer', expiry: '2026-12-12T12:00:00Z', expires_in: 3599 },
    auth_method: 'consumer',
    id_token_email: 'Alone@Example.com',
    writer_id: 'w-1',
  });
  assert.deepEqual(normalized, {
    access_token: 'ya.a',
    refresh_token: '1//r',
    token_type: 'Bearer',
    expiry: '2026-12-12T12:00:00.000Z',
    expiry_date: Date.parse('2026-12-12T12:00:00Z'),
    expires_in: 3599,
    auth_method: 'consumer',
    email: 'alone@example.com',
    writer_id: 'w-1',
  });
  // 无损还原为 agy 识别的原生 JSON
  const restored = antigravityAuthToBlob(normalized);
  assert.equal(restored.token.access_token, 'ya.a');
  assert.equal(restored.token.refresh_token, '1//r');
  assert.equal(restored.token.expiry, '2026-12-12T12:00:00.000Z');
  assert.equal(restored.auth_method, 'consumer');
  assert.equal(restored.id_token_email, 'alone@example.com');
  assert.equal(restored.writer_id, 'w-1');
  // 历史旧快照（无 expiry，有 refresh_token）：还原时补过去时间促使 agy 首次运行换发并回写新 expiry
  const legacyRestored = antigravityAuthToBlob({ access_token: 'ya.old', refresh_token: '1//old', email: 'old@example.com' });
  assert.equal(legacyRestored.token.expiry, '2000-01-01T00:00:00Z');
  assert.equal(legacyRestored.auth_method, 'consumer');
  assert.equal(antigravityAuthFromBlob({ token: {} }), null);
  assert.equal(antigravityAuthFromBlob(null), null);
});

test('身份指纹：凭据 blob 的 Google 账号邮箱即稳定身份', () => {
  assert.deepEqual(cliIdentity('antigravity', { email: 'Alone@Example.com', refresh_token: '1//r' }), { fingerprint: 'alone@example.com', display: 'alone@example.com' });
  // 没有邮箱时退到 refresh_token 指纹（Google 的 refresh_token 不轮换，指纹稳定）
  const fallback = cliIdentity('antigravity', { refresh_token: '1//r' });
  assert.match(fallback.fingerprint, /^[0-9a-f]{16}$/);
  assert.equal(fallback.display, `…${fallback.fingerprint.slice(-6)}`);
});

test('续期：走 Antigravity 专属 OAuth client，invalid_grant 判永久失效', async () => {
  const success = await refreshCliAuth('antigravity', { access_token: 'ya.old', refresh_token: '1//r', email: 'a@b.c' }, async (url, init) => {
    assert.equal(url, 'https://oauth2.googleapis.com/token');
    const body = new URLSearchParams(init.body);
    assert.equal(body.get('client_id'), __constants.ANTIGRAVITY_CLIENT_ID);
    assert.equal(body.get('client_secret'), __constants.ANTIGRAVITY_CLIENT_SECRET);
    assert.equal(body.get('grant_type'), 'refresh_token');
    return { ok: true, status: 200, json: async () => ({ access_token: 'ya.new', expires_in: 3599, scope: 'https://www.googleapis.com/auth/cloud-platform' }) };
  });
  assert.equal(success.access_token, 'ya.new');
  assert.equal(success.email, 'a@b.c');
  assert.ok(success.expiry_date > Date.now());

  await assert.rejects(
    () => refreshCliAuth('antigravity', { refresh_token: '1//revoked' }, async () => ({ ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) })),
    (error) => error.permanent === true && error.authStatus === 'reauth_required' && /Antigravity 登录续期被拒绝/.test(error.message),
  );
});

test('刷新队列：Antigravity 池窗口按后缀归入 5 小时 / 7 天队列', async () => {
  const { buildRefreshQueues } = await import('../src/upcoming-refresh.js');
  const account = {
    id: 'a1',
    windows: [
      { key: 'agy_gemini_5h', remaining: 55, resetAt: new Date(Date.now() + 3600e3).toISOString() },
      { key: 'agy_claudegpt_7d', remaining: 90, resetAt: new Date(Date.now() + 86400e3).toISOString() },
      { key: 'agy_pool_gemini-4-argon_7d', remaining: 25, resetAt: new Date(Date.now() + 2 * 86400e3).toISOString() },
      // Gemini CLI 的模型池不进队列（现状保持）
      { key: 'gemini_pro', remaining: 80, resetAt: new Date(Date.now() + 5 * 3600e3).toISOString() },
    ],
  };
  const queues = buildRefreshQueues([account]);
  assert.equal(queues.find((queue) => queue.key === 'five_hour').items.length, 1);
  assert.equal(queues.find((queue) => queue.key === 'weekly').items.length, 2);
});

test('浪费统计：池窗口自动纳入（配置窗口 ∪ 实时窗口），付费/免费档都跟着实际池走', () => {
  const { resolveWasteWindows, matchesWasteWindowKey } = require('../electron/waste.cjs');
  // 付费档（本地守护进程全量视图）：两个家族周池 + Argon 动态特例池都参与浪费统计
  const paidWindows = buildAntigravityWindows(daemonModels, daemonSummary, meter);
  assert.deepEqual(
    resolveWasteWindows(builtinConfigs.antigravity, paidWindows.map((item) => item.key)),
    ['agy_gemini_7d', 'agy_claudegpt_7d', 'agy_pool_gemini-4-argon_7d'],
  );
  // 免费档（consumer 直查视图）：配置里的静态 Gemini 周池仍在候选里（账号级再按实际
  // 追踪过滤，见 waste-statistics.test.js），但不会凭空多出动态特例池
  const freeWindows = buildAntigravityWindows(modelsPayload, summaryPayload, meter);
  assert.deepEqual(resolveWasteWindows(builtinConfigs.antigravity, freeWindows.map((item) => item.key)), ['agy_gemini_7d', 'agy_claudegpt_7d']);
  // 池周期在 weekly 口径里照常计入
  assert.equal(matchesWasteWindowKey('agy_pool_gemini-4-argon_7d', 'weekly'), true);
  assert.equal(matchesWasteWindowKey('agy_gemini_5h', 'weekly'), false);
});

test('池化解析：重复的同名组只留第一个，不产生重复窗口键', () => {
  const duplicated = buildAntigravityWindows({}, {
    groups: [
      { displayName: 'Gemini Models', buckets: [{ window: 'weekly', remainingFraction: 0.5, resetTime: '2026-11-26T06:51:39Z' }] },
      { displayName: 'Gemini Models', buckets: [{ window: 'weekly', remainingFraction: 0.2, resetTime: '2026-11-26T06:51:39Z' }, { window: '5h', remainingFraction: 0.1, resetTime: '2026-11-19T07:39:27Z' }] },
    ],
  }, meter);
  assert.deepEqual(duplicated.map((item) => item.key), ['agy_gemini_7d']);
  assert.equal(duplicated[0].remaining, 50);
});

test('官方 agy CLI 多账号隔离查询：并发两号串行执行、各用隔离 HOME/token、续期 CAS 回写、透传代理与清洗环境', async () => {
  agyCli.__test.resetCaches();
  const realHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-real-home-'));
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-iso-root-'));
  try {
    fs.mkdirSync(path.join(realHome, '.gemini', 'antigravity-cli'), { recursive: true });
    fs.writeFileSync(path.join(realHome, '.gemini', 'antigravity-cli', 'installation_id'), 'inst-device-42\n');

    let inFlight = 0;
    let maxInFlight = 0;
    const runs = [];
    const mockRunner = async (_binary, args, opts) => {
      if (args[0] === '--version') return { code: 0, timedOut: false, stdout: '1.5.30\n', stderr: '' };
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((r) => setTimeout(r, 25));
        const tokFile = path.join(opts.cwd, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
        const instFile = path.join(opts.cwd, '.gemini', 'antigravity-cli', 'installation_id');
        const written = JSON.parse(fs.readFileSync(tokFile, 'utf8'));
        const inst = fs.readFileSync(instFile, 'utf8').trim();
        runs.push({ args, env: opts.env, email: written.id_token_email, refresh: written.token.refresh_token, inst });

        // 模拟 A 号在执行中被 agy 自动续期并写回 token 文件
        if (written.id_token_email === 'alpha@example.com') {
          fs.writeFileSync(tokFile, JSON.stringify({
            ...written,
            token: { ...written.token, access_token: 'ya.alpha.refreshed', expiry: '2026-12-12T20:00:00Z' },
          }));
          return {
            code: 0,
            timedOut: false,
            stderr: '',
            stdout: JSON.stringify({
              conversation_id: '',
              status: 'SUCCESS',
              num_turns: 0,
              command: {
                name: 'usage',
                data: {
                  groups: [
                    {
                      name: 'Gemini Models',
                      description: 'Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen',
                      buckets: [
                        { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.18, reset_time: '2026-12-13T03:00:00Z' },
                        { id: 'gemini-5h', window: '5h', remaining_fraction: 0.88, reset_time: '2026-12-12T15:00:00Z' },
                      ],
                    },
                    {
                      name: 'Gemini 4 Argon',
                      buckets: [{ id: 'gemini-argon-wtu-weekly', window: 'weekly', remaining_fraction: 0.65, reset_time: '2026-12-18T00:00:00Z' }],
                    },
                  ],
                },
              },
            }),
          };
        }
        return {
          code: 0,
          timedOut: false,
          stderr: '',
          stdout: JSON.stringify({
            conversation_id: '',
            status: 'SUCCESS',
            num_turns: 0,
            command: {
              name: 'usage',
              data: {
                groups: [
                  {
                    name: 'Gemini Models',
                    description: 'Models within this group: Gemini 4 Neon',
                    buckets: [
                      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.92, reset_time: '2026-12-19T00:00:00Z' },
                      { id: 'gemini-5h', window: '5h', remaining_fraction: 1 },
                    ],
                  },
                  {
                    name: 'Claude and GPT models',
                    description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
                    buckets: [
                      { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.72, reset_time: '2026-12-19T05:00:00Z' },
                    ],
                  },
                ],
              },
            },
          }),
        };
      } finally {
        inFlight -= 1;
      }
    };

    const refreshedEvents = [];
    const baseEnv = { PATH: process.env.PATH, GEMINI_API_KEY: 'should-be-scrubbed', GOOGLE_CLOUD_PROJECT: 'scrub-me' };
    const snapA = { access_token: 'ya.alpha.old', refresh_token: '1//alpha', email: 'alpha@example.com', auth_method: 'consumer' };
    const snapB = { access_token: 'ya.beta', refresh_token: '1//beta', email: 'beta@example.com', auth_method: 'consumer' };
    const sharedOpts = {
      proxyConfig: { proxyRules: 'http://127.0.0.1:7890' },
      agyCli: { binaryPath: 'C:\\fake\\agy.exe', env: baseEnv, home: realHome, tempRoot, platform: 'win32', runner: mockRunner },
      onCliAuth: (evt) => refreshedEvents.push(evt),
    };

    const [winA, winB] = await Promise.all([
      queryAccount({ id: 'acc-a' }, antigravityProvider, '', async () => { throw new Error('不应走 HTTP'); }, { [SNAPSHOT_KEY]: JSON.stringify(snapA) }, sharedOpts),
      queryAccount({ id: 'acc-b' }, antigravityProvider, '', async () => { throw new Error('不应走 HTTP'); }, { [SNAPSHOT_KEY]: JSON.stringify(snapB) }, sharedOpts),
    ]);

    // 1. 严格串行，同一时间只跑 1 个 agy
    assert.equal(maxInFlight, 1);
    assert.equal(runs.length, 2);
    // 2. 环境隔离、自动更新禁用、设备指纹一致、代理透传、敏感变量已清洗
    for (const run of runs) {
      assert.deepEqual(run.args, ['usage', '--output-format', 'json']);
      assert.equal(run.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
      assert.equal(run.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
      assert.equal(run.env.HOME, run.env.USERPROFILE);
      assert.equal(run.env.HTTPS_PROXY, 'http://127.0.0.1:7890');
      assert.equal(run.env.GEMINI_API_KEY, undefined);
      assert.equal(run.env.GOOGLE_CLOUD_PROJECT, undefined);
      assert.equal(run.inst, 'inst-device-42');
    }
    // 3. 两号结果完全独立，包含完整付费档池与从 description 提取的模型名单
    assert.equal(winA.find((w) => w.key === 'agy_gemini_7d').remaining, 18);
    assert.deepEqual(winA.find((w) => w.key === 'agy_gemini_7d').models, ['Gemini 4 Neon', 'Gemini 4 Hydrogen']);
    assert.equal(winA.find((w) => w.key === 'agy_pool_gemini-4-argon_7d').remaining, 65);
    assert.equal(winB.find((w) => w.key === 'agy_gemini_7d').remaining, 92);
    assert.deepEqual(winB.find((w) => w.key === 'agy_claudegpt_7d').models, ['Claude Opus 5.5', 'Claude Sonnet 5.5']);
    // 4. A 号续期的新 token 通过 onCliAuth 回写，B 号未变化不触发回写
    assert.equal(refreshedEvents.length, 1);
    assert.equal(refreshedEvents[0].account.id, 'acc-a');
    assert.equal(refreshedEvents[0].next.access_token, 'ya.alpha.refreshed');
    assert.equal(refreshedEvents[0].next.email, 'alpha@example.com');
    // 5. 临时隔离目录已清理干净
    assert.deepEqual(fs.readdirSync(tempRoot), []);
  } finally {
    fs.rmSync(realHome, { recursive: true, force: true });
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('官方 agy CLI 安全护栏：1.5.16 走 -p /usage、错误分类与失效熔断、误触模型轮次锁死二进制', async () => {
  agyCli.__test.resetCaches();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-'));
  try {
    // 1.5.18 走 -p /usage --output-format json --print-timeout ... 且绝不带 --disable-slash-commands
    let seenArgs = null;
    const res1518 = await agyCli.queryAntigravityViaCli(
      { access_token: 'ya.ok', refresh_token: '1//ok', email: 'u@example.com' },
      {
        binaryPath: '/fake/agy-1518',
        version: '1.5.18',
        tempRoot,
        runner: async (_bin, args) => {
          seenArgs = args;
          return {
            code: 0,
            timedOut: false,
            stderr: '',
            stdout: JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.5 }] }] } } }),
          };
        },
      },
    );
    assert.equal(res1518.ok, true);
    assert.equal(seenArgs[0], '-p');
    assert.equal(seenArgs[1], '/usage');
    assert.ok(!seenArgs.includes('--disable-slash-commands'));

    // ToS 封禁与验证链接提取 + 失效熔断（第二次后台调用不再拉起子进程）
    let spawnCount = 0;
    const badAuth = { access_token: 'ya.banned', refresh_token: '1//banned', email: 'ban@example.com' };
    const banRunner = async () => {
      spawnCount += 1;
      return { code: 1, timedOut: false, stdout: '', stderr: 'PERMISSION_DENIED (code 403): This service has been disabled in this account for violation of Terms of Service.' };
    };
    await assert.rejects(
      () => agyCli.queryAntigravityViaCli(badAuth, { binaryPath: '/fake/agy-1530', version: '1.5.30', tempRoot, runner: banRunner }),
      (error) => error.authStatus === 'reauth_required' && /违反服务条款/.test(error.message),
    );
    assert.equal(spawnCount, 1);
    assert.equal(agyCli.__test.hasSignInHold(badAuth), true);
    // 后台再次轮询直接命中熔断，不再拉起 agy
    await assert.rejects(
      () => agyCli.queryAntigravityViaCli(badAuth, { binaryPath: '/fake/agy-1530', version: '1.5.30', tempRoot, runner: banRunner }),
      (error) => error.authStatus === 'reauth_required',
    );
    assert.equal(spawnCount, 1);
    // 手动刷新（manual: true）绕过熔断真试一次
    await assert.rejects(
      () => agyCli.queryAntigravityViaCli(badAuth, { binaryPath: '/fake/agy-1530', version: '1.5.30', tempRoot, manual: true, runner: banRunner }),
      (error) => error.authStatus === 'reauth_required',
    );
    assert.equal(spawnCount, 2);

    // VALIDATION_REQUIRED 提取真实链接（跳过 support.google.com）
    const verify = agyCli.classifyAgyFailure('', 'VALIDATION_REQUIRED {"url":"https://support.google.com/help"} Please verify your account in your browser to continue: https://accounts.google.com/verify/abc');
    assert.equal(verify.hold, true);
    assert.match(verify.error.message, /https:\/\/accounts\.google\.com\/verify\/abc/);

    // 误触发模型轮次（num_turns > 0）：立即锁死该二进制并返回 fallback
    const billed = await agyCli.queryAntigravityViaCli(
      { access_token: 'ya.turn', refresh_token: '1//turn' },
      {
        binaryPath: '/fake/agy-broken',
        version: '1.5.22',
        tempRoot,
        runner: async () => ({ code: 0, timedOut: false, stderr: '', stdout: JSON.stringify({ status: 'SUCCESS', num_turns: 1, conversation_id: 'conv-1', response: 'hello' }) }),
      },
    );
    assert.equal(billed.ok, false);
    assert.equal(billed.fallback, true);
    assert.equal(billed.reason, 'cli-model-turn');
    // 第二次调用该锁死的二进制直接返回 cli-unsupported，不再执行 runner
    let secondCalled = false;
    const latched = await agyCli.queryAntigravityViaCli(
      { access_token: 'ya.turn', refresh_token: '1//turn' },
      {
        binaryPath: '/fake/agy-broken',
        version: '1.5.22',
        tempRoot,
        runner: async () => { secondCalled = true; return { code: 0, stdout: '', stderr: '' }; },
      },
    );
    assert.equal(secondCalled, false);
    assert.equal(latched.reason, 'cli-unsupported');

    // 仅带 ISO expiry（无 expiry_date）且无 refresh_token 的过期快照：前置拦截，绝不拉起 agy
    let expiredSpawned = false;
    await assert.rejects(
      () => agyCli.queryAntigravityViaCli(
        { access_token: 'ya.expired', expiry: '2020-01-01T00:00:00Z' },
        { binaryPath: '/fake/agy-1530', version: '1.5.30', tempRoot, runner: async () => { expiredSpawned = true; return { code: 0, stdout: '', stderr: '' }; } },
      ),
      (error) => error.authStatus === 'reauth_required' && /缺少 refresh_token/.test(error.message),
    );
    assert.equal(expiredSpawned, false);

    // 损坏快照槽位（SNAPSHOT_KEY 存在但内容不可解析）：即使本机有桌面版 daemon 也绝不回落串号
    const prevHome = os.homedir;
    const daemonHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-corrupt-'));
    try {
      os.homedir = () => daemonHome;
      const dDir = path.join(daemonHome, '.gemini', 'antigravity', 'daemon');
      fs.mkdirSync(dDir, { recursive: true });
      fs.writeFileSync(path.join(dDir, 'hub_2726.json'), JSON.stringify({ httpPort: 2726, csrfToken: 'c' }));
      let daemonHit = false;
      await assert.rejects(
        () => queryAccount(
          { id: 'corrupt-b' },
          antigravityProvider,
          '',
          async () => { daemonHit = true; return { ok: true, status: 200, json: async () => ({ response: daemonSummary }) }; },
          { [SNAPSHOT_KEY]: '{broken-json' },
          { agyCli: false, readLiveAuth: () => null },
        ),
        (error) => error.authStatus === 'reauth_required',
      );
      assert.equal(daemonHit, false);

      // 空字符串快照槽位同样严禁回落本机登录或桌面版守护进程
      await assert.rejects(
        () => queryAccount(
          { id: 'empty-b' },
          antigravityProvider,
          '',
          async () => { daemonHit = true; return { ok: true, status: 200, json: async () => ({ response: daemonSummary }) }; },
          { [SNAPSHOT_KEY]: '' },
          { agyCli: false, readDesktopLiveAuth: () => ({ access_token: 'ya.a', refresh_token: '1//a', email: 'a@example.com' }) },
        ),
        (error) => error.authStatus === 'reauth_required',
      );
      assert.equal(daemonHit, false);

      // 桌面版凭据缺失（无法证实 daemon 归属）时即使有 daemon 文件也不允许读 daemon
      let cloudHit = false;
      const fallbackWin = await queryAccount(
        { id: 'cli-file-b' },
        antigravityProvider,
        '',
        async (url) => {
          if (url.startsWith('http://127.0.0.1:')) { daemonHit = true; throw new Error('不应命中未核验的 daemon'); }
          cloudHit = true;
          if (url.includes('loadCodeAssist')) return { ok: true, status: 200, json: async () => ({ cloudaicompanionProject: 'p-cli' }) };
          if (url.includes('fetchAvailableModels')) return { ok: true, status: 200, json: async () => modelsPayload };
          if (url.includes('retrieveUserQuotaSummary')) return { ok: true, status: 200, json: async () => summaryPayload };
          throw new Error(url);
        },
        { [SNAPSHOT_KEY]: JSON.stringify({ access_token: 'ya.b', refresh_token: '1//b', email: 'b@example.com' }) },
        { agyCli: false, readDesktopLiveAuth: () => null },
      );
      assert.equal(daemonHit, false);
      assert.equal(cloudHit, true);
      assert.ok(fallbackWin.length > 0);
    } finally {
      os.homedir = prevHome;
      fs.rmSync(daemonHome, { recursive: true, force: true });
    }

    // 混合信封（同时带 SUCCESS usage 组与 num_turns > 0）：必须在采纳 summary 前立即拦截并锁死该二进制
    const mixed = await agyCli.queryAntigravityViaCli(
      { access_token: 'ya.mix', refresh_token: '1//mix' },
      {
        binaryPath: '/fake/agy-mixed',
        version: '1.5.22',
        tempRoot,
        runner: async () => ({
          code: 0,
          timedOut: false,
          stderr: '',
          stdout: JSON.stringify({
            status: 'SUCCESS',
            num_turns: 1,
            conversation_id: 'conv-mixed',
            command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.9 }] }] } },
          }),
        }),
      },
    );
    assert.equal(mixed.ok, false);
    assert.equal(mixed.reason, 'cli-model-turn');

    // Electron resolveProxy 解析：PROXY / HTTPS / SOCKS5 / DIRECT
    assert.deepEqual(agyCli.proxyConfigFromElectronResolved('PROXY 127.0.0.1:7890; DIRECT'), { proxyRules: 'http://127.0.0.1:7890' });
    assert.deepEqual(agyCli.proxyConfigFromElectronResolved('SOCKS5 127.0.0.1:1080'), { proxyRules: 'socks5://127.0.0.1:1080' });
    assert.deepEqual(agyCli.proxyConfigFromElectronResolved('HTTPS proxy.example.com:443'), { proxyRules: 'https://proxy.example.com:443' });
    assert.deepEqual(agyCli.proxyConfigFromElectronResolved('DIRECT'), { mode: 'system' });

    // 本机 live 镜像续期内存覆盖：同 refresh_token 仅采纳更新的 expiry，不串号
    agyAuthHelpers.resetAntigravitySecureCache();
    const prevLive = { access_token: 'ya.old', refresh_token: '1//live-r', expiry_date: Date.parse('2026-12-12T10:00:00Z'), email: 'live@example.com' };
    const newerLive = { access_token: 'ya.new', refresh_token: '1//live-r', expiry_date: Date.parse('2026-12-12T12:00:00Z'), email: 'live@example.com' };
    const staleLive = { access_token: 'ya.stale', refresh_token: '1//live-r', expiry_date: Date.parse('2026-12-12T11:00:00Z'), email: 'live@example.com' };
    assert.equal(agyAuthHelpers.cacheAntigravityLiveRefresh(prevLive, newerLive), true);
    assert.equal(agyAuthHelpers.cacheAntigravityLiveRefresh(prevLive, staleLive), false);
    assert.equal(agyAuthHelpers.cacheAntigravityLiveRefresh(prevLive, { ...newerLive, refresh_token: '1//other' }), false);
    agyAuthHelpers.resetAntigravitySecureCache();
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    agyCli.__test.resetCaches();
  }
});
