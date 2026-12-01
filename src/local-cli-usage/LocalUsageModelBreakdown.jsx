// 模型拆分视图:不显示统计卡,标题下直接进入模型数据。
// 列为 模型 / Token 用量 / 缓存命中率 / 占比;缓存命中率 = 缓存读取 /(新输入+缓存读取+缓存写入),
// 该渠道不提供缓存字段时显示 —。合并开关只改变分组,不改变每行数值,条宽不按合并归一化。
import { useMemo } from 'react';
import { RotateCcw, X } from 'lucide-react';
import { formatLocalTokensCompact, formatLocalTokensExact, formatLocalPercent, localAgentsLine, toModelFilterKey } from './local-cli-usage-format';
import MergeSameModelsToggle from './MergeSameModelsToggle';
import RangeSelect from './RangeSelect';

// 固定周期:id 为天数;days = 0 表示"全部"。周期视图(浪费 → 查看期间本机消耗)
// 用 fixedRangeLabel 固定为该周期,不再提供周期选择
const BASE_RANGES = [
  { id: 1, label: '1天' },
  { id: 7, label: '7天' },
  { id: 30, label: '30天' },
  { id: 90, label: '90天' },
  { id: 365, label: '1年' },
  { id: 0, label: '全部' },
];

const cacheHitRatio = (row) => {
  const base = (row.inputTokens || 0) + (row.cacheReadTokens || 0) + (row.cacheWriteTokens || 0);
  if (base <= 0) return null;
  return (row.cacheReadTokens || 0) / base;
};

export default function LocalUsageModelBreakdown({ report, loading, error, rangeValue, onRangeChange, fixedRangeLabel = null, canMergeModels, mergeSameModels, onToggleMerge, sources, selectedAgent, onExcludeModel, excludedCount = 0, onResetExcluded }) {
  const agentNames = useMemo(() => Object.fromEntries((sources || []).map((source) => [source.agent, source.displayName])), [sources]);
  const models = report?.models || [];
  // 全部渠道 + 开启合并,或已指定单个渠道时,行内不再标注 CLI 来源
  const hideAgentLabel = (canMergeModels && mergeSameModels) || selectedAgent !== 'all';
  // 合并开关只改变分组,不改变每行数值;条宽按各行自身 total,不按合并后归一化
  const maxTotal = useMemo(() => models.reduce((max, row) => Math.max(max, row.totalTokens), 0), [models]);
  const periodTotal = useMemo(() => models.reduce((sum, row) => sum + (Number(row.totalTokens) || 0), 0), [models]);
  const rangeTitle = report?.range?.start ? `周期总计 ${formatLocalTokensExact(periodTotal)} Token · ${report.range.start} 至 ${report.range.end}` : (models.length ? `周期总计 ${formatLocalTokensExact(periodTotal)} Token` : undefined);
  const removable = typeof onExcludeModel === 'function';

  return <div className={`local-cli-models-view${removable ? ' removable' : ''}`}>
    <div className="local-cli-model-toolbar">
      <span className="local-cli-range-total" title={rangeTitle}>
        周期总计： <b>{models.length ? formatLocalTokensCompact(periodTotal) : '—'}</b> Token
      </span>
      {canMergeModels && <MergeSameModelsToggle checked={mergeSameModels} onChange={onToggleMerge} />}
      {fixedRangeLabel
        ? <span className="local-cli-range-select fixed" title="已按所选周期统计该期间的全部用量">{fixedRangeLabel}</span>
        : <RangeSelect value={rangeValue} options={BASE_RANGES} onChange={onRangeChange} ariaLabel="模型统计周期" />}
    </div>
    <div className="local-cli-model-table">
      <div className="local-cli-model-header" aria-hidden="true">
        <span className="col-model">{hideAgentLabel ? '模型' : '模型 / 渠道'}</span>
        <span className="col-usage">Token 用量</span>
        <span className="col-cache">缓存命中率</span>
        <span className="col-share">占比</span>
        {removable && <span className="col-action" />}
      </div>
      <div className="local-cli-model-list" tabIndex={0} aria-label="模型列表,纵向滚动">
        {loading && !models.length ? <div className="local-cli-models-hint block">正在读取模型数据…</div>
          : error && !models.length ? <div className="local-cli-models-hint block error">{error}</div>
            : !models.length ? <div className="local-cli-models-hint block">
              <div>
                <div>{excludedCount > 0 ? `当前范围没有剩余模型记录（已临时排除 ${excludedCount} 个模型）` : '这个范围没有本机用量记录'}</div>
                {excludedCount > 0 && onResetExcluded && <button type="button" className="outline-button local-cli-restore-inline" onClick={onResetExcluded}><RotateCcw size={12} /> 恢复全部模型</button>}
              </div>
            </div>
              : models.map((row) => {
                const agentsLine = localAgentsLine(row.agents, agentNames);
                const fullAgents = row.agents.map((id) => agentNames[id] || id).join(' + ');
                const ratio = cacheHitRatio(row);
                const tip = [
                  `${row.displayName}`,
                  `${fullAgents}${row.rawModels.length > 1 ? ` · ${row.rawModels.length} 个原始名称` : ''}`,
                  `新输入 ${formatLocalTokensExact(row.inputTokens)}`,
                  `缓存读取 ${formatLocalTokensExact(row.cacheReadTokens)}`,
                  `缓存写入 ${formatLocalTokensExact(row.cacheWriteTokens)}`,
                  `输出 ${formatLocalTokensExact(row.outputTokens)}`,
                  row.extraTokens > 0 ? `其他 ${formatLocalTokensExact(row.extraTokens)}` : null,
                  `合计 ${formatLocalTokensExact(row.totalTokens)} Token · ${formatLocalTokensExact(row.requests)} 次请求 · ${row.sessions} 个会话`,
                ].filter(Boolean).join('\n');
                return <div key={`${row.modelKey}-${row.agents.join('-')}`} className="local-cli-model-row" title={tip}>
                  <div className="col-model">
                    <b>{row.displayName}</b>
                    {!hideAgentLabel && <small>{agentsLine}{!canMergeModels ? '' : row.agents.length > 1 ? ` · ${row.agents.length} 个渠道` : ''}</small>}
                  </div>
                  <div className="col-usage">
                    <div className="col-bar"><span className="local-cli-total-bar" style={{ width: `${row.totalTokens > 0 && maxTotal > 0 ? Math.max(2, Math.round((row.totalTokens / maxTotal) * 100)) : 0}%` }} /></div>
                    <div className="col-total">{formatLocalTokensCompact(row.totalTokens)}</div>
                  </div>
                  <div className="col-cache">{ratio === null ? '—' : formatLocalPercent(ratio)}</div>
                  <div className="col-share">{formatLocalPercent(row.share)}</div>
                  {removable && <div className="col-action">
                    <button
                      type="button"
                      className="local-cli-model-row-remove"
                      title={`从当前界面移除 ${row.displayName}（仅本次查看生效）`}
                      aria-label={`从当前界面移除 ${row.displayName}`}
                      onClick={(event) => { event.stopPropagation(); onExcludeModel(toModelFilterKey(row.modelKey)); }}
                    ><X size={11} /></button>
                  </div>}
                </div>;
              })}
      </div>
    </div>
  </div>;
}
