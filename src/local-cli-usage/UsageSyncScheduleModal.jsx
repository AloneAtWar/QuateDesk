import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Plus, Trash2, X } from 'lucide-react';

const MAX_TIMES = 32;
const PULL_DELAY_MINUTES = 5;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
// What follows an upload time: 00:00 → 00:05, 23:58 → 次日 00:03
const pullAfter = (time) => {
  const total = Number(time.slice(0, 2)) * 60 + Number(time.slice(3)) + PULL_DELAY_MINUTES;
  const clock = `${String(Math.floor((total % 1440) / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  return total >= 1440 ? `次日 ${clock}` : clock;
};
const problemOf = (times) => {
  if (times.some((time) => !TIME.test(time))) return '有未填写的时间，请填写或删除该行';
  const duplicate = times.find((time, index) => times.indexOf(time) !== index);
  return duplicate ? `时间重复：${duplicate}` : '';
};
const reasonOf = (error) => (error.message || '保存失败').replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');

// Popup for the upload times. The dialog itself never scrolls; only the list does once it
// outgrows its cap. Times are edited in place and saved together with the button below.
export default function UsageSyncScheduleModal({ schedule = [], busy = false, onClose, onSave }) {
  const titleId = useId();
  const dialog = useRef(null);
  const latest = useRef({ busy, onClose });
  latest.current = { busy, onClose };
  const [times, setTimes] = useState(schedule);
  const [adding, setAdding] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    const previous = document.activeElement;
    dialog.current?.querySelector('input:not(:disabled)')?.focus();
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        if (latest.current.busy) return;
        event.preventDefault(); latest.current.onClose();
      } else if (event.key === 'Tab') {
        const controls = [...(dialog.current?.querySelectorAll('button, input, select, a[href], [tabindex="0"]') || [])].filter((el) => !el.disabled && el.getClientRects().length);
        const first = controls[0], last = controls.at(-1);
        if (event.shiftKey && (document.activeElement === first || !dialog.current.contains(document.activeElement))) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => { document.removeEventListener('keydown', onKeyDown); if (previous?.isConnected) previous.focus(); };
  }, []);
  const full = times.length >= MAX_TIMES;
  const duplicate = TIME.test(adding) && times.includes(adding);
  const add = () => {
    if (!TIME.test(adding) || duplicate || full) return;
    setTimes((list) => [...list, adding]); setAdding(''); setError('');
  };
  const save = async (event) => {
    event.preventDefault();
    if (latest.current.busy) return;
    const problem = problemOf(times);
    if (problem) { setError(problem); return; }
    try { await onSave(times); }
    catch (error) { setError(reasonOf(error)); }
  };
  return createPortal(<div className="modal-backdrop usage-sync-schedule-backdrop" onClick={() => { if (!busy) onClose(); }}>
    <form className="modal usage-sync-schedule-modal" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={dialog} onSubmit={save} onClick={(event) => event.stopPropagation()}>
      <div className="modal-head">
        <div><h2 id={titleId}>同步时间</h2><small>每天到点上传本机档案，上传完 {PULL_DELAY_MINUTES} 分钟后再读取一次其他设备</small></div>
        <button type="button" className="icon-button" title="关闭（Esc）" aria-label="关闭同步时间" disabled={busy} onClick={onClose}><X size={16} /></button>
      </div>
      <div className="usage-sync-schedule-list" role="group" aria-label="同步时间">
        {times.length === 0 && <p className="usage-sync-schedule-empty">还没有同步时间，不会自动上传；仍可点击“立即同步”。</p>}
        {times.map((time, index) => <div className="usage-sync-schedule-row" key={index}>
          <input type="time" aria-label={`同步时间 ${index + 1}`} value={time} disabled={busy} onChange={(event) => { const value = event.target.value; setTimes((list) => list.map((item, at) => at === index ? value : item)); setError(''); }} />
          <span className="usage-sync-schedule-pull">{TIME.test(time) ? `${pullAfter(time)} 读取其他设备` : '请填写时间'}</span>
          <button type="button" className="row-icon-button danger" title="删除" aria-label={`删除 ${time || '未填写的时间'}`} disabled={busy} onClick={() => { setTimes((list) => list.filter((_, at) => at !== index)); setError(''); }}><Trash2 size={14} /></button>
        </div>)}
      </div>
      <div className="usage-sync-schedule-add">
        <input type="time" aria-label="新增同步时间" value={adding} disabled={busy || full} onChange={(event) => { setAdding(event.target.value); setError(''); }} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); add(); } }} />
        <button type="button" className="outline-button" disabled={busy || full || !TIME.test(adding) || duplicate} onClick={add}><Plus size={13} />添加</button>
        <small>{full ? `最多 ${MAX_TIMES} 个同步时间` : duplicate ? '该时间已在列表中' : '其他时间仍每 30 分钟读取一次'}</small>
      </div>
      {error && <div className="usage-archive-notice is-error" role="alert">{error}</div>}
      <div className="modal-actions">
        <button type="button" className="outline-button" disabled={busy} onClick={onClose}>取消</button>
        <button type="submit" className="primary-button" disabled={busy}>{busy ? '正在保存…' : '保存'}</button>
      </div>
    </form>
  </div>, document.body);
}
