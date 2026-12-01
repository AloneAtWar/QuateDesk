const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { app, safeStorage } = require('electron');
const { readJsonSafe, writeJsonDurable, listDailySnapshots } = require('./json-file.cjs');
const { appendHistoryPoint, pruneHistory } = require('./history.cjs');
const { extractCycles, mergeCycles, dedupeCycles, purgeGhostCycles, repairDowngradedCycles } = require('./waste.cjs');
const { REMOTE_PORT } = require('./remote-view.cjs');

// 本机预览允许同时存活的会话令牌数:多个预览标签页并存,超出后最旧的先失效
const LOCAL_PREVIEW_TOKEN_LIMIT = 3;

class DesktopStore {
  constructor() {
    const root = app.getPath('userData');
    this.statePath = path.join(root, 'state.json');
    this.credentialsPath = path.join(root, 'credentials.json');
    this.historyPath = path.join(root, 'history.json');
    this.cyclesPath = path.join(root, 'cycles.json');
    this.cyclesRepairPath = path.join(root, 'cycles-repair.json');
    this.remoteAccessPath = path.join(root, 'remote-access.json');
    this.windowStatePath = path.join(root, 'window-state.json');
    this.usageSyncConfigPath = path.join(root, 'usage-sync-config.json');
    this.usageSyncStatePath = path.join(root, 'usage-sync-state.json');
    this.localPreviewTokenHashes = [];
    this.recoveryNotices = [];
  }

  readJson(filePath, fallback) {
    const result = readJsonSafe(filePath, fallback);
    if (result.quarantined || result.recoveredFrom) {
      const notice = result.recoveredFrom
        ? `${path.basename(filePath)} 已损坏（现场已隔离到 ${path.basename(result.quarantined)}），从备份 ${path.basename(result.recoveredFrom)} 恢复`
        : `${path.basename(filePath)} 已损坏且无可用备份（现场已隔离到 ${path.basename(result.quarantined)}），以默认值启动`;
      this.recoveryNotices.push(notice);
      try { fs.appendFileSync(path.join(path.dirname(filePath), 'recovery.log'), `[${new Date().toISOString()}] ${notice}\n`, 'utf8'); }
      catch {}
    }
    return result.value;
  }

  consumeRecoveryNotices() {
    const notices = this.recoveryNotices;
    this.recoveryNotices = [];
    return notices;
  }

  // 主窗口尺寸/位置记忆：与 state.json 分开存放，避免渲染进程整体保存 state 时把它冲掉
  loadMainWindowState() { return this.readJson(this.windowStatePath, null); }
  saveMainWindowState(bounds) { writeJsonDurable(this.windowStatePath, bounds); return bounds; }

  loadState() { return this.readJson(this.statePath, null); }
  saveState(state) { writeJsonDurable(this.statePath, state); return state; }

  // Sync credentials are main-process-only and excluded from ordinary data exports.
  loadUsageSyncConfig() {
    const saved = this.readJson(this.usageSyncConfigPath, {});
    const { enabled, endpoint, username, folder, schedule } = saved;
    if (!saved.secrets) return { enabled, endpoint, username, folder, schedule };
    if (!safeStorage.isEncryptionAvailable() || (process.platform === 'linux' && safeStorage.getSelectedStorageBackend?.() === 'basic_text')) throw new Error('系统凭据加密不可用');
    const secrets = JSON.parse(safeStorage.decryptString(Buffer.from(saved.secrets, 'base64')));
    return { enabled, endpoint, username, folder, schedule, password: secrets.password, passphrase: secrets.passphrase };
  }

  saveUsageSyncConfig({ enabled, endpoint, username, folder, schedule, password, passphrase }) {
    if (!safeStorage.isEncryptionAvailable() || (process.platform === 'linux' && safeStorage.getSelectedStorageBackend?.() === 'basic_text')) throw new Error('系统凭据加密不可用，无法保存同步密码');
    const secrets = safeStorage.encryptString(JSON.stringify({ password, passphrase })).toString('base64');
    writeJsonDurable(this.usageSyncConfigPath, { version: 1, enabled, endpoint, username, folder, schedule, secrets });
  }

  loadUsageSyncState() { return this.readJson(this.usageSyncStatePath, null); }
  saveUsageSyncState(state) { writeJsonDurable(this.usageSyncStatePath, state); }

  // 额度历史：{ accountId: [{ at, windows: { key: { remaining, amount, unit } } }] }
  loadHistory() { return this.readJson(this.historyPath, {}); }

  saveHistory(history) { writeJsonDurable(this.historyPath, history || {}); return history || {}; }

  appendHistory(accountId, windows, retentionDays) {
    writeJsonDurable(this.historyPath, appendHistoryPoint(this.loadHistory(), accountId, windows, Date.now(), retentionDays));
  }

  getHistory(accountId, retentionDays) {
    const history = pruneHistory(this.loadHistory(), retentionDays);
    writeJsonDurable(this.historyPath, history);
    return history[accountId] || [];
  }

  clearHistory() { writeJsonDurable(this.historyPath, {}); return true; }

  loadRemoteAccess() {
    const saved = this.readJson(this.remoteAccessPath, {});
    const decrypt = (value) => {
      if (!value || !safeStorage.isEncryptionAvailable()) return '';
      try { return safeStorage.decryptString(Buffer.from(value, 'base64')); }
      catch { return ''; }
    };
    const port = Number(saved.port);
    return {
      enabled: Boolean(saved.enabled),
      pairingKey: decrypt(saved.pairingKey),
      // 电脑端实例身份：与 IP/端口无关，手机 App 靠它在多网卡/换网络时识别"同一台电脑"
      instanceId: typeof saved.instanceId === 'string' && /^[\w-]{8,64}$/.test(saved.instanceId) ? saved.instanceId : '',
      // 旧版本会把「本机预览」写进设备列表,读入时直接丢弃,不进配对设备
      devices: Array.isArray(saved.devices) ? saved.devices.filter((device) => device && device.id !== 'local-preview' && typeof device.id === 'string' && /^[\w-]{1,128}$/.test(device.id) && /^[a-f\d]{64}$/i.test(device.tokenHash || '')).map((device) => ({
        id: device.id,
        name: String(device.name || '未命名设备').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 60) || '未命名设备',
        tokenHash: device.tokenHash.toLowerCase(),
        pairedAt: typeof device.pairedAt === 'string' ? device.pairedAt : null,
      })) : [],
      port: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : REMOTE_PORT,
    };
  }

  saveRemoteAccess({ enabled, pairingKey = '', instanceId = '', devices = [], port = REMOTE_PORT }) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('系统凭据加密不可用，无法启用远程查看');
    const normalizedPort = Number(port);
    if (!Number.isInteger(normalizedPort) || normalizedPort < 1024 || normalizedPort > 65535) throw new Error('访问端口必须是 1024–65535 之间的整数');
    const safeDevices = (Array.isArray(devices) ? devices : []).filter((device) => device && typeof device.id === 'string' && /^[\w-]{1,128}$/.test(device.id) && /^[a-f\d]{64}$/i.test(device.tokenHash || '')).map((device) => ({
      id: device.id,
      name: String(device.name || '未命名设备').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 60) || '未命名设备',
      tokenHash: device.tokenHash.toLowerCase(),
      pairedAt: typeof device.pairedAt === 'string' ? device.pairedAt : new Date().toISOString(),
    }));
    writeJsonDurable(this.remoteAccessPath, {
      enabled: Boolean(enabled),
      pairingKey: pairingKey ? safeStorage.encryptString(String(pairingKey)).toString('base64') : '',
      instanceId: typeof instanceId === 'string' && /^[\w-]{8,64}$/.test(instanceId) ? instanceId : '',
      devices: safeDevices,
      port: normalizedPort,
    });
  }

  // 设备令牌全局有效;本机预览令牌只存哈希于进程内存,且仅回环连接可用
  matchTokenHashes(token, hashes) {
    const digest = crypto.createHash('sha256').update(String(token || '')).digest('hex');
    return hashes.some((hash) => {
      const left = Buffer.from(digest, 'hex');
      const right = Buffer.from(hash, 'hex');
      return left.length === right.length && crypto.timingSafeEqual(left, right);
    });
  }

  isRemoteTokenAuthorized(token, { loopback = false } = {}) {
    const hashes = [...this.loadRemoteAccess().devices.map((device) => device.tokenHash), ...(loopback ? this.localPreviewTokenHashes : [])];
    return this.matchTokenHashes(token, hashes);
  }

  // 令牌作用域:device=配对设备(全局有效);local=本机预览(仅回环);null=无效
  // v1 API 用它区分数据可见面(如项目目录名只对本机令牌展示)
  remoteTokenScope(token, { loopback = false } = {}) {
    if (this.matchTokenHashes(token, this.loadRemoteAccess().devices.map((device) => device.tokenHash))) return 'device';
    if (loopback && this.matchTokenHashes(token, this.localPreviewTokenHashes)) return 'local';
    return null;
  }

  pairRemoteDevice({ pairingKey, id, name }) {
    const config = this.loadRemoteAccess();
    const supplied = Buffer.from(String(pairingKey || ''));
    const expected = Buffer.from(String(config.pairingKey || ''));
    if (!expected.length || supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) throw new Error('配对信息已失效，请在电脑端刷新配对信息后重试');
    return this.issueRemoteDeviceToken({ id, name });
  }

  // 4 位配对码流程：授权来自电脑版界面的人工输码确认，签发令牌时无需再校验配对密钥
  issueRemoteDeviceToken({ id, name }) {
    const config = this.loadRemoteAccess();
    if (typeof id !== 'string' || !/^[\w-]{8,128}$/.test(id)) throw new Error('设备标识无效，请刷新页面后重新配对');
    const deviceName = String(name || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 60);
    if (!deviceName) throw new Error('请填写设备名称');
    const token = crypto.randomBytes(32).toString('base64url');
    const device = { id, name: deviceName, tokenHash: crypto.createHash('sha256').update(token).digest('hex'), pairedAt: new Date().toISOString() };
    const devices = [...config.devices.filter((item) => item.id !== id), device];
    this.saveRemoteAccess({ ...config, devices });
    return { token, deviceId: device.id, deviceName: device.name };
  }

  // 本机预览:同一台电脑经 127.0.0.1 打开远程页时免配对码换取只读令牌。
  // 令牌哈希只存进程内存,不落盘、不占用配对设备列表;保留最近几张,多个预览标签页不会互相顶掉
  pairLocalPreview() {
    const token = crypto.randomBytes(32).toString('base64url');
    this.localPreviewTokenHashes.push(crypto.createHash('sha256').update(token).digest('hex'));
    if (this.localPreviewTokenHashes.length > LOCAL_PREVIEW_TOKEN_LIMIT) this.localPreviewTokenHashes.splice(0, this.localPreviewTokenHashes.length - LOCAL_PREVIEW_TOKEN_LIMIT);
    return { token, deviceId: 'local-preview', deviceName: '本机预览' };
  }

  removeRemoteDevice(id) {
    const config = this.loadRemoteAccess();
    this.saveRemoteAccess({ ...config, devices: config.devices.filter((device) => device.id !== id) });
    return this.listRemoteDevices();
  }

  listRemoteDevices() {
    const config = this.loadRemoteAccess();
    return config.devices.map(({ id, name, pairedAt }) => ({ id, name, pairedAt }));
  }

  // 周期浪费档案：{ accountId: [{ window, from, end, kind, observedAt, remaining, amount, limit, gapMs, reliable }] }
  // 永久保留，不受历史保留时长影响；每次全量扫描该账号历史提取，靠 mergeCycles 去重，天然支持回填
  loadCycles() { return this.readJson(this.cyclesPath, {}); }

  saveCycles(cycles) { writeJsonDurable(this.cyclesPath, cycles || {}); return cycles || {}; }

  archiveCycles(accountId, windowKeys) {
    if (!accountId || !Array.isArray(windowKeys) || !windowKeys.length) return;
    const points = this.loadHistory()[accountId] || [];
    if (points.length < 2) return;
    const all = this.loadCycles();
    // 合并前先清掉旧版算法可能留下的幽灵档案（early+natural 重复归档），有变化就回写。
    // coveredFrom 传入历史覆盖范围：范围内的旧记录以全量重扫的新链条为准，误报会被丢弃
    const previous = all[accountId] || [];
    const coveredFrom = Date.parse(points[0]?.at);
    const merged = mergeCycles(purgeGhostCycles(previous), extractCycles(points, windowKeys), Number.isFinite(coveredFrom) ? coveredFrom : null);
    if (JSON.stringify(merged) !== JSON.stringify(previous)) {
      all[accountId] = merged;
      writeJsonDurable(this.cyclesPath, all);
    }
  }

  getCycles(accountId) { return dedupeCycles(purgeGhostCycles(this.loadCycles()[accountId] || [])); }

  // 启动时全量清洗一次：历史账号（已停更/停用）的幽灵档案与重复档案也一并清除
  purgeAllCycles() {
    const all = this.loadCycles();
    const next = Object.fromEntries(Object.entries(all).map(([accountId, cycles]) => [accountId, dedupeCycles(purgeGhostCycles(cycles))]));
    if (JSON.stringify(next) !== JSON.stringify(all)) writeJsonDurable(this.cyclesPath, next);
  }

  clearCycles() {
    writeJsonDurable(this.cyclesPath, {});
    // 修复标记一并落位：档案是被用户主动清空的，之后启动不能从快照复活
    writeJsonDurable(this.cyclesRepairPath, { doneAt: new Date().toISOString(), cleared: true });
    return true;
  }

  // 一次性修复被 v0.6.18–0.7.0 改写的周期档案（mergeCycles 当时会把越过降采样线的
  // 可靠档案覆盖成失真记录）。来源是 json-file 的滚动 .bak 与每日快照——都是改写前的
  // 完好档案；标记文件保证只跑一次，手动清空的档案不会在下次启动被快照复活。
  // 修复必须赶在每日快照的保留窗口（7 份）轮转掉完好版本之前完成。
  repairCyclesOnce() {
    try {
      if (this.readJson(this.cyclesRepairPath, null)?.doneAt) return { repaired: [] };
      const backups = [`${this.cyclesPath}.bak`, ...listDailySnapshots(this.cyclesPath).slice().reverse()]
        .map((file) => readJsonSafe(file, null).value)
        .filter((value) => value && typeof value === 'object');
      const { cycles, repaired } = repairDowngradedCycles(this.loadCycles(), backups);
      if (repaired.length) this.saveCycles(cycles);
      writeJsonDurable(this.cyclesRepairPath, { doneAt: new Date().toISOString(), repaired: repaired.length });
      return { repaired };
    } catch (error) {
      // 修复失败不影响启动；标记未写入，下次启动会再试
      return { repaired: [], error: String(error?.message || error) };
    }
  }

  // 删除账号后清理它的周期档案
  pruneCyclesAccounts(accountIds) {
    const valid = new Set(accountIds);
    const all = this.loadCycles();
    const next = Object.fromEntries(Object.entries(all).filter(([accountId]) => valid.has(accountId)));
    writeJsonDurable(this.cyclesPath, next);
  }

  // 删除账号后清理它的历史，同时按当前保留天数裁剪
  pruneHistoryAccounts(accountIds, retentionDays) {
    writeJsonDurable(this.historyPath, pruneHistory(this.loadHistory(), retentionDays, Date.now(), new Set(accountIds)));
  }

  loadCredentials() { return this.readJson(this.credentialsPath, {}); }

  getSecrets(accountId) {
    const encrypted = this.loadCredentials()[accountId];
    if (!encrypted || !safeStorage.isEncryptionAvailable()) return { credential: '', variables: {} };
    const plain = safeStorage.decryptString(Buffer.from(encrypted, 'base64'));
    try {
      const parsed = JSON.parse(plain);
      if (parsed && typeof parsed === 'object' && parsed.version === 2) return { credential: String(parsed.credential || ''), variables: parsed.variables || {} };
    } catch {}
    return { credential: plain, variables: {} };
  }

  saveCredential(accountId, credential, variables) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows credential encryption is unavailable');
    const credentials = this.loadCredentials();
    const existing = this.getSecrets(accountId);
    const nextVariables = variables && typeof variables === 'object' ? { ...existing.variables, ...variables } : existing.variables;
    const payload = JSON.stringify({ version: 2, credential: credential || existing.credential || '', variables: nextVariables });
    credentials[accountId] = safeStorage.encryptString(payload).toString('base64');
    writeJsonDurable(this.credentialsPath, credentials);
    return true;
  }

  deleteSecretVariable(accountId, key) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows credential encryption is unavailable');
    const credentials = this.loadCredentials();
    if (!credentials[accountId]) return true;
    const existing = this.getSecrets(accountId);
    const nextVariables = { ...(existing.variables || {}) };
    delete nextVariables[key];
    const payload = JSON.stringify({ version: 2, credential: existing.credential || '', variables: nextVariables });
    credentials[accountId] = safeStorage.encryptString(payload).toString('base64');
    writeJsonDurable(this.credentialsPath, credentials);
    return true;
  }

  getCredential(accountId) { return this.getSecrets(accountId).credential; }

  deleteCredential(accountId) {
    const credentials = this.loadCredentials();
    delete credentials[accountId];
    writeJsonDurable(this.credentialsPath, credentials);
    return true;
  }
}

module.exports = { DesktopStore };
