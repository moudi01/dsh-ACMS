import React, { useEffect, useRef, useState } from 'react';
import { Field, ActionButton } from './components.jsx';
import { api } from './api.js';
import { capacityBlockReason } from '../core/execution-capacity.js';
const healthLabel = s => ({ available: '检测通过', unavailable: '检测失败' }[s] ?? '未检测');
export function ModelPicker({ form, setForm, data, onCheck }) {
  const catalog = data.runtime.modelCatalog ?? { models: [] }; const [defaults] = useState(catalog.defaultSelection);
  const model = form.model || defaults?.model; const routes = catalog.models.find(m => m.id === model)?.routes ?? [];
  const provider = !form.provider || form.provider === 'auto' ? defaults?.provider : form.provider;
  const selected = routes.find(r => r.provider === provider && (!form.llmProvider || r.llmProvider === form.llmProvider));
  const binding = selected && { model, provider: selected.provider, llmProvider: selected.llmProvider || '', reasoningEffort: form.reasoningEffort || '' };
  const key = JSON.stringify(binding); const current = useRef(key); current.current = key;
  const [result, setResult] = useState(null); const [error, setError] = useState(''); const [checking, setChecking] = useState(false);
  const [environment, setEnvironment] = useState(null); const [reading, setReading] = useState(false);
  const checked = result && result.key === key ? result.value : null;
  const health = checked ?? selected?.health ?? { status: 'untested', reason: '尚未执行实际连通性检测' };
  const reasoning = checked?.reasoning ?? selected?.health?.reasoning ?? selected?.reasoning;
  const reason = checking ? '模型检测正在进行，请稍候' : !selected ? '请选择 DSH 模型或已配对的外部模型。' : health.status === 'unavailable' ? `模型检测失败：${health.reason}。请重新检测或选择其他模型。` : '';
  useEffect(() => { setForm(f => ({ ...f, modelBlockReason: reason })); }, [reason]);
  const bind = (model, route) => { setError(''); setForm(f => ({ ...f, model, provider: route.provider, llmProvider: route.llmProvider || '', reasoningEffort: '', modelBlockReason: '' })); };
  const check = async () => { const submitted = key; onCheck?.(); setChecking(true); setError(''); try { const value = await api.modelCheck(binding); if (current.current === submitted) setResult({ key: submitted, value }); } catch(e) { if (current.current === submitted) setError(e.message); } finally { setChecking(false); } };
  const readEnvironment = async () => {
    const submitted = key; setReading(true); setError('');
    try {
      const value = await api.modelDetails(binding);
      if (current.current === submitted) setEnvironment({ key: submitted, report: value.environment });
    } catch (error) {
      if (current.current === submitted) setError(error.message);
    } finally { setReading(false); }
  };
  const rows = catalog.models.flatMap(m => m.routes.filter((r, i, all) => r.origin === 'external' || all.findIndex(x => x.origin === 'internal' && x.llmProvider === r.llmProvider) === i).map(r => ({ id: m.id, route: r })));
  const active = data.attempts.filter(a => ['preparing', 'running', 'cancelling', 'reconciling'].includes(a.status) || a.cleanupPending).length;
  const capacity = data.runtime.capacity; const used = capacity?.used ?? active; const limit = capacity?.limit ?? data.policy.maxConcurrent;
  const noCheck = checking ? '正在检测，最长等待 45 秒' : !selected ? '请先选择模型' : selected.probeSupported === false ? `此运行环境暂不支持无工具检测：${selected.probeReason}` : data.runtime.activeProbes ? '已有模型检测正在进行' : capacityBlockReason(capacity) || (used >= limit ? `执行资源已满（${used}/${limit}）` : '');
  const sibling = inherits => routes.find(r => r.origin === 'internal' && r.llmProvider === selected?.llmProvider && r.inheritsParentContext === inherits);
  return <section className="acms-model-picker" aria-label="模型配置"><div className="acms-model-list" role="radiogroup" aria-label="模型列表">{rows.map(({ id, route }) => {
    const chosen = model === id && selected && (route.origin === 'external' ? route.provider === selected.provider : route.llmProvider === selected.llmProvider && selected.origin === 'internal');
    return <label className="acms-model-row" data-selected={chosen} key={`${id}:${route.provider}:${route.llmProvider}`}><input type="radio" name="acms-model" aria-label={`${id} · ${route.displayName || route.llmProvider || (route.origin === 'internal' ? 'DSH' : '外部 agent')}`} checked={!!chosen} onChange={() => bind(id, route)} /><span><strong>{id}</strong><small>{route.origin === 'internal' ? 'DSH 内部' : '已配对外部 agent'} · {route.displayName || route.llmProvider}</small></span><em>{healthLabel(route.health?.status)}</em></label>;
  })}</div>{!rows.length && <p className="acms-field-error">DSH 暂无模型列表，请检查 DSH 模型设置或配对外部 agent。</p>}
  {selected ? <div className="acms-selected-model"><h3>{model}</h3><dl className="acms-model-facts"><dt>来源</dt><dd>{selected.origin === 'internal' ? 'DSH 内部模型' : `外部 agent：${selected.displayName}`}</dd><dt>任务上下文</dt><dd>{selected.persistent ? '按任务保留并续接；不同任务与审查相互隔离' : '每次执行创建新上下文；任务记录仍保留'}</dd></dl>
    {selected.origin === 'internal' && <Field label="父代理上下文" hint="继承的是 ACMS 调度父代理，不是当前 DSH 聊天。"><div><label className="acms-checkbox"><input type="checkbox" checked={!!selected.inheritsParentContext} disabled={!sibling(!selected.inheritsParentContext)} onChange={e => bind(model, sibling(e.target.checked))} />继承父代理上下文</label>{!sibling(!selected.inheritsParentContext) && <small>当前 DSH 仅提供这一种上下文方式。</small>}</div></Field>}
    <Field label="思考深度" hint={reasoning?.effective ? reasoning.source : '当前深度未知。点击检测后读取，打开页面不会自动检测。'}>{reasoning?.selectable ? <select value={form.reasoningEffort || ''} onChange={e => setForm(f => ({ ...f, reasoningEffort: e.target.value }))}><option value="">跟随配置（{reasoning.configured ?? reasoning.effective ?? '服务默认'}）</option>{reasoning.efforts.map(e => <option key={e.id} value={e.id}>{e.name} ({e.id})</option>)}</select> : <input readOnly value={form.reasoningEffort || reasoning?.effective || '尚未读取'} />}</Field>
    <div className={`acms-model-health ${health.status}`} role="status"><b>{checking ? '正在检测…' : healthLabel(health.status)}</b><span>{health.reason}</span>{health.checkedAt && <small>{new Date(health.checkedAt).toLocaleString('zh-CN')} · {health.latencyMs} ms</small>}</div></div> : <p className="acms-field-error">{reason}</p>}
  <ActionButton type="button" reason={noCheck} onClick={check}>{checking ? '检测中…' : '检测模型连通性'}</ActionButton><p className="acms-sectionnote">仅点击连通性检测时发送真实简短请求，可能消耗少量额度。检测结果有效期 10 分钟。</p>
  {selected && <><ActionButton type="button" reason={reading ? '正在读取环境' : ''} onClick={readEnvironment}>读取执行环境</ActionButton>
    {environment?.key === key && <EnvironmentFacts report={environment.report} modelHealth={health} />}</>}
  {error && <p className="acms-field-error" role="alert">{error}</p>}</section>;
}

export function ModelPreferencesPanel({ data, refresh }) {
  const saved = data.modelPreferences ?? { order: [], revision: 0 };
  const catalog = data.runtime.modelCatalog ?? { models: [] };
  const [rows, setRows] = useState(() => (saved.order ?? []).map(entry => ({ ...entry })));
  const [pick, setPick] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => { setRows((data.modelPreferences?.order ?? []).map(entry => ({ ...entry }))); }, [data.modelPreferences?.revision]);
  const dirty = JSON.stringify(rows) !== JSON.stringify(saved.order ?? []);
  const options = catalog.models.flatMap(model => model.routes.map(route => ({ key: `${model.id}|${route.provider}|${route.llmProvider ?? ""}`, model: model.id, provider: route.provider, llmProvider: route.llmProvider || "", label: `${model.id} · ${route.displayName || route.llmProvider || route.provider}${route.origin === "external" ? "（外部）" : ""}` })));
  const add = () => { const found = options.find(option => option.key === pick); if (!found) return; if (rows.some(row => row.model === found.model && (row.provider ?? "") === found.provider && (row.llmProvider ?? "") === found.llmProvider && !row.reasoningEffort)) { setMessage("该模型入口已经在偏好列表中"); return; } setRows(list => [...list, { id: `pref_${crypto.randomUUID()}`, model: found.model, provider: found.provider, llmProvider: found.llmProvider, reasoningEffort: null, label: "" }]); setPick(""); setMessage(""); };
  const move = (index, delta) => setRows(list => { const next = list.slice(); const [item] = next.splice(index, 1); next.splice(index + delta, 0, item); return next; });
  const remove = index => setRows(list => list.filter((_, itemIndex) => itemIndex !== index));
  const updateRow = (index, patch) => setRows(list => list.map((item, rowIndex) => rowIndex === index ? { ...item, ...patch } : item));
  const effortsFor = row => {
    const routes = catalog.models.find(item => item.id === row.model)?.routes ?? [];
    const matching = routes.filter(route => (!row.provider || route.provider === row.provider) && (!row.llmProvider || route.llmProvider === row.llmProvider));
    return [...new Set(matching.flatMap(route => [route.reasoning?.effective, ...(route.reasoning?.efforts ?? []).map(effort => effort.id)]).filter(Boolean))];
  };
  const save = async () => { if (busy) return; setBusy(true); setMessage(""); try { await api.command("model.preferences.set", { order: rows.map(({ id, model, provider, llmProvider, reasoningEffort, label }) => ({ id, model, provider: provider || null, llmProvider: llmProvider || null, reasoningEffort: reasoningEffort || null, label: label || null })), expectedRevision: saved.revision ?? 0 }); await refresh(); setMessage("模型偏好已保存"); } catch (error) { setMessage(error.message); } finally { setBusy(false); } };
  const clear = async () => { if (busy) return; setBusy(true); setMessage(""); try { await api.command("model.preferences.clear", { expectedRevision: saved.revision ?? 0 }); setRows([]); await refresh(); setMessage("模型偏好已清除；自动选择回到 DSH 默认与稳定入口顺序"); } catch (error) { setMessage(error.message); } finally { setBusy(false); } };
  return <section className="acms-preferences" aria-label="模型偏好"><header><h2>模型偏好</h2><span>revision {saved.revision ?? 0}</span></header><p className="acms-sectionnote">自动选择时按此顺序优先。没有偏好时使用 DSH 默认与固定入口顺序；显式绑定始终优先，偏好不会扩大授权，也不会把未知能力当作支持。保存和查看不触发模型检测。</p><ol className="acms-preference-list">{rows.map((row, index) => <li key={row.id} data-preference-id={row.id}><span className="acms-pref-rank">{index + 1}</span><div className="acms-pref-model"><strong>{row.model}</strong><small>{row.provider || "任意执行入口"}{row.llmProvider ? ` · ${row.llmProvider}` : ""}</small><select aria-label={`偏好深度 ${index + 1}`} disabled={busy} value={row.reasoningEffort ?? ""} onChange={event => updateRow(index, { reasoningEffort: event.target.value || null })}><option value="">不限深度</option>{row.reasoningEffort && !effortsFor(row).includes(row.reasoningEffort) && <option value={row.reasoningEffort}>{row.reasoningEffort}（目录未声明）</option>}{effortsFor(row).map(effort => <option key={effort} value={effort}>{effort}</option>)}</select></div><input aria-label={`偏好标签 ${index + 1}`} value={row.label ?? ""} maxLength={80} placeholder="标签（可选）" onChange={event => updateRow(index, { label: event.target.value })} /><button type="button" aria-label={`上移 ${index + 1}`} disabled={index === 0 || busy} onClick={() => move(index, -1)}>↑</button><button type="button" aria-label={`下移 ${index + 1}`} disabled={index === rows.length - 1 || busy} onClick={() => move(index, 1)}>↓</button><button type="button" aria-label={`移除 ${index + 1}`} disabled={busy} onClick={() => remove(index)}>×</button></li>)}</ol>{!rows.length && <p className="acms-muted">暂无偏好。自动选择使用 DSH 默认与固定入口顺序。</p>}<div className="acms-actions wrap"><select aria-label="添加模型到偏好" value={pick} onChange={event => setPick(event.target.value)} disabled={busy || !options.length}><option value="">选择模型与执行入口</option>{options.map(option => <option key={option.key} value={option.key}>{option.label}</option>)}</select><ActionButton type="button" reason={busy || !pick ? "请选择模型与执行入口" : ""} onClick={add}>添加</ActionButton><ActionButton className="primary" type="button" reason={busy || !dirty ? "没有待保存的修改" : ""} onClick={save}>{busy ? "正在保存…" : "保存偏好"}</ActionButton><ActionButton type="button" reason={busy || (!rows.length && !(saved.order ?? []).length) ? "当前没有偏好" : ""} onClick={clear}>清除偏好</ActionButton></div>{message && <div className="acms-alert" role="status">{message}</div>}</section>;
}
export function ModelsPage({ data, refresh }) {
  const [form, setForm] = useState(() => data.runtime.modelCatalog?.defaultSelection ?? {});
  const [invite, setInvite] = useState(null); const [candidate, setCandidate] = useState(null); const [busy, setBusy] = useState(false); const [message, setMessage] = useState('');
  const [pairingOpen, setPairingOpen] = useState(false); const dialog = useRef(null); const invitationHeading = useRef(null); const inFlight = useRef(false);
  useEffect(() => { if (pairingOpen) { dialog.current?.showModal(); invitationHeading.current?.focus(); } }, [pairingOpen]);
  const run = async action => { if (inFlight.current) return; inFlight.current = true; setBusy(true); setMessage(''); try { await action(); } catch(e) { setMessage(e.message); } finally { inFlight.current = false; setBusy(false); } };
  useEffect(() => { let cancelled = false; api.pairing({ action: 'pending' }).then(saved => { if (!cancelled && !inFlight.current && saved) setInvite(current => current ?? saved); }).catch(() => {}); return () => { cancelled = true; }; }, []);
  const createInvitation = () => run(async () => { const next = await api.pairing({ action: 'invite' }); setInvite(next); setCandidate(null); });
  const openPairing = () => { setPairingOpen(true); if (!invite) createInvitation(); };
  return <><div className="acms-pagehead"><div><div className="acms-eyebrow">MODELS</div><h1>模型列表</h1><p>内部模型来自 DSH；外部模型通过配对目标 agent 的运行环境添加。</p></div><ActionButton className="primary" reason={busy ? '正在处理，请稍候' : ''} onClick={openPairing}>{invite ? '查看配对邀请' : busy ? '正在生成邀请…' : '＋ 配对外部 agent'}</ActionButton></div>
  {message && !pairingOpen && <div className="acms-alert" role="status">{message}</div>}
  {pairingOpen && <dialog ref={dialog} className="acms-modal wide" aria-labelledby="acms-pairing-title" onClose={() => setPairingOpen(false)} onClick={e => { if (e.target === dialog.current) setPairingOpen(false); }}><header><h2 id="acms-pairing-title" ref={invitationHeading} tabIndex={-1}>配对外部 agent</h2><button type="button" aria-label="关闭配对" onClick={() => setPairingOpen(false)}>×</button></header><div className="acms-form-body acms-pairing">
  {message && <div className="acms-alert" role="status">{message}</div>}
  {invite ? <><ol><li>复制 prompt，粘贴到本机目标 agent，让它准备自动启动入口。</li><li>目标 agent 完成后，读取回执并检查模型、启动文件和参数。</li><li>确认添加后进入模型列表；检测需要另行点击。</li></ol><Field label="配对 prompt"><textarea rows={8} readOnly value={invite.prompt || `已恢复待确认的回执：${invite.responseFile}。点击“读取配对结果”检查配置；如需新提示词，请重新生成邀请。`} /></Field><div className="acms-actions"><ActionButton reason={busy ? '正在处理，请稍候' : !invite.prompt ? '已恢复回执，无需再次复制提示词' : ''} onClick={() => run(async () => { await navigator.clipboard.writeText(invite.prompt); setMessage('已复制配对 prompt'); })}>复制 prompt</ActionButton><ActionButton reason={busy ? '正在处理，请稍候' : ''} onClick={() => run(async () => { setCandidate(null); setCandidate(await api.pairing({ action: 'inspect', id: invite.id })); })}>读取配对结果</ActionButton><ActionButton reason={busy ? '正在处理，请稍候' : ''} onClick={createInvitation}>重新生成邀请</ActionButton></div><p className="acms-sectionnote">邀请有效至 {new Date(invite.expiresAt).toLocaleString('zh-CN')}；关闭窗口会保留本页邀请。配对登记运行入口，不授予公司管理权限。</p>
  {candidate && <div className="acms-pairing-candidate"><h3>核对运行配置</h3><dl className="acms-definition"><dt>模型</dt><dd>{candidate.model}</dd><dt>目标 agent</dt><dd>{candidate.name}</dd><dt>执行文件</dt><dd><code>{candidate.command}</code></dd><dt>固定参数</dt><dd><code>{JSON.stringify(candidate.args)}</code></dd><dt>上下文</dt><dd>{candidate.persistent ? '按任务续接' : '每次新建'}</dd><dt>思考深度</dt><dd>{candidate.reasoningEffort || '未知'}（配置声明，尚未验证）</dd><dt>无工具检测</dt><dd>{candidate.probeSupported === false ? `暂不支持：${candidate.probeReason}` : '待用户手动检测'}</dd></dl><p>登记不会启动模型；分配任务后，ACMS 将启动上述本机程序。</p><ActionButton className="primary" reason={busy ? '正在处理，请稍候' : ''} onClick={() => run(async () => { await api.pairing({ action: 'accept', id: invite.id, fingerprint: candidate.fingerprint }); await refresh(); setForm({ provider: candidate.id, model: candidate.model }); setPairingOpen(false); setInvite(null); setCandidate(null); setMessage('已添加外部模型，尚未进行连通性检测'); })}>确认添加模型</ActionButton></div>}</> : <><p>{busy ? '正在生成配对邀请…' : '配对邀请尚未生成。'}</p><ActionButton reason={busy ? '正在处理，请稍候' : ''} onClick={createInvitation}>重试生成邀请</ActionButton></>}</div></dialog>}
  <section className="acms-panel acms-preferences-panel"><ModelPreferencesPanel data={data} refresh={refresh} /></section>
  <section className="acms-panel"><ModelPicker form={form} setForm={setForm} data={data} onCheck={() => setMessage('')} /></section></>;
}

const states = { available: '已确认', missing: '缺失', denied: '拒绝', unknown: '未知', untested: '未检测', unavailable: '实测失败' };
const duration = ms => ms == null ? '未知' : (ms / 1000).toLocaleString('zh-CN') + ' 秒';

export function EnvironmentFacts({ report, modelHealth }) {
  const runtime = report?.runtime ?? report;
  const limits = runtime?.limits;
  const preparation = report?.host?.preparationFailure;
  const host = [...(report?.host?.directories ?? []), ...(report?.host?.programs ?? []), ...(report?.host?.packages ?? [])];
  return <dl className="acms-definition">
    <dt>执行入口</dt><dd>{states[runtime?.entry] ?? '未知'}</dd>
    <dt>工具挂载</dt><dd>{states[runtime?.mounted] ?? '未知'}{runtime?.tools?.length ? ' · ' + runtime.tools.join('、') : ''}</dd>
    <dt>工具授权</dt><dd>{states[runtime?.authorization] ?? '未知'}</dd>
    <dt>模型实测</dt><dd>{states[modelHealth?.status ?? runtime?.modelVerification?.status] ?? '未知'}</dd>
    {host.map(item => <React.Fragment key={item.subject}><dt>{item.subject}</dt><dd>{states[item.status] ?? '未知'}</dd></React.Fragment>)}
    {preparation && <>
      <dt>依赖准备命令</dt><dd><code>{[preparation.command, ...(preparation.args ?? [])].join(' ')}</code></dd>
      <dt>准备退出状态</dt><dd>{preparation.timedOut ? '已超时' : preparation.code ?? preparation.errorCode}</dd>
      {preparation.log && <><dt>准备日志指纹</dt><dd><code>{preparation.log.hash}</code></dd></>}
    </>}
    {limits && <>
      <dt>公司单次时限</dt><dd>{duration(limits.companyMs)}</dd>
      <dt>runner 总时限</dt><dd>{duration(limits.runnerMs)}{limits.runnerSource === 'declared' ? '（配对声明）' : limits.runnerSource === 'acms' ? '（ACMS 配置）' : ''}</dd>
      <dt>runner 空闲时限</dt><dd>{duration(limits.idleMs)}</dd>
      <dt>runner 清理时限</dt><dd>{duration(limits.runnerCleanupMs)}</dd>
      <dt>ACMS 清理时限</dt><dd>{duration(limits.hostCleanupMs)}{limits.disposeMs !== limits.hostCleanupMs ? '，外层等待 ' + duration(limits.disposeMs) : ''}</dd>
      <dt>{limits.effectiveLimitKnown ? '生效总时限' : '已知总时限上界'}</dt><dd>{duration(limits.effectiveTotalMs)}{limits.runnerMs != null && limits.runnerMs < limits.companyMs ? '（runner 先到期）' : ''}</dd>
      {limits.idleMs != null && <><dt>最早可触发超时</dt><dd>{duration(limits.earliestKnownTimeoutMs)}（空闲时限仅在持续空闲时生效）</dd></>}
    </>}
  </dl>;
}
