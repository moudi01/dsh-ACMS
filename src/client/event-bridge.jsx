import React, { useEffect, useState } from 'react';
import { api } from './api.js';
import { Field } from './components.jsx';

const categories = { decision: '待决策', delivery: '交付', failure: '失败', cancelled: '取消' };
const statuses = { ready: '等待新事件', sending: '投递中', retry: '等待重试', denied: '权限已失效', disabled: '已停用' };
const emptyRule = { credentialId: '', projectId: '', templateId: '', eventType: '', acceptance: '' };
const emptySub = { credentialId: '', goalId: '', receiverUrl: '', categories: ['decision', 'delivery', 'failure'] };
const options = rows => rows.map(row => <option key={row.id} value={row.id}>{row.name ?? row.title}</option>);

export function EventBridgePanel({ data }) {
  const [state, setState] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [rule, setRule] = useState(emptyRule);
  const [sub, setSub] = useState(emptySub);
  useEffect(() => {
    let live = true;
    api.eventBridge().then(result => { if (live) setState(result); }, e => { if (live) setError(e.message); });
    return () => { live = false; };
  }, []);
  async function save(name, args, onSaved) {
    setBusy(true); setError('');
    try {
      if (name) await api.command(name, args);
      setState(await api.eventBridge());
      onSaved?.();
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  }
  const credentials = (data.agentCredentials ?? []).filter(c => c.status === 'active');
  const ruleCredential = credentials.find(c => c.id === rule.credentialId);
  const subCredential = credentials.find(c => c.id === sub.credentialId);
  const projects = (data.projects ?? []).filter(p => p.status !== 'deleted');
  const goals = (data.goals ?? []).filter(g => g.status !== 'deleted' && subCredential?.scope.projectIds.includes(g.projectId) &&
    (subCredential.scope.allGoals || subCredential.scope.goalIds.includes(g.id) || g.source?.principalId === subCredential.id));
  return <section className="acms-card"><div className="acms-sectionhead"><h2>外部事件</h2>
    <button type="button" disabled={busy} onClick={() => save()}>刷新接入记录</button></div>
    {error && <p role="alert">{error}</p>}
    <div className="acms-overview-grid"><form onSubmit={e => { e.preventDefault(); save('eventRule.save', rule, () => setRule(emptyRule)); }}>
      <h3>入站规则</h3>
      <Field label="事件来源凭据"><select required disabled={!!rule.id} value={rule.credentialId} onChange={e => setRule({ ...rule, credentialId: e.target.value, projectId: '' })}>
        <option value="">选择可按规则提交的凭据</option>{options(credentials.filter(c => c.scope.commands.includes('event.submit')))}</select></Field>
      <Field label="规则项目"><select required disabled={!!rule.id} value={rule.projectId} onChange={e => setRule({ ...rule, projectId: e.target.value })}>
        <option value="">选择授权项目</option>{options(projects.filter(p => ruleCredential?.scope.projectIds.includes(p.id)))}</select></Field>
      <Field label="允许的事件类型"><input disabled={!!rule.id} required maxLength={120} placeholder="ci.build.requested" value={rule.eventType} onChange={e => setRule({ ...rule, eventType: e.target.value })} /></Field>
      <Field label="目标模板"><select required value={rule.templateId} onChange={e => setRule({ ...rule, templateId: e.target.value })}>
        <option value="">选择模板</option>{options(data.templates ?? [])}</select></Field>
      <Field label="固定验收标准"><textarea required maxLength={20000} value={rule.acceptance} onChange={e => setRule({ ...rule, acceptance: e.target.value })} /></Field>
      <button disabled={busy} type="submit">保存入站规则</button>{rule.id && <button type="button" onClick={() => setRule(emptyRule)}>取消编辑规则</button>}
    </form>
    <form onSubmit={e => { e.preventDefault(); save('eventSubscription.save', sub, () => setSub(emptySub)); }}><h3>结果订阅</h3>
      <Field label="订阅读取凭据"><select required disabled={!!sub.id} value={sub.credentialId} onChange={e => setSub({ ...sub, credentialId: e.target.value, goalId: '' })}>
        <option value="">选择可读事件的凭据</option>{options(credentials.filter(c => c.scope.commands.includes('events.read')))}</select></Field>
      <Field label="订阅目标"><select required disabled={!!sub.id} value={sub.goalId} onChange={e => setSub({ ...sub, goalId: e.target.value })}>
        <option value="">选择授权目标</option>{options(goals)}</select></Field>
      <Field label="接收地址"><input disabled={!!sub.id} type="url" required maxLength={2000} value={sub.receiverUrl} onChange={e => setSub({ ...sub, receiverUrl: e.target.value })} /></Field>
      <fieldset><legend>接收状态</legend>{Object.entries(categories).map(([key, label]) => <label key={key}><input type="checkbox" checked={sub.categories.includes(key)}
        onChange={e => setSub({ ...sub, categories: e.target.checked ? [...sub.categories, key] : sub.categories.filter(k => k !== key) })} />{label}</label>)}</fieldset>
      <button type="submit" disabled={busy || !sub.categories.length}>{sub.id ? '保存订阅类别' : '订阅后续事件'}</button>{sub.id && <button type="button" onClick={() => setSub(emptySub)}>取消编辑订阅</button>}
    </form></div>
    {state?.rules.map(r => <article key={r.id}><strong>{r.eventType}</strong> · {projects.find(p => p.id === r.projectId)?.name ?? r.projectId} · {r.templateId} · {r.enabled ? '已启用' : '已停用'}
      <p>规则 ID <code>{r.id}</code></p><button disabled={busy} onClick={() => setRule({ id: r.id, expectedRevision: r.revision, projectId: r.projectId,
        credentialId: r.credentialId, eventType: r.eventType, templateId: r.templateId, acceptance: r.acceptance })}>编辑规则</button><button disabled={busy} onClick={() => save('eventRule.save', { id: r.id, expectedRevision: r.revision, enabled: !r.enabled })}>{r.enabled ? '停用规则' : '启用规则'}</button></article>)}
    {state?.subscriptions.map(s => <article key={s.id}><strong>{data.goals?.find(g => g.id === s.goalId)?.title ?? s.goalId}</strong> · {s.categories.map(c => categories[c]).join('、')}
      <p>{s.receiverUrl} · {statuses[s.delivery?.status] ?? '等待'} {s.delivery?.error} {s.delivery?.eventId}</p>
      {s.delivery?.lastDelivery && <p>最近送达 <code>{s.delivery.lastDelivery.eventId}</code> · {s.delivery.lastDelivery.at}</p>}
      <button disabled={busy} onClick={() => setSub({ id: s.id, expectedRevision: s.revision, credentialId: s.credentialId,
        goalId: s.goalId, categories: s.categories, receiverUrl: s.receiverUrl })}>编辑订阅</button>
      <button disabled={busy} onClick={() => save('eventSubscription.save', { id: s.id, expectedRevision: s.revision, enabled: !s.enabled })}>{s.enabled ? '停用订阅' : '启用订阅'}</button></article>)}
    {!!state?.failures.length && <details><summary>近期入站失败（{state.failures.length}）</summary>
      <ul>{state.failures.map(f => <li key={f.id}>{f.at} · {f.code} · <code>{f.id}</code></li>)}</ul></details>}
  </section>;
}
