const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('quotaDesk', {
  isDesktop: true,
  loadState: () => ipcRenderer.invoke('state:load'),
  saveState: (state) => ipcRenderer.invoke('state:save', state),
  saveCredential: (accountId, credential, variables) => ipcRenderer.invoke('credential:save', { accountId, credential, variables }),
  deleteCredential: (accountId) => ipcRenderer.invoke('credential:delete', accountId),
  pollAll: () => ipcRenderer.invoke('quota:poll-all'),
  pollAccount: (accountId) => ipcRenderer.invoke('quota:poll-account', accountId),
  getHistory: (accountId) => ipcRenderer.invoke('history:get', accountId),
  getRemoteViewStatus: () => ipcRenderer.invoke('remote:get-status'),
  setRemoteViewEnabled: (enabled) => ipcRenderer.invoke('remote:set-enabled', enabled),
  setRemoteViewPort: (port) => ipcRenderer.invoke('remote:set-port', port),
  rotateRemotePairingKey: () => ipcRenderer.invoke('remote:rotate-pairing-key'),
  confirmRemotePairingCode: (code) => ipcRenderer.invoke('remote:pair-confirm', code),
  removeRemoteViewDevice: (deviceId) => ipcRenderer.invoke('remote:remove-device', deviceId),
  getProviderUsage: (accountId, options) => ipcRenderer.invoke('usage:get', accountId, options),
  connectProviderUsage: (accountId) => ipcRenderer.invoke('usage:connect', accountId),
  disconnectProviderUsage: (accountId) => ipcRenderer.invoke('usage:disconnect', accountId),
  // 本机 CLI 用量:只暴露聚合报告与扫描动作,不暴露路径和原始事件
  getLocalCliUsageSummary: (options) => ipcRenderer.invoke('cliUsage:get-summary', options),
  getLocalCliUsageModels: (options) => ipcRenderer.invoke('cliUsage:get-models', options),
  getLocalCliUsageSources: (options) => ipcRenderer.invoke('cliUsage:get-sources', options),
  scanLocalCliUsage: () => ipcRenderer.invoke('cliUsage:scan'),
  getUsageArchives: () => ipcRenderer.invoke('archives:info'),
  exportUsageArchives: (options) => ipcRenderer.invoke('archives:export', options),
  importUsageArchives: () => ipcRenderer.invoke('archives:import'),
  updateUsageArchive: (options) => ipcRenderer.invoke('archives:update', options),
  deleteUsageArchive: (sourceId) => ipcRenderer.invoke('archives:delete', sourceId),
  getUsageSyncStatus: () => ipcRenderer.invoke('usage-sync:status'),
  saveUsageSyncConfig: (config) => ipcRenderer.invoke('usage-sync:save', config),
  testUsageSyncConnection: (config) => ipcRenderer.invoke('usage-sync:test', config),
  syncUsageArchives: () => ipcRenderer.invoke('usage-sync:run'),
  restoreUsageSyncSource: (sourceId) => ipcRenderer.invoke('usage-sync:restore', sourceId),
  onUsageSyncChanged: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('usage-sync:changed', listener);
    return () => ipcRenderer.removeListener('usage-sync:changed', listener);
  },
  onUsageArchivesChanged: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('archives:changed', listener);
    return () => ipcRenderer.removeListener('archives:changed', listener);
  },
  clearHistory: () => ipcRenderer.invoke('history:clear'),
  exportData: (options) => ipcRenderer.invoke('data:export', options),
  importData: () => ipcRenderer.invoke('data:import'),
  getCycles: (accountId) => ipcRenderer.invoke('cycles:get', accountId),
  testAccount: (accountId) => ipcRenderer.invoke('quota:test-account', accountId),
  testDraft: (draft) => ipcRenderer.invoke('quota:test-draft', draft),
  setWidgetVisible: (visible) => ipcRenderer.invoke('widget:set-visible', visible),
  getWidgetVisible: () => ipcRenderer.invoke('widget:get-visible'),
  setWidgetSize: (size) => ipcRenderer.invoke('widget:set-size', size),
  setTheme: (theme) => ipcRenderer.invoke('app:set-theme', theme),
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  scanCcswitchImport: () => ipcRenderer.invoke('import:scan-ccswitch'),
  applyCcswitchImport: (selectedIds) => ipcRenderer.invoke('import:apply-ccswitch', selectedIds),
  readCliLogins: () => ipcRenderer.invoke('cli:read-live'),
  importCliLogin: (kind, options) => ipcRenderer.invoke('cli:import-live', kind, options),
  startAntigravityLogin: () => ipcRenderer.invoke('antigravity:login-start'),
  submitAntigravityLoginCode: (key, code) => ipcRenderer.invoke('antigravity:login-submit', key, code),
  importAntigravityLogin: (key, options) => ipcRenderer.invoke('antigravity:login-import', key, options),
  cancelAntigravityLogin: (key) => ipcRenderer.invoke('antigravity:login-cancel', key),
  startKimiQrLogin: () => ipcRenderer.invoke('kimi:qr-start'),
  pollKimiQrLogin: (code) => ipcRenderer.invoke('kimi:qr-poll', code),
  importKimiQrLogin: (code, options) => ipcRenderer.invoke('kimi:qr-import', code, options),
  startMimoLogin: (flowId) => ipcRenderer.invoke('mimo:login-start', flowId),
  cancelMimoLogin: (flowId, code) => ipcRenderer.invoke('mimo:login-cancel', { flowId, code }),
  importMimoLogin: (code, options) => ipcRenderer.invoke('mimo:login-import', code, options),
  startCopilotDeviceLogin: () => ipcRenderer.invoke('copilot:device-start'),
  pollCopilotDeviceLogin: (key) => ipcRenderer.invoke('copilot:device-poll', key),
  importCopilotDeviceLogin: (key, options) => ipcRenderer.invoke('copilot:device-import', key, options),
  openMainWindow: () => ipcRenderer.invoke('window:open-main'),
  togglePin: () => ipcRenderer.invoke('window:toggle-pin'),
  getPin: () => ipcRenderer.invoke('window:get-pin'),
  closeMainWindow: () => ipcRenderer.invoke('window:close-main'),
  resetWindowSize: () => ipcRenderer.invoke('window:reset-size'),
  toggleMaximize: () => ipcRenderer.invoke('window:toggle-maximize'),
  getMaximized: () => ipcRenderer.invoke('window:get-maximized'),
  toggleDevTools: () => ipcRenderer.invoke('devtools:toggle'),
  moveWidget: (deltaX, deltaY, pointerX, pointerY) => ipcRenderer.send('widget:move', { deltaX, deltaY, pointerX, pointerY }),
  getVersion: () => ipcRenderer.invoke('app:get-version'),
  getAutoLaunch: () => ipcRenderer.invoke('app:get-auto-launch'),
  setAutoLaunch: (enabled) => ipcRenderer.invoke('app:set-auto-launch', enabled),
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
  getUpdateStatus: () => ipcRenderer.invoke('update:get-status'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  onUpdateStatus: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('update:status', listener);
    return () => ipcRenderer.removeListener('update:status', listener);
  },
  onStateUpdated: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('state:updated', listener);
    return () => ipcRenderer.removeListener('state:updated', listener);
  },
  onMaximizedChange: (callback) => {
    const listener = (_event, maximized) => callback(maximized);
    ipcRenderer.on('window:maximized', listener);
    return () => ipcRenderer.removeListener('window:maximized', listener);
  },
});
