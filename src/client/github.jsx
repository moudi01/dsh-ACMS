import React, { useEffect, useState } from 'react';
import { api } from './api.js';
import { Field } from './components.jsx';

function External({ url, children }) {
  return <a href={url} target="_blank" rel="noreferrer">{children}</a>;
}

export function GithubPanel({ project, goal, templates, navigate, open }) {
  const [view, setView] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [label, setLabel] = useState('');
  const [state, setState] = useState('open');
  const [template, setTemplate] = useState('base');
  const [listing, setListing] = useState(null);
  const projectId = project.id, goalId = goal?.id;
  const scope = goalId ? { projectId, goalId } : { projectId };
  useEffect(() => {
    const controller = new AbortController();
    api.githubView(scope, controller.signal).then(value => {
      if (!controller.signal.aborted) setView(value);
    }).catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [projectId, goalId, project.revision, goal?.revision]);
  const binding = view?.binding;
  async function act(action, extra = {}) {
    setBusy(true); setError('');
    try {
      const result = await api.githubAction({ ...scope, bindingId: binding?.id, action, ...extra });
      if (action === 'list') setListing({ ...result, page: extra.page });
      else {
        setListing(null);
        setView(await api.githubView(scope));
        if (action === 'import') navigate('goal', result.goalId);
      }
    } catch (e) {
      setError(e.message);
      try { setView(await api.githubView(scope)); } catch {}
    } finally { setBusy(false); }
  }
  if (!view && !error) return null;
  const pull = view?.pull, selected = goal?.finalComposition;
  const canPublish = binding && selected && (!goal.deliveryApproval || goal.candidateMerge?.status === 'applied');
  return <section aria-label="GitHub 工单与交付"><h3>GitHub 工单与交付</h3>
    {!goal && <>
      <p>项目 ID <code>{projectId}</code></p>
      {!view?.repository && <p>在「公司设置」查看数据位置，在该目录的 <code>github-projects.json</code> 配置本项目的仓库和专用凭据文件后，重新打开项目详情。</p>}
      {view?.repository && !binding && <>
        <p>授权仓库 <b>{view.repository}</b></p>
        <Field label="工单标签"><input value={label} placeholder="留空匹配所有标签" onChange={e => setLabel(e.target.value)} /></Field>
        <Field label="工单状态"><select value={state} onChange={e => setState(e.target.value)}>
          <option value="open">打开</option><option value="closed">关闭</option><option value="all">全部</option></select></Field>
        <Field label="导入目标模板"><select value={template} onChange={e => setTemplate(e.target.value)}>
          {templates.map(t => <option value={t.id} key={t.id}>{t.name}</option>)}</select></Field>
        <button disabled={busy} onClick={() => act('bind', { expectedRevision: project.revision, templateId: template, label, state, repository: view.repository })}>授权并绑定仓库</button>
      </>}
      {binding && <>
        <p>{binding.repository} · {binding.state} · {binding.label || '全部标签'} · 基线 {binding.base}</p>
        <button disabled={busy} onClick={() => act('list', { page: 1 })}>读取匹配工单</button>
        <button onClick={() => act('unbind')}>撤销仓库授权</button>
        {listing && <><ul>{listing.items.map(issue => <li key={issue.issueId}>#{issue.number} {issue.title}{' '}
          {issue.goalId ? <button onClick={() => navigate('goal', issue.goalId)}>打开目标</button> :
            <button disabled={busy} onClick={() => act('import', { issueId: issue.issueId, number: issue.number })}>创建关联目标</button>}</li>)}</ul>
          {!listing.items.length && <p>本页没有匹配的工单。</p>}
          {listing.page > 1 && <button disabled={busy} onClick={() => act('list', { page: listing.page - 1 })}>上一页</button>}
          {listing.next && <button disabled={busy} onClick={() => act('list', { page: listing.next })}>下一页</button>}</>}
      </>}
      {!!view?.links?.length && <details><summary>已关联目标（{view.links.length}）</summary><ul>{view.links.map(link => <li key={link.goalId}>
        <External url={link.url}>工单 #{link.number}</External>{' '}<button onClick={() => navigate('goal', link.goalId)}>{link.goalId}</button></li>)}</ul></details>}
    </>}
    {goal && <>
      <p><External url={goal.source.url}>{goal.source.repository} #{goal.source.number}</External> · 本机目标 <code>{goal.id}</code></p>
      {pull && <><p><External url={pull.url}>PR #{pull.number}</External> · 验收版本 <code>{pull.version}</code></p>
        {pull.status && <><p>{pull.status.state} · CI {pull.status.ci} · 评审 {pull.status.review}</p>
          <p>已核对的 PR 提交 <code>{pull.status.head}</code>{!pull.status.acceptedHead && ' · 已偏离验收提交'}</p>
          <External url={pull.status.checksUrl}>查看该提交的检查与日志</External></>}
        {goal.githubFailure && <><p>检查失败：{goal.githubFailure.failures.join('、') || '请在 GitHub 查看检查详情'}</p>
          <button onClick={() => open('goalEdit', goal)}>调整目标并交由负责人处理</button></>}
      </>}
      {!binding ? <p>原仓库授权已撤销，可在项目详情重新绑定。</p> : <>
        <button disabled={busy} onClick={() => act('refresh')}>同步 PR 和工单状态</button>
        <button disabled={busy || !canPublish} onClick={() => act('publish', { version: selected.version, deliveryHash: selected.deliveryHash })}>从已验收版本发布草稿 PR</button>
        {!canPublish && <p>等待项目检查、模板验收和本目标要求的交付审批。</p>}
        {view?.commentAttempt && <button disabled={busy} onClick={() => act('retry-comment', { commentAttempt: view.commentAttempt })}>已核对原工单，恢复评论写入</button>}
      </>}
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
