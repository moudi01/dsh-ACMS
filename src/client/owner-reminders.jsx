import React, { useEffect, useState } from 'react';
import { api } from './api.js';
import { currentWorkbench } from './reminder-navigation.js';

const labels = { decisions: '需要我决定', completed: '目标完成', failures: '执行停止，需要处理' };
export function OwnerReminderSettings() {
  const [view, setView] = useState(null), [selected, setSelected] = useState(null);
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    api.reminders({}, controller.signal).then(value => { setView(value); setSelected(value.categories); setError(''); })
      .catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [reload]);
  const destination = currentWorkbench();
  async function save() {
    setBusy(true); setError('');
    try { const value = await api.reminderAction({ action: 'configure', revision: view.revision, categories: selected, workbench: destination });
      setView(value); setSelected(value.categories);
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  }
  return <section className="acms-panel"><h2>本机关键提醒</h2>
    <p>DSH 宿主运行时，通过 Windows 通知区域提醒。点击提醒可打开对应任务或目标。</p>
    {view && !view.supported && <p>当前宿主系统未提供桌面提醒。</p>}
    {view?.supported && !destination && <p>请从 DSH 桌面或本机工作台地址开启提醒。</p>}
    {selected && Object.entries(labels).map(([key, label]) => <label key={key} className="acms-checkbox">
      <input type="checkbox" disabled={busy || !view.supported || (!destination && !selected[key])} checked={selected[key]}
        onChange={e => setSelected({ ...selected, [key]: e.target.checked })} />{label}</label>)}
    {view?.supported && <button disabled={busy || !selected || !Object.keys(labels).some(k => selected[k] !== view.categories[k])}
      onClick={save}>保存提醒设置</button>}
    {view?.lastError && <p role="status">{view.lastError}</p>}
    {error && <p role="alert">{error} <button onClick={() => setReload(n => n + 1)}>重新读取</button></p>}
  </section>;
}
