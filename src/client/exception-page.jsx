import React, { useEffect, useState } from 'react';
import { api } from './api.js';

const types = { blocked: '持续阻塞', failure: '失败', rework: '反复返工', cleanup: '清理待核对' };
const actors = { owner: '所有者', member: '项目成员', agent: '智能体', 'user-agent': '外部智能体', system: '调度器', unknown: '未记录' };
const actions = { opened: '首次记录', updated: '证据更新', resolved: '已解除' };
const displayTime = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '时间未记录';

function useReport(params, cursor, refresh) {
  const key = new URLSearchParams(params).toString(), [response,setResponse] = useState(null), [tick,setTick] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let timer;
    api.exceptions(new URLSearchParams(key),controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setResponse({ key,result });
      if (result.nextThresholdAt != null) timer = setTimeout(() => setTick(n => n + 1),
        Math.max(50,Math.min(2147483647,result.nextThresholdAt - Date.now() + 10)));
    }).catch(error => { if (!controller.signal.aborted) setResponse({ key,error: error.message }); });
    return () => { controller.abort(); clearTimeout(timer); };
  },[key,cursor,refresh,tick]);
  return response?.key === key ? response : null;
}
export const useExceptionCount = (cursor, refresh) => useReport({ summary: '1' },cursor,refresh)?.result?.openCount;
export function ExceptionPage({ cursor, refresh, changed, select, navigate }) {
  const [filters,setFilters] = useState({ state: 'open' }), [offset,setOffset] = useState(0);
  const [minutes,setMinutes] = useState(''), [error,setError] = useState(''), [saving,setSaving] = useState(false);
  const [localRefresh,setLocalRefresh] = useState(0), [source,setSource] = useState(null);
  const params = Object.fromEntries(Object.entries(filters).filter(([,v]) => v).map(([k,v]) =>
    [k,(k === 'from' || k === 'to') ? new Date(v).toISOString() : v]));
  const response = useReport({ ...params, offset },cursor,refresh + localRefresh), result = response?.result;
  useEffect(() => { if (result) setMinutes(String(result.blockedMinutes)); },[result?.revision]);
  const filter = (key,value) => {
    setFilters(old => ({ ...old,[key]: value,...(key === 'projectId' ? { goalId: '' } : {}) }));
    setOffset(0); setSource(null); setError('');
  };
  async function save() {
    setSaving(true); setError('');
    try { await api.exceptionThreshold(Number(minutes),result.revision); changed(); setLocalRefresh(n => n + 1); }
    catch (e) { setError(e.message); setLocalRefresh(n => n + 1); } finally { setSaving(false); }
  }
  async function download() {
    setSaving(true); setError('');
    try {
      const documentBody = await api.exceptions({ ...params, export: '1' });
      const url = URL.createObjectURL(new Blob([JSON.stringify(documentBody,null,2)],{ type: 'application/json' }));
      const link = document.createElement('a'); link.href = url; link.download = 'acms-exceptions.json'; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (e) { setError(e.message); } finally { setSaving(false); }
  }
  useEffect(() => {
    if (!source?.id || source.record || source.error) return;
    const controller = new AbortController();
    api.exceptions({ source: source.kind, id: source.id, goalId: source.goalId },controller.signal)
      .then(record => { if (!controller.signal.aborted) setSource({ ...source,record }); })
      .catch(e => { if (!controller.signal.aborted) setSource({ ...source,error: e.message }); });
    return () => controller.abort();
  },[source]);
  return <><div className="acms-pagehead"><div><h1>异常与审计</h1><p>按业务查看异常、处理进展和原始验收记录。</p></div>
    <button onClick={download} disabled={saving || !result}>导出筛选记录（JSON）</button></div>
    <section className="acms-panel"><div className="acms-actions">
      <label>项目 <select value={filters.projectId ?? ''} onChange={e => filter('projectId',e.target.value)}><option value="">全部项目</option>
        {result?.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      <label>目标 <select value={filters.goalId ?? ''} onChange={e => filter('goalId',e.target.value)}><option value="">全部目标</option>
        {result?.goals.filter(g => !filters.projectId || g.projectId === filters.projectId).map(g => <option key={g.id} value={g.id}>{g.name}</option>)}</select></label>
      <label>异常类型 <select value={filters.type ?? ''} onChange={e => filter('type',e.target.value)}><option value="">全部类型</option>
        {Object.entries(types).map(([k,v]) => <option key={k} value={k}>{v}</option>)}</select></label>
      <label>处理状态 <select value={filters.state} onChange={e => filter('state',e.target.value)}><option value="open">待处理</option>
        <option value="resolved">已解除</option><option value="all">全部状态</option></select></label>
      <label>变动开始 <input type="datetime-local" value={filters.from ?? ''} onChange={e => filter('from',e.target.value)} /></label>
      <label>变动截止 <input type="datetime-local" value={filters.to ?? ''} onChange={e => filter('to',e.target.value)} /></label></div>
      <div className="acms-actions"><label>持续阻塞阈值（分钟） <input type="number" min="1" max="43200" value={minutes} onChange={e => setMinutes(e.target.value)} /></label>
        <button disabled={!result || saving || Number(minutes) === result.blockedMinutes} onClick={save}>保存阈值</button></div>
    </section>
    {(response?.error || error) && <p role="alert">{response?.error || error} <button onClick={() => setLocalRefresh(n => n + 1)}>重新读取</button></p>}
    {result && <p>{result.total} 项符合筛选条件</p>}
    {result?.rows.map(row => <section className="acms-panel" key={row.id}><div className="acms-sectionhead"><h2>{types[row.kind]} · {row.state === 'open' ? '待处理' : '已解除'}</h2>
      {row.canOpen && <button onClick={() => row.taskId ? select(row.taskId) : navigate('goal',row.goalId)}>{row.taskId ? '打开源任务' : '打开源目标'}</button>}</div>
      <p>{[row.projectName,row.goalTitle,row.taskTitle].filter(Boolean).join(' › ')}</p>
      {row.observed && <p>旧记录按已证实的阻塞时间计算。</p>}
      <ol>{row.history.map((item,i) => <li key={i}><time dateTime={item.at}>{displayTime(item.at)}</time> · {actions[item.action]} · {item.reason} · {actors[item.actor.kind]}
        {item.executorId && <> · 执行者 <code>{item.executorId}</code></>}{item.pullNumber && <> · PR #{item.pullNumber} <code>{item.head}</code></>}
        <div className="acms-actions">{[['attempt',item.attemptId,'对应执行尝试'],['verification',item.verificationId,'对应验收证据'],['integration',item.integrationId,'对应集成记录']]
          .map(([kind,id,label]) => id && row.canOpen && <button key={kind} className="text" onClick={() => setSource({ kind,id,goalId: row.goalId })}>{label}</button>)}
          {item.reviewTaskId && row.canOpen && <button className="text" onClick={() => select(item.reviewTaskId)}>打开当次审查</button>}</div></li>)}</ol>
    </section>)}
    {result && (offset > 0 || offset + 40 < result.total) && <div className="acms-actions"><button disabled={!offset} onClick={() => setOffset(n => Math.max(0,n - 40))}>上一页</button>
      <button disabled={offset + 40 >= result.total} onClick={() => setOffset(n => n + 40)}>下一页</button></div>}
    {source && <div className="acms-drawer-shade"><aside className="acms-drawer" aria-label="异常来源记录"><header><h2>{{ attempt: '执行尝试',verification: '验收证据',integration: '集成记录' }[source.kind]}</h2>
      <button onClick={() => setSource(null)}>关闭来源记录</button></header><code>{source.id}</code>
      {source.error && <p role="alert">{source.error}</p>}{source.record && <><p>记录时间 {displayTime(source.record.startedAt)}</p>
      {source.record.status && <p>状态 {source.record.status}</p>}
      {source.record.executorId && <p>当次执行者 <code>{source.record.executorId}</code></p>}
      {typeof source.record.passed === 'boolean' && <p>验收结果 {source.record.passed ? '通过' : '未通过'}</p>}
      {source.record.summary && <p>{source.record.summary}</p>}{source.record.artifactHash && <p>交付哈希 <code>{source.record.artifactHash}</code></p>}
      {source.record.checks?.map((check,i) => <p key={i}>{check.id} · {check.passed ? '通过' : '未通过'}</p>)}
      {source.record.taskId ? <button onClick={() => { select(source.record.taskId); setSource(null); }}>打开关联任务</button> :
        <button onClick={() => { navigate('goal',source.record.goalId); setSource(null); }}>打开关联目标</button>}</>}</aside></div>}
  </>;
}
