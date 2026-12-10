import { OwnerAttachmentList, OwnerAttachmentPicker } from './owner-attachments.jsx';
import React, { useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { initialModelBinding, modelName } from './models.js';
import { Field, ActionButton, DirectoryField, CollapsibleText } from './components.jsx';
import { ModelPicker, ModelsPage, EnvironmentFacts } from './model-picker.jsx';
import { DashboardHierarchy, DashboardMore, ProjectHierarchy, TaskPath, CompletedGoals, useDashboardPage } from './hierarchy.jsx';
import { defaultProjectId, graphSections, graphLayout, hiddenDependencies } from './graph.js';
import { activeViewTasks, compareActivity, completedTasks, isCompleted, isQueuedReview, orderByActivity, taskBoardColumn, verificationsForTask, visibleCounts } from './display.js';
import { goalSummary } from '../core/hierarchy.js';
import { accruesGoalRuntime, canExtendGoalRuntime, goalRuntimeLimit, goalRuntimeSpent, MAX_GOAL_RUNTIME_MS } from '../core/runtime-budget.js';
import { canReconcileTask, goalContractCapacityMessage, goalTaskCount, taskDeletionReason } from '../core/task-actions.js';
import { CAPACITY_LABELS } from '../core/execution-capacity.js';
import { entityDeletionReason, isLiveAttempt } from '../core/entity-actions.js';
import { EntityDrawer, EntityTrash, ChangeHistory, entityLabels, usdFromMicros } from './entities.jsx';
import { CompanyContextLimits, ContextLimit, DispatchContextEvidence, RetentionChoice } from './context-budget.jsx';
import { OwnerReminderSettings } from './owner-reminders.jsx';
import { listenReminderTarget } from './reminder-navigation.js';
import { TaskRouteEvidence, TaskRouteRequirements, fallbackText } from './task-route.jsx';
import { ConversationWindow } from './conversation.jsx';
import { AccessPage } from './access.jsx';
import { ExceptionPage, useExceptionCount } from './exception-page.jsx';
import { ActivityPage } from './activity.jsx';
import { useTaskAttempts } from './task-attempts.js';
import { beginPanelRewind, selectPanelSnapshot } from './panel-snapshot.js';
import { EvidencePager, useCompletedArtifactCounts, useEvidence } from './evidence.jsx';
import { useWorkbenchPage } from './workbench.js';

const LABEL = { ready: '待执行', blocked: '已阻塞', running: '执行中', preparing: '准备中', reviewing: '待审查', integrating: '集成中', succeeded: '已完成', failed: '失败', paused: '已暂停', stopping: '停止中', cancelled: '已取消', archived: '已归档', deferred: '本轮延期', reconciling: '待核对', completed: '执行结束', interrupted: '已中断', available: '可分配', retired: '已释放', planning: '规划中', active: '进行中', proposed: '提案', pending: '待处理', answered: '已回答', deleted: '已删除' };
const ROLE = { manager: '管理', worker: '执行', reviewer: '审查' };
const tabs = [['overview', '公司总览', '◈'], ['exceptions', '异常与审计', '△'], ['activity', '动态日志', '◷'], ['projects', '项目与目标', '▱'], ['tasks', '任务工作台', '▤'], ['agents', '组织管理', '♧'], ['models', '模型列表', '◇'], ['workflows', '目标模板', '⇢'], ['artifacts', '产物与验收', '▧'], ['access', '外部接入', '⇄'], ['settings', '公司设置', '⚙']];
const terminal = ['succeeded', 'cancelled', 'archived', 'deferred'];
const EMPTY_FILTER_OPTIONS = { items: [], next: null };
const openGoal = goal => !['succeeded', 'cancelled', 'archived'].includes(goal.status);
function date(value) { return value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—'; }
function Badge({ status }) { return <span className="acms-badge" data-status={status}><i />{LABEL[status] ?? status}</span>; }
function Empty({ title, children, action }) { return <div className="acms-empty"><span className="acms-empty-mark">◇</span><h3>{title}</h3><p>{children}</p>{action}</div>; }
function Modal({ title, onClose, children, wide, locked }) {
  const ref = useRef(); useEffect(() => { ref.current.showModal(); }, []);
  return <dialog className={`acms-modal ${wide ? 'wide' : ''}`} ref={ref} onCancel={e => { if (locked) e.preventDefault(); }} onClose={onClose} onClick={e => { if (!locked && e.target === ref.current) onClose(); }}><header><h2>{title}</h2><button type="button" className="acms-icon-btn" aria-label="关闭对话框" disabled={locked} onClick={onClose}>×</button></header>{children}</dialog>;
}
function useCompany(view) {
  const [snapshot, setSnapshot] = useState({ data: null, epoch: 0 });
  const [error, setError] = useState(''); const [connected, setConnected] = useState(false); const [updated, setUpdated] = useState(null);
  const applied = useRef(null);
  const sequence = useRef(0);
  const requestedView = useRef({ name: view });
  if (requestedView.current.name !== view) requestedView.current = { name: view };
  const publish = next => {
    applied.current = next;
    setSnapshot({ data: next.state, epoch: next.epoch });
  };
  const refresh = async signal => {
    const request = ++sequence.current;
    const epoch = applied.current?.epoch ?? 0;
    const selection = requestedView.current;
    const result = await api.snapshot(signal, selection.name);
    signal?.throwIfAborted();
    if (selection !== requestedView.current) return applied.current?.state;
    const state = { ...result, presentation: selection.name };
    const chosen = selectPanelSnapshot(applied.current, state, request, epoch);
    if (chosen !== applied.current) {
      publish(chosen);
      setUpdated(new Date());
      setError('');
      setConnected(true);
    }
    return applied.current.state;
  };
  useEffect(() => {
    if (!applied.current?.state || applied.current.state.presentation === view) return;
    const controller = new AbortController();
    refresh(controller.signal).catch(error => {
      if (!controller.signal.aborted) {
        setError(error.message);
        setConnected(false);
      }
    });
    return () => controller.abort();
  }, [view]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const loop = async () => {
      let reconnecting = false;
      while (!signal.aborted) {
        try {
          if (!applied.current?.state) {
            await refresh(signal);
            reconnecting = false;
          }
          const { state, epoch } = applied.current;
          const { latestCursor } = await api.panelWatermark(state.cursor, signal, reconnecting);
          signal.throwIfAborted();
          if (epoch !== applied.current.epoch) continue;
          if (latestCursor < state.cursor) {
            // The event query has already witnessed a rewind. The database can
            // catch up before the following state read returns.
            publish(beginPanelRewind(applied.current, epoch));
            setConnected(false);
            await refresh(signal);
          } else if (reconnecting || latestCursor > applied.current.state.cursor || applied.current.state.presentation !== requestedView.current.name) {
            // Reconnecting also reconciles host-local state such as probes.
            // Only an applied snapshot advances the durable cursor.
            await refresh(signal);
          }
          reconnecting = false;
          setError('');
          setConnected(true);
        } catch (e) {
          if (signal.aborted) break;
          reconnecting = true;
          setError(e.message); setConnected(false);
          await new Promise(resolve => {
            const done = () => {
              clearTimeout(timer);
              signal.removeEventListener('abort', done);
              resolve();
            };
            const timer = setTimeout(done, 3000);
            signal.addEventListener('abort', done, { once: true });
            if (signal.aborted) done();
          });
        }
      }
    };
    void loop();
    return () => controller.abort();
  }, []);
  return { ...snapshot, data: snapshot.data?.presentation === view ? snapshot.data : null, error, connected, updated, refresh };
}
function useRuntimeClock(running) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return Date.now();
}
function usePanelContext(scope, cursor, epoch, enabled, selection, retry) {
  const [result, setResult] = useState(null);
  const key = JSON.stringify([epoch, scope, enabled]);
  const active = useRef(null);
  if (active.current?.key !== key || active.current.selection !== selection) active.current = { key, selection };
  const requestScope = active.current;
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && active.current === requestScope;
    api.panelContext(scope, controller.signal).then(value => {
      if (current()) setResult({ scope: requestScope, data: value });
    }).catch(error => {
      if (current()) setResult({ scope: requestScope, error: error.message, code: error.code });
    });
    return () => controller.abort();
  }, [enabled, requestScope, cursor, retry]);
  return enabled && result?.scope === requestScope ? result : null;
}
export function App() {
  const [tab, setTab] = useState('overview'); const [modal, setModal] = useState(null); const [selection, setSelection] = useState(null);
  const selected = selection?.id;
  const [scope, setScope] = useState({}); const [entityView, setEntityView] = useState(() => {
    const id = new URLSearchParams(window.location.search).get('acmsGoal');
    return /^goal_[a-f0-9-]{36}$/.test(id ?? '') ? { kind: 'goal', id } : null;
  });
  const view = tab === 'overview' || tab === 'tasks' ? 'dashboard' : 'panel';
  const { data, epoch, error, connected, updated, refresh } = useCompany(view);
  const [exceptionSettingsVersion, setExceptionSettingsVersion] = useState(0);
  const exceptionCount = useExceptionCount(data?.cursor, exceptionSettingsVersion + epoch);
  const currentEpoch = useRef(epoch);
  currentEpoch.current = epoch;
  const [conversation, setConversation] = useState(null);
  const needsContext = !!(data?.dashboardView && (selected || entityView || modal || conversation));
  const contextScope = selected ? { taskId: selected } : entityView?.kind === 'goal' ? { goalId: entityView.id } :
    modal?.type === 'goalEdit' ? { goalId: modal.value.id } : {};
  const [contextRetry, setContextRetry] = useState(0);
  const context = usePanelContext(contextScope, data?.cursor, epoch, needsContext, selection, contextRetry);
  const detailData = needsContext ? context?.data : data;
  const chat = (agentId, taskId = null, exact = false) => setConversation({ agentId, taskId: exact ? (taskId ?? null) : (taskId ?? data?.attempts.find(a => a.agentId === agentId && a.status === 'running')?.taskId ?? null) });
  const navigate = (kind, id) => { setModal(null); setSelection(kind === 'task' ? { id } : null); setEntityView(kind === 'task' ? null : { kind, id }); };
  const selectTask = id => navigate('task', id);
  const reminderArrival = useRef(null);
  useEffect(() => listenReminderTarget((target, applied) => {
    reminderArrival.current = { target, applied };
    setTab('overview'); setConversation(null);
    navigate(target.taskId ? 'task' : 'goal', target.taskId ?? target.goalId);
  }), []);
  useEffect(() => {
    const item = reminderArrival.current;
    if (item && tab === 'overview' && (item.target.taskId ? selected === item.target.taskId : entityView?.id === item.target.goalId)) {
      reminderArrival.current = null; item.applied();
    }
  }, [tab, selection, entityView]);
  const [busy, setBusy] = useState(false); const [notice, setNotice] = useState(''); const [actionError, setActionError] = useState('');
  const taskUnavailable = selection && data && (data.dashboardView
    ? context?.code === 'NOT_FOUND' : !data.tasks.some(task => task.id === selected));
  useEffect(() => {
    if (taskUnavailable) setSelection(current => current === selection ? null : current);
  }, [selection, taskUnavailable]);
  const refreshPanel = () => {
    if (context?.error && !taskUnavailable) setContextRetry(retry => retry + 1);
    refresh().catch(error => setActionError(error.message));
  };
  const act = async (name, args, success = '已保存', submissionId) => {
    setBusy(true); setActionError('');
    try {
      const result = await api.command(name, args, submissionId);
      if (name === 'task.delete' && currentEpoch.current === epoch && result?.status === 'deleted' && result.id === selected) {
        setSelection(current => current === selection ? null : current);
      }
      await refresh(); setNotice(result?.collaborationWarning ?? success); return result;
    }
    catch (e) { setActionError(`${e.code ? `${e.code} · ` : ''}${e.message}`); throw e; }
    finally { setBusy(false); }
  };
  const safeAct = (name, args, message) => act(name, args, message).catch(() => {});
  const open = (type, value) => {
    setActionError('');
    const hydrate = !!(data?.dashboardView && value?.id && value.revision === undefined && ['project', 'goalEdit', 'answer'].includes(type));
    setModal({ type, value, epoch, hydrate });
  };
  const close = () => { setModal(null); setActionError(''); };
  const task = selected && detailData?.tasks?.find(t => t.id === selected);
  const entity = entityView && detailData?.[`${entityView.kind}s`]?.find(e => e.id === entityView.id);
  const detailGoalId = entityView?.kind === 'goal' ? entity?.id : null;
  const budgetGoalId = modal?.type === 'goalRuntime' ? modal.value.id : modal?.type === 'answer' && modal.value.kind === 'budget' ? modal.value.goalId : null;
  const budgetGoal = budgetGoalId ? detailData?.goals?.find(goal => goal.id === budgetGoalId) : null;
  const runtimeGoals = [detailGoalId, budgetGoal?.id].filter(Boolean);
  const liveRuntime = runtimeGoals.length > 0 && detailData?.attempts.some(attempt => runtimeGoals.includes(attempt.goalId) && accruesGoalRuntime(attempt));
  const runtimeNow = useRuntimeClock(liveRuntime);
  const active = data?.attempts?.filter(a => ['preparing', 'running', 'cancelling', 'reconciling'].includes(a.status) || a.cleanupPending) ?? [];
  const pending = data?.interactions?.filter(i => i.status === 'pending') ?? [];
  const questions = data?.pendingQuestions ?? pending.length;
  const pendingPlans = (data?.plans ?? []).filter(plan => plan.approvalStatus === 'pending' &&
    data.goals.some(goal => goal.id === plan.goalId && openGoal(goal)) &&
    data.tasks.some(task => task.id === plan.taskId && task.generation === plan.generation && task.blocker?.planId === plan.id));
  const pendingDeliveries = (data?.goals ?? []).filter(goal => {
    const candidate = goal.finalComposition, previous = goal.candidateMerge;
    return !!goal.deliveryApproval && !!candidate && !goal.deliveryApproval.returnedVersions?.includes(candidate.version) &&
      (!previous || previous.selection.deliveryHash !== candidate.deliveryHash || previous.selection.version !== candidate.version || previous.status === 'previewed');
  });
  useEffect(() => {
    if (!modal?.hydrate || !detailData) return;
    const collection = { project: 'projects', goalEdit: 'goals', answer: 'interactions' }[modal.type];
    const value = detailData[collection]?.find(item => item.id === modal.value.id);
    if (value) setModal(current => current === modal ? { ...modal, value, hydrate: false } : current);
    else {
      setActionError('当前记录已不可用，请刷新后重试。');
      setModal(current => current === modal ? null : current);
    }
  }, [modal, detailData]);
  return <div className="acms-app">
    <aside className="acms-nav"><div className="acms-brand"><Logo /><div><b>ACMS</b><span>AGENT COMPANY</span></div><small>01</small></div>
      <div className="acms-nav-label">工作空间</div><nav aria-label="ACMS 主导航">{tabs.map(([key, name, icon]) => <button key={key} data-active={tab === key} onClick={() => { setTab(key); setScope({}); setSelection(null); setEntityView(null); }}><span aria-hidden="true">{icon}</span>{name}{key === 'exceptions' && exceptionCount > 0 && <em>{exceptionCount}</em>}{key === 'overview' && questions > 0 && <em>{questions}</em>}</button>)}</nav>
      <div className="acms-nav-bottom"><span className={`acms-live ${connected ? 'online' : ''}`}><i />{connected ? '已连接 DSH' : '正在连接'}</span><small>本机运行 · 数据由你掌握</small><div className="acms-owner"><span>你</span><div><b>公司所有者</b><small>Owner · 最高权限</small></div></div></div>
    </aside>
    <main className="acms-main"><header className="acms-topbar"><span>工作空间 <b>/</b> {tabs.find(x => x[0] === tab)?.[1] ?? ({ runs: '当前执行', inbox: '待处理事项' })[tab]}</span><div><span className="acms-sync">{updated ? `更新于 ${updated.toLocaleTimeString('zh-CN', { hour12: false })}` : '正在读取公司状态'}</span><button onClick={refreshPanel}>刷新</button></div></header>
      {(error || actionError) && <div className="acms-alert error" role="alert">{actionError || `连接中断，保留上次数据：${error}`}</div>}
      {notice && <div className="acms-toast" role="status">{notice}<button aria-label="关闭提示" onClick={() => setNotice('')}>×</button></div>}
      {!data ? <Empty title="正在连接公司服务">从 DSH 宿主读取任务、组织与运行状态。</Empty> : <div className="acms-content">
        {tab === 'overview' && <>
          <div className="acms-pagehead"><div><div className="acms-eyebrow">COMPANY OVERVIEW</div><h1>让工作持续向前。</h1><p>目标、团队和交付，集中在一个工作空间。</p></div><div className="acms-actions"><ActionButton reason={busy ? '正在保存，请稍候' : ''} onClick={() => safeAct(data.policy.paused ? 'company.resume' : 'company.pause', {}, data.policy.paused ? '已恢复调度；已暂停任务可逐项恢复' : '已请求暂停公司执行')}>{data.policy.paused ? '恢复调度' : '暂停公司'}</ActionButton>{data.runtime.supportsGracefulPause && !data.policy.paused && <ActionButton reason={busy ? '正在保存，请稍候' : ''} onClick={() => safeAct('company.pause', { afterCurrent: true }, '已停止接续新任务；当前执行结束后保持暂停')}>本轮结束后暂停</ActionButton>}<button className="primary" onClick={() => open('goal')}>＋ 新建目标</button></div></div>
          {data.policy.paused && <div className="acms-alert">{data.policy.pauseMode === 'after-current' ? '已停止接续新任务。当前执行可正常完成，之后保持暂停；点击恢复调度后才会继续。' : '公司调度已暂停。任务和上下文已保留，运行中的任务正在停止。'}</div>}
          {!data.runtime.providers.length && <div className="acms-alert">尚未检测到执行器。请在 DSH 安装或启用子智能体 provider；你仍可配置项目、组织与流程。</div>}
          <div className="acms-metrics">{[
            ['进行中的目标', data.activeGoals ?? data.goals.filter(g => goalSummary(g, data.tasks).total > 0 && ['active', 'planning'].includes(g.status)).length, 'AUTHORIZED GOALS', () => { setScope({ activeGoals: true }); setTab('projects'); }],
            ['执行资源', `${data.runtime.capacity?.used ?? active.length} / ${data.runtime.capacity?.limit ?? data.policy.maxConcurrent}`, 'ACTIVE RUNS', () => setTab('runs')],
            ['审查进行中', data.reviewQueue ?? data.tasks.filter(isQueuedReview).length, 'REVIEW QUEUE', () => { setScope({ reviewQueue: true }); setTab('tasks'); }],
            ['需要你处理', questions, 'YOUR INBOX', () => setTab('inbox')],
          ].map(([label, value, hint, go]) => <button key={label} className="acms-metric-link" onClick={go} aria-label={`查看${label}`}><span>{label}</span><strong>{value}</strong><small>{hint} ↗</small></button>)}</div>
          <div className="acms-overview-grid"><section className="acms-panel"><div className="acms-sectionhead"><h2>项目、目标与任务</h2><div className="acms-actions"><button className="text" onClick={() => { setScope({ completed: true }); setTab('projects'); }}>已完成目标 ↗</button><button className="text" onClick={() => setTab('tasks')}>查看全部任务 ↗</button></div></div>
            {data.dashboardView && data.projects.total > 0 ? <DashboardHierarchy key={epoch} data={data} navigate={navigate} select={selectTask} open={open}
              onGoal={(projectId, goalId) => { setScope({ projectId, goalId }); setTab('tasks'); }} /> :
              (data.dashboardView || !data.goals.length) ? <Empty title="从一个明确的目标开始" action={<button className="primary" onClick={() => open('goal')}>创建第一个目标</button>}>目标是要交付的结果，项目是存放文件的目录；任务由负责人自动拆解生成。创建目标时可一起配置项目，无需先创建任务。</Empty> : <ProjectHierarchy data={data} navigate={navigate} select={selectTask} open={open} onGoal={(projectId, goalId) => { setScope({ projectId, goalId }); setTab('tasks'); }} /> }</section>
            {data.dashboardView ? <DashboardPending key={epoch} data={data} open={open} navigate={navigate} /> :
            <section className="acms-panel"><div className="acms-sectionhead"><h2>等待你的决定</h2><span className="acms-count">{pending.length + pendingPlans.length + pendingDeliveries.length}</span></div><p className="acms-sectionnote">这些等待只影响相关任务，其余工作继续。</p>
              {!pending.length && !pendingPlans.length && !pendingDeliveries.length && <Empty title="暂时没有待办决定">智能体会先尝试自行解决可处理的问题。</Empty>}
              {pendingPlans.map(plan => <div className="acms-inbox" key={plan.id}><span className="acms-tag">计划审批</span><h3>{data.goals.find(goal => goal.id === plan.goalId)?.title}</h3><p>{plan.proposalTasks.length} 项任务待批准</p><button onClick={() => navigate('goal', plan.goalId)}>查看计划提案 →</button></div>)}
              {pendingDeliveries.map(goal => <div className="acms-inbox" key={goal.id}><span className="acms-tag">交付审批</span><h3>{goal.title}</h3><p>候选已完成验收</p><button onClick={() => navigate('goal', goal.id)}>查看交付审批 →</button></div>)}
              {pending.map(i => <div className="acms-inbox"  key={i.id}><span className="acms-tag">{i.kind}</span><h3>{data.tasks.find(t => t.id === i.taskId)?.title}</h3><p>{i.question}</p><button onClick={() => open('answer', i)}>查看并回复 →</button></div>)}
            </section>}</div>
          <section className="acms-panel"><div className="acms-sectionhead"><h2>最近的执行</h2><span className="acms-muted">执行结束后会自动进入检查与交付</span></div><RunTable attempts={(data.recent ?? data.attempts.slice(-8)).slice().reverse()} data={data} select={selectTask} navigate={navigate} /></section>
        </>}
        {tab === 'projects' && <ProjectsPage data={data} navigate={navigate} select={selectTask} open={open} scope={scope} act={safeAct} busy={busy} onGoal={(projectId, goalId, options = {}) => { setScope({ projectId, goalId, ...(options.completed ? { completed: true } : {}) }); setTab('tasks'); }} />}
        {tab === 'exceptions' && <ExceptionPage key={epoch} cursor={data.cursor} refresh={exceptionSettingsVersion} changed={() => setExceptionSettingsVersion(n => n + 1)} select={selectTask} navigate={navigate} />}
        {tab === 'activity' && <ActivityPage key={epoch} data={data} select={selectTask} navigate={navigate} updated={updated} open={open} />}
        {tab === 'runs' && <><PageHead title="当前执行" description="占用口径与调度器一致：任务执行、Git 集成、独立对话和模型检测各占一个名额。" /><CapacityPanel capacity={data.runtime.capacity} data={data} select={selectTask} chat={chat} openModels={() => setTab('models')} /><section className="acms-panel"><div className="acms-sectionhead"><h2>任务执行明细</h2><span className="acms-muted">点击任务查看执行详情</span></div><RunTable attempts={active} data={data} select={selectTask} navigate={navigate} /></section></>}
        {tab === 'inbox' && <><PageHead title="待处理事项" description="只处理需要你提供材料或作出决定的分支。" />{!pending.length && <Empty title="暂无待处理事项" />}{pending.map(i => <section className="acms-panel" key={i.id}><button className="text" onClick={() => selectTask(i.taskId)}>{data.tasks.find(t => t.id === i.taskId)?.title}</button><p>{i.question}</p><button onClick={() => open('answer', i)}>查看并回复</button></section>)}</>}
        {tab === 'tasks' && <Tasks key={epoch} navigate={navigate} snapshot={data} epoch={epoch} select={selectTask} create={value => open('task', value)} createGoal={value => open('goal', value)} act={safeAct} busy={busy} open={open} scope={scope} clearScope={next => setScope(next ?? {})} />}
        {tab === 'models' && <ModelsPage data={data} refresh={refresh} />}
        {tab === 'agents' && <><PageHead eyebrow="PEOPLE & CAPABILITIES" title="组织管理" description="选择角色使用的模型，按工作需要设置常驻或临时人员。" action={<button className="primary" onClick={() => open('agent')}>＋ 创建角色</button>} /><div className="acms-agent-grid">{data.agents.map(a => <button key={a.id} className="acms-agent-card" onClick={() => navigate('agent', a.id)}><div className="acms-agent-top"><span className={`acms-avatar ${a.role}`}>{ROLE[a.role]}</span><Badge status={a.status} /></div><h3>{a.name}</h3><p>{a.description || '按任务范围执行工作，并提交可验收的交付物。'}</p><div className="acms-tags"><span>{a.temporary ? '临时人员' : '常驻人员'}</span></div><footer><span>{modelName(a, data.runtime)}</span><span>详情与编辑 ↗</span></footer></button>)}</div></>}
        {tab === 'workflows' && <><PageHead eyebrow="GOAL TEMPLATES" title="目标模板" description="模板描述整个目标如何实现；任务是最小执行粒度，不再有阶段。基础模板为 拆分 → 执行 → 最终审查。" action={<button className="primary" onClick={() => open('workflow')}>＋ 新建模板</button>} /><div className="acms-flow-list">{(data.templates ?? []).map(t => <section key={t.id} className="acms-panel"><div className="acms-sectionhead"><div><h2>{t.name}</h2><span className="acms-muted">版本 {t.version} · {t.finalReview ? '含最终审查' : '不含最终审查'}</span></div><button onClick={() => open('workflow', t)}>编辑并发布新版本</button></div><div className="acms-flow-stages">{(t.phases ?? []).map((p, i) => <React.Fragment key={p.id}>{i > 0 && <span className="acms-flow-arrow">→</span>}<div className={`acms-stage ${p.id === 'execute' ? 'work' : 'review'}`}><small>阶段 {i + 1}</small><h3>{p.name}</h3><span>{p.id === 'plan' ? '负责人拆分' : p.id === 'final-review' ? '目标交付后总体审查' : '执行与交付'}</span></div></React.Fragment>)}</div></section>)}</div></>}
        {tab === 'artifacts' && <EvidencePage key={epoch} data={data} navigate={navigate} open={open} />}
        {tab === 'access' && <AccessPage data={data} refresh={refresh} />}
        {tab === 'settings' && <><PageHead eyebrow="OWNER BOUNDARIES" title="公司设置" description="这些边界由你控制。管理智能体可以在边界内调整执行方式。" /><div className="acms-overview-grid"><OwnerReminderSettings /><section className="acms-panel"><div className="acms-sectionhead"><h2>资源与权限</h2><button onClick={() => open('policy', data.policy)}>编辑边界</button></div><dl className="acms-definition"><dt>最大同时执行</dt><dd>{data.policy.maxConcurrent} 个</dd><dt>协调预留</dt><dd>{data.policy.controlSlots} 个</dd><dt>每个目标任务上限</dt><dd>{data.policy.maxTasksPerGoal} 项</dd><dt>单任务执行尝试</dt><dd>{data.policy.maxAttempts} 次</dd><dt>最大返工</dt><dd>{data.policy.maxReworks} 次</dd><dt>目标时间盒</dt><dd>{data.policy.goalTimeBoxMs ? `${(data.policy.goalTimeBoxMs / 60000).toFixed(1)} 分钟` : '未启用'}</dd><dt>收尾预留</dt><dd>{data.policy.timeBoxReserveMs ? `${(data.policy.timeBoxReserveMs / 60000).toFixed(1)} 分钟` : '未设置'}</dd><dt>单次执行时限</dt><dd>{data.policy.turnTimeoutMs / 60000} 分钟</dd><dt>允许的执行器</dt><dd>{data.policy.allowedProviders.join('、') || '使用已安装执行器'}</dd></dl></section><section className="acms-panel"><div className="acms-sectionhead"><h2>项目与检查</h2><button onClick={() => open('project')}>＋ 添加项目</button></div>{!data.projects.length ? <Empty title="尚未添加项目">指定一个工作目录，并配置验收检查。</Empty> : data.projects.map(p => <button className="acms-project-row" key={p.id} onClick={() => open('project', p)}><b>{p.name}</b><code>{p.repoRoot}</code><span>{p.mode === 'git' ? 'Git 隔离工作副本' : '独立目录副本'} · {p.checks.length} 项检查 · {p.autoMerge ? '默认自动集成' : '保留交付版本'}{p.planApproval && ' · 新目标须批准计划'}{p.deliveryApproval && ' · 新目标须批准交付'}</span></button>)}</section></div><section className="acms-panel"><div className="acms-sectionhead"><h2>运行信息</h2><span>ACMS {data.runtime.version}</span></div><dl className="acms-definition"><dt>数据位置</dt><dd><code>{data.runtime.dataDir}</code></dd><dt>宿主通信</dt><dd>DSH 原生通道 · 无独立管理端口</dd><dt>执行器</dt><dd>{data.runtime.providers.map(p => p.name).join('、') || '未安装'}</dd></dl></section></>}
      </div>}
    </main>
    {needsContext && context?.error && <div className="acms-toast" role="alert">{context.error}
      <button aria-label="关闭详情" onClick={() => { setSelection(null); setEntityView(null); setModal(null); setConversation(null); }}>×</button></div>}
    {task && <TaskDrawer key={`${epoch}:${task.id}`} navigate={navigate} task={task} data={detailData} select={selectTask} close={() => setSelection(null)} act={safeAct} busy={busy} open={open} chat={chat} />}
    {entity && <EntityDrawer kind={entityView.kind} entity={entity} data={detailData} close={() => setEntityView(null)} navigate={navigate} open={open} chat={chat} act={safeAct} busy={busy} runtimeNow={runtimeNow} />}
    {modal && detailData && !modal.hydrate && (modal.type !== 'artifact' || modal.epoch === epoch) && <Editor key={`${modal.type}:${modal.value?.id ?? 'new'}`}
      modal={modal} data={detailData} close={close} act={act} busy={busy} error={actionError} budgetGoal={budgetGoal} runtimeNow={runtimeNow} />}
    {conversation && detailData && <ConversationWindow key={`${conversation.agentId}:${conversation.taskId}`} {...conversation} data={detailData} close={() => setConversation(null)} />}
  </div>;
}
function PageHead({ eyebrow, title, description, action }) { return <div className="acms-pagehead"><div><div className="acms-eyebrow">{eyebrow}</div><h1>{title}</h1><p>{description}</p></div>{action}</div>; }
function DashboardPending({ data, navigate, open }) {
  const page = useDashboardPage('pending', null, data.cursor, data.pending);
  return <section className="acms-panel"><div className="acms-sectionhead"><h2>等待你的决定</h2><span className="acms-count">{page.total}</span></div>
    <p className="acms-sectionnote">这些等待只影响相关任务，其余工作继续。</p>
    {!page.total && <Empty title="暂时没有待办决定">智能体会先尝试自行解决可处理的问题。</Empty>}
    {page.items.map(item => <div className="acms-inbox" key={item.id}>
      <span className="acms-tag">{item.kind === 'plan' ? '计划审批' : item.kind === 'delivery' ? '交付审批' : item.kind === 'github' ? 'GitHub 检查失败' : item.interactionKind}</span>
      <h3>{item.title}</h3>
      {item.kind === 'question' ? <><p>{item.question}</p><button onClick={() => open('answer', { id: item.id })}>查看并回复 →</button></> : <>
        <p>{item.kind === 'plan' ? `${item.count} 项任务待批准` : item.kind === 'github' ? `PR #${item.number} 需要负责人核对` : '候选已完成验收'}</p>
        <button onClick={() => navigate('goal', item.goalId)}>{item.kind === 'plan' ? '查看计划提案 →' : item.kind === 'github' ? '查看失败检查 →' : '查看交付审批 →'}</button>
      </>}
    </div>)}
    <DashboardMore page={page} label="待办" />
  </section>;
}
function EvidencePage({ data, navigate, open }) {
  const [projectId, setProjectId] = useState('');
  const [goalId, setGoalId] = useState('');
  const projects = data.projects;
  const selectedProject = projects.some(project => project.id === projectId) ? projectId : '';
  const goals = data.goals.filter(goal => !selectedProject || goal.projectId === selectedProject);
  const selectedGoal = goals.some(goal => goal.id === goalId) ? goalId : '';
  const scope = selectedGoal ? { goalId: selectedGoal } : selectedProject ? { projectId: selectedProject } : {};
  const scoped = data.evidenceView === 'panel';
  const artifacts = useEvidence('artifacts', scope, data.cursor, scoped);
  const verifications = useEvidence('verifications', scope, data.cursor, scoped);
  const tasksById = new Map(data.tasks.map(task => [task.id, task]));
  const goalsById = new Map(goals.map(goal => [goal.id, goal]));
  const subjectFor = row => {
    const id = row.taskId ?? row.attemptTaskId;
    const task = tasksById.get(id);
    const goal = goalsById.get(id);
    if (task && (!selectedProject || task.projectId === selectedProject) && (!selectedGoal || task.goalId === selectedGoal)) {
      return { kind: 'task', id, title: task.title };
    }
    if (goal && (!selectedGoal || goal.id === selectedGoal)) return { kind: 'goal', id, title: goal.title };
    return null;
  };
  const files = (artifacts?.rows ?? data.artifacts.slice().reverse()).filter(row => subjectFor(row));
  const checks = (verifications?.rows ?? data.verifications.slice(-20).reverse()).filter(row => subjectFor(row) ||
    (!selectedGoal && !selectedProject && !row.taskId && !row.attemptTaskId));
  return <><PageHead eyebrow="DELIVERABLES & EVIDENCE" title="产物与验收" description="每份交付物都关联具体执行和验收证据。" />
    <div className="acms-toolbar">
      <select aria-label="筛选产物项目" value={selectedProject} onChange={event => { setProjectId(event.target.value); setGoalId(''); }}>
        <option value="">全部项目</option>{projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select>
      <select aria-label="筛选产物目标" value={selectedGoal} onChange={event => setGoalId(event.target.value)}>
        <option value="">全部目标</option>{goals.map(goal => <option key={goal.id} value={goal.id}>{goal.title}</option>)}
      </select>
    </div>
    <section className="acms-panel" aria-label="交付产物">
      {!files.length && !artifacts?.loading && !artifacts?.error && <Empty title="交付物将在这里汇集">任务执行后，查看文件、版本指纹及独立审查结果。</Empty>}
      <div className="acms-artifact-list">{files.map(artifact => <button key={artifact.id} onClick={() => open('artifact', artifact)}>
        <span className="acms-file-icon">▧</span><div><b>{artifact.title}</b><small>{subjectFor(artifact)?.title} · {artifact.path}</small></div>
        <span>{(artifact.bytes / 1024).toFixed(1)} KB</span><span>查看 ↗</span>
      </button>)}</div>
      <EvidencePager page={artifacts} label="产物" />
    </section>
    <section className="acms-panel" aria-label="验收记录"><div className="acms-sectionhead"><h2>验收记录</h2></div>
      {!checks.length && !verifications?.loading && !verifications?.error && <p className="acms-sectionnote">当前范围暂无验收记录。</p>}
      {checks.map(verification => {
        const subject = subjectFor(verification);
        const type = verification.kind === 'goal-review' ? '目标审查' : verification.kind === 'review' ? '独立审查' : '产物检查';
        return <div className="acms-verification" key={verification.id}><Badge status={verification.passed ? 'succeeded' : 'failed'} />
          <div>{subject && <button className="text" onClick={() => navigate(subject.kind, subject.id)}>{subject.title}</button>}
            <p>{type === '产物检查' ? `自动检查：${verification.checkCount ?? verification.checks?.length ?? 0} 项` : verification.summary}</p>
          </div><span className="acms-muted">{type}</span>
        </div>;
      })}
      <EvidencePager page={verifications} label="验收记录" />
    </section>
  </>;
}
function RunTable({ attempts, data, select, navigate }) {
  if (!attempts.length) return <p className="acms-sectionnote">还没有执行记录。创建目标后，规划、执行和审查会自动衔接。</p>;
  return <div className="acms-table-scroll"><table><thead><tr><th>任务</th><th>智能体</th><th>状态</th><th>开始时间</th><th>耗时</th></tr></thead><tbody>
    {attempts.map(attempt => {
      const agentName = attempt.agentName ?? data.agents?.find(agent => agent.id === attempt.agentId)?.name ?? '已删除角色';
      return <tr key={attempt.id}><td><button className="text" onClick={() => select(attempt.taskId)}>
        {attempt.taskTitle ?? data.tasks?.find(task => task.id === attempt.taskId)?.title}</button></td>
        <td>{navigate ? <button className="text" onClick={() => navigate('agent', attempt.agentId)}>{agentName}</button> : agentName}</td>
        <td><Badge status={attempt.status} /></td><td>{date(attempt.startedAt)}</td>
        <td>{attempt.elapsedMs ? `${(attempt.elapsedMs / 1000).toFixed(1)} 秒` : '—'}</td></tr>;
    })}
  </tbody></table></div>;
}
function CapacityPanel({ capacity, data, select, chat, openModels }) {
  if (!capacity) return <section className="acms-panel"><div className="acms-sectionhead"><h2>执行容量</h2></div><p className="acms-sectionnote">当前宿主未提供执行容量数据。请刷新页面；若仍为空，说明宿主插件版本过旧，需先完成升级。</p></section>;
  const entries = capacity.entries ?? [];
  const tasks = entries.filter(entry => entry.kind === 'attempt' || entry.kind === 'integration');
  const chats = entries.filter(entry => entry.kind === 'chat');
  const probeCount = capacity.counts?.probe ?? 0;
  const limit = capacity.limit ?? data.policy.maxConcurrent;
  return <section className="acms-panel acms-capacity" aria-label="执行容量">
    <div className="acms-sectionhead"><h2>执行容量</h2><span className="acms-muted">与调度器共用同一占用口径</span></div>
    <div className="acms-capacity-summary">
      <div><span>总占用</span><strong>{capacity.used} / {limit}</strong></div>
      <div><span>空闲名额</span><strong>{capacity.free ?? '—'}</strong></div>
      <div><span>协调预留</span><strong>{capacity.reserve ?? data.policy.controlSlots}</strong><small>普通任务上限 {capacity.ordinaryLimit ?? Math.max(1, limit - data.policy.controlSlots)}</small></div>
    </div>
    <div className="acms-capacity-phases">{Object.entries(CAPACITY_LABELS).map(([key, label]) => <div key={key} data-empty={!(capacity.phases?.[key] > 0)}><span>{label}</span><strong>{capacity.phases?.[key] ?? 0}</strong></div>)}</div>
    <div className="acms-capacity-entries">
      {!entries.length && <p className="acms-sectionnote">当前没有执行占用。</p>}
      {tasks.map(entry => <button key={`${entry.kind}:${entry.id}`} className="acms-capacity-entry" onClick={() => select(entry.taskId)}><span>{entry.kind === 'integration' ? '集成' : '任务'}</span><b>{data.tasks.find(task => task.id === entry.taskId)?.title ?? entry.taskId}</b><em>{CAPACITY_LABELS[entry.phase] ?? entry.phase}</em><small>查看任务 ↗</small></button>)}
      {chats.map((entry, index) => entry.agentId ? <button key={`chat:${entry.messageId ?? entry.conversationId ?? index}`} className="acms-capacity-entry" onClick={() => chat(entry.agentId, entry.taskId ?? null, true)}><span>对话</span><b>{data.agents.find(agent => agent.id === entry.agentId)?.name ?? entry.agentId}</b><em>{CAPACITY_LABELS[entry.phase] ?? entry.phase}</em><small>打开对话 ↗</small></button> : <div key={`chat:${entry.messageId ?? entry.conversationId ?? index}`} className="acms-capacity-entry" data-static="true"><span>对话</span><b>独立对话</b><em>{CAPACITY_LABELS[entry.phase] ?? entry.phase}</em><small>暂无关联入口</small></div>)}
      {Array.from({ length: probeCount }, (_, index) => <button key={`probe:${index}`} className="acms-capacity-entry" onClick={openModels}><span>检测</span><b>模型连通性检测</b><em>模型检测</em><small>打开模型列表 ↗</small></button>)}
    </div>
  </section>;
}
function Tasks({ snapshot, epoch, select, create, createGoal, act, busy, open, scope, navigate, clearScope }) {
  const bounded = snapshot.dashboardView;
  const autoProject = bounded ? snapshot.defaultProjectId : defaultProjectId(snapshot.projects, snapshot.tasks);
  const [mode, setMode] = useState(scope.reviewQueue ? 'board' : 'tree'); const [project, setProject] = useState(() => scope.status || scope.reviewQueue || scope.allProjects ? '' : scope.projectId ?? autoProject); const [goal, setGoal] = useState(scope.goalId ?? '');
  useEffect(() => {
    if (scope.status || scope.reviewQueue || scope.allProjects) { setProject(''); setGoal(''); return; }
    if (scope.projectId !== undefined || scope.goalId !== undefined) { setProject(scope.projectId ?? ''); setGoal(scope.goalId ?? ''); return; }
    setProject(autoProject); setGoal('');
  }, [scope]);
  const [view, setView] = useState(scope.completed ? 'completed' : 'active');
  useEffect(() => { if (scope.completed) setView('completed'); }, [scope]);
  const [search, setSearch] = useState(''); const [showReviews, setShowReviews] = useState(true); const [showTrash, setShowTrash] = useState(false); const [completedStatus, setCompletedStatus] = useState('');
  const page = useWorkbenchPage({
    projectId: project, goalId: goal, search, status: view === 'completed' ? completedStatus : scope.status ?? '',
    completed: view === 'completed' ? '1' : '0', reviewQueue: scope.reviewQueue ? '1' : '0', showReviews: showReviews ? '1' : '0',
  }, snapshot.cursor, bounded && !showTrash);
  const trash = usePanelContext({}, snapshot.cursor, epoch, bounded && showTrash);
  const pageData = bounded ? { ...snapshot, evidenceView: 'panel', tasks: page?.tasks ?? [], projects: page?.projects ?? snapshot.projects.items,
    goals: page?.goals ?? [], agents: page?.agents ?? [], knownTasks: page?.knownTasks ?? [] } : snapshot;
  const data = showTrash && trash?.data ? trash.data : pageData;
  const projectOptions = useDashboardPage('project-options', null, snapshot.cursor, page?.projectOptions ?? snapshot.projects, bounded && !showTrash);
  const goalOptions = useDashboardPage('goal-options', project || null, snapshot.cursor, page?.goalOptions ?? EMPTY_FILTER_OPTIONS, bounded && !showTrash);
  const options = (records, extra) => orderByActivity([...new Map([...records, ...extra].map(item => [item.id, item])).values()]);
  const projectChoices = options(data.projects, bounded && !showTrash ? projectOptions.items : []);
  const goalChoices = options(data.goals, bounded && !showTrash ? goalOptions.items : []).filter(item => !project || item.projectId === project);
  const scoped = data.tasks.filter(t => t.status !== 'deleted' && (!scope.reviewQueue || isQueuedReview(t)) && (!project || t.projectId === project) && (!goal || t.goalId === goal) && (showReviews || t.kind !== 'review') && `${t.title} ${t.description}`.toLowerCase().includes(search.toLowerCase()));
  const counts = bounded ? page?.counts ?? visibleCounts([]) : visibleCounts(scoped);
  const active = bounded ? page?.tasks ?? [] : activeViewTasks(scoped).filter(t => !scope.status || t.status === scope.status).sort(compareActivity);
  const done = bounded ? page?.tasks ?? [] : completedTasks(scoped).filter(t => !completedStatus || t.status === completedStatus);
  const visible = view === 'completed' ? done : active;
  const columns = [['ready', '待执行'], ['running', '执行中'], ['reviewing', '审查与集成'], ['blocked', '阻塞与暂停'], ['succeeded', '已结束']];
  const col = taskBoardColumn;
  const scopedOpenGoals = data.goals.filter(g => openGoal(g) && (!project || g.projectId === project));
  const hasGoals = page?.hasOpenGoals ?? scopedOpenGoals.length > 0;
  const createTaskReason = !hasGoals ? (project ? '当前项目没有进行中的目标；请先新建目标，再创建任务。' : '请先创建一个进行中的目标，任务需要归属于目标。') : '';
  const createTaskGoalId = goal && scopedOpenGoals.some(g => g.id === goal) ? goal : undefined;
  return <><PageHead eyebrow="TASK WORKSPACE" title="任务工作台" description="查看依赖、调整分工，并追踪每一项交付的完整过程。" action={<div className="acms-actions"><button onClick={() => createGoal(project ? { projectId: project } : {})}>＋ 新建目标</button><ActionButton className="primary" reason={createTaskReason} onClick={() => create({ ...(project ? { projectId: project } : {}), ...(createTaskGoalId ? { goalId: createTaskGoalId } : {}) })}>＋ 新建任务</ActionButton></div>} />
    <div className="acms-toolbar">
      <button onClick={() => setShowTrash(!showTrash)}>{showTrash ? '返回任务看板' : `回收站（${data.trash?.length ?? snapshot.trashCount ?? 0}）`}</button>
      <input aria-label="搜索任务" placeholder="搜索任务…" maxLength={300} value={search} onChange={e => setSearch(e.target.value)} />
      <select aria-label="筛选项目" value={project} onChange={e => { setProject(e.target.value); setGoal(''); }}>
        <option value="">全部项目</option>{projectChoices.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      {bounded && !showTrash && <DashboardMore page={projectOptions} label="项目筛选项" />}
      <select aria-label="筛选目标" value={goal} onChange={e => setGoal(e.target.value)}>
        <option value="">全部目标</option>{goalChoices.map(g => <option value={g.id} key={g.id}>{g.title}</option>)}
      </select>
      {bounded && !showTrash && <DashboardMore page={goalOptions} label="目标筛选项" />}
      <label className="acms-checkbox"><input type="checkbox" checked={showReviews} disabled={scope.reviewQueue} onChange={e => setShowReviews(e.target.checked)} />显示审查任务</label>
      <button disabled={scope.reviewQueue} title={scope.reviewQueue ? '清除审查队列筛选后可查看已完成任务' : undefined} aria-pressed={view === 'completed'} onClick={() => setView(view === 'completed' ? 'active' : 'completed')}>
        {view === 'completed' ? `返回进行中（${page?.activeTotal ?? active.length}）` : `已完成（${counts.completed}）`}
      </button>
      {view === 'completed' && <select aria-label="筛选完成状态" value={completedStatus} onChange={e => setCompletedStatus(e.target.value)}>
        <option value="">全部完成状态</option><option value="succeeded">完成</option><option value="archived">归档</option><option value="cancelled">取消</option>
      </select>}
      {view === 'active' && <div className="acms-segment"><button data-active={mode === 'tree'} onClick={() => setMode('tree')}>层级</button>
        <button data-active={mode === 'board'} onClick={() => setMode('board')}>看板</button><button data-active={mode === 'graph'} onClick={() => setMode('graph')}>依赖图</button></div>}
    </div>
    <p className="acms-visible-count" aria-live="polite">当前{scope.reviewQueue ? '审查队列' : view === 'completed' ? '已完成' : '进行中'}视图：可见 {page?.visibleTotal ?? visible.length} / 共 {counts.total} 项{counts.completed ? `（已完成/归档/取消 ${counts.completed} 项）` : ''}{view === 'active' && counts.completed > 0 ? ' · 已完成任务已隐藏，可切换到已完成列表' : ''}</p>
    {scope.reviewQueue && <p className="acms-review-queue-filter">当前筛选：审查进行中（含待执行、准备中、执行中、待审查、集成中、阻塞、暂停、停止中及待核对；不含已结束审查）。<button className="text" onClick={() => { setSearch(''); setShowReviews(true); setShowTrash(false); setView('active'); clearScope({ allProjects: true }); }}>清除审查队列筛选</button></p>}
    {scope.status && view === 'active' && <p>当前仅显示指定状态的任务。<button className="text" onClick={() => clearScope()}>显示全部状态</button></p>}
    {showTrash && bounded && !trash?.data ? <p role={trash?.error ? 'alert' : 'status'}>{trash?.error ?? '正在读取回收站…'}</p> :
      showTrash ? <section className="acms-panel"><EntityTrash data={data} act={act} busy={busy} /><h2>任务回收站</h2><p className="acms-sectionnote">可恢复任务，或彻底删除任务记录。未完成任务恢复后保持暂停。</p>{!data.trash?.length ? <Empty title="回收站为空">已删除任务会出现在这里。</Empty> : data.trash.map(t => <div className="acms-trash-row" key={t.id}><div><h3>{t.title}</h3><small>删除于 {date(t.deletion?.at)}</small></div><ActionButton reason={busy ? '正在保存，请稍候' : !data.projects.some(p => p.id === t.projectId) || !data.goals.some(g => g.id === t.goalId) ? '请先恢复所属项目或目标' : ''} onClick={() => act('task.restore', { id: t.id, expectedRevision: t.revision }, '任务已恢复；未完成任务保持暂停')}>恢复任务</ActionButton><ActionButton className="danger" reason={busy ? '正在保存，请稍候' : t.purgeReason || ''} onClick={() => open('purgeTask', t)}>彻底删除</ActionButton></div>)}</section>
      : page?.loading ? <p role="status">正在读取范围内的任务…</p>
      : page?.error ? <p role="alert">{page.error} <button type="button" onClick={page.retry}>重试读取任务</button></p>
      : view === 'completed' ? <CompletedTaskList key={epoch} tasks={done} data={data} select={select}
        pageCounts={page?.artifactCounts} scope={goal ? { goalId: goal } : project ? { projectId: project } : {}} />
      : scope.reviewQueue && !active.length ? <Empty title="当前范围没有进行中的审查">已结束审查不计入队列；可以调整搜索、项目或目标筛选，或清除审查队列筛选返回任务列表。</Empty>
      : mode === 'tree' ? <ProjectHierarchy navigate={navigate} data={data} tasks={active} select={select} open={open} projectId={project} goalId={goal} />
      : !active.length ? <Empty title="当前范围没有任务">{search ? `没有任务匹配“${search}”，清空搜索或切换筛选后再试。` : project || goal ? '所选项目或目标当前没有任务；可切换筛选、查看已完成列表，或创建目标让负责人自动生成执行计划。' : '创建目标后，负责人会自动生成执行计划。'}</Empty>
      : mode === 'graph' ? <Graph data={data} tasks={active} project={project} goal={goal} select={select} />
      : <div className="acms-board">{columns.map(([key, label]) => <section key={key} className="acms-column"><header><span><i data-status={key} />{label}</span><small>{page?.boardCounts ? page.boardCounts[key] ?? 0 : active.filter(t => col(t.status) === key).length}</small></header>{active.filter(t => col(t.status) === key).map(t => <button className="acms-task-card" key={t.id} onClick={() => select(t.id)}><div className="acms-card-meta"><span>{t.id.slice(-8).toUpperCase()}</span><span>{t.kind === 'plan' ? '规划' : t.kind === 'review' ? '审查' : t.kind === 'repair' ? '修复' : '执行'}</span></div><h3>{t.title}</h3><TaskPath task={t} data={data} /><p className="acms-clamp-2">{t.description}</p><div className="acms-tags">{t.longLived && <span>保留执行人员</span>}{t.dependencies.length > 0 && <span>{t.dependencies.length} 项依赖</span>}</div><footer><span className="acms-person-dot">{data.agents.find(a => a.id === t.agentId)?.name ?? '待分配'}</span><Badge status={t.status} /></footer></button>)}</section>)}</div>}
    {!showTrash && (page?.previous || page?.nextPage) && <div className="acms-actions">
      {page.previous && <button type="button" onClick={page.previous}>上一页任务</button>}
      {page.nextPage && <button type="button" onClick={page.nextPage}>下一页任务</button>}
    </div>}
  </>;
}

function ProjectsPage({ data, navigate, select, open, scope, onGoal, act, busy }) {
  const [view, setView] = useState(scope.completed ? 'completed' : 'active');
  useEffect(() => { if (scope.completed) setView('completed'); }, [scope]);
  const activeGoals = data.goals.filter(goal => !isCompleted(goal) || data.tasks.some(task => task.goalId === goal.id && !isCompleted(task)));
  const doneGoals = orderByActivity(data.goals.filter(isCompleted));
  return <>
    <PageHead eyebrow="PROJECTS & GOALS" title="项目与目标" description="点击名称查看归属、编辑记录与关联任务；已完成目标收进独立列表。" action={<div className="acms-actions"><button onClick={() => open('project')}>＋ 添加项目</button><button onClick={() => open('goal')}>＋ 新建目标</button></div>} />
    <div className="acms-toolbar"><button aria-pressed={view === 'completed'} onClick={() => setView(view === 'completed' ? 'active' : 'completed')}>{view === 'completed' ? `返回进行中（${activeGoals.length}）` : `已完成目标（${doneGoals.length}）`}</button><span className="acms-visible-count">当前{view === 'completed' ? '已完成' : '进行中'}视图：可见 {view === 'completed' ? doneGoals.length : activeGoals.length} / 共 {data.goals.length} 个目标</span></div>
    {view === 'completed' ? <CompletedGoals data={data} navigate={navigate} onGoal={onGoal} /> : <ProjectHierarchy data={data} navigate={navigate} select={select} open={open} onGoal={onGoal} />}
    <EntityTrash data={data} act={act} busy={busy} />
  </>;
}

function CompletedTaskList({ tasks, data, select, pageCounts, scope }) {
  const scoped = data.evidenceView === 'panel';
  const { counts, error, retry } = useCompletedArtifactCounts(scope, data.cursor, scoped && !pageCounts && tasks.length > 0);
  if (!tasks.length) return <Empty title="没有匹配的已完成任务">完成、归档或取消的任务会出现在这里；调整搜索、项目或状态筛选后再试。</Empty>;
  return <section className="acms-panel acms-completed" aria-label="已完成任务"><div className="acms-sectionhead"><h2>已完成任务</h2><span className="acms-count">{tasks.length}</span></div>
  {error && <p role="alert">{error} <button onClick={retry}>重试读取产物数量</button></p>}
  <div className="acms-completed-list">{tasks.map(task => {
    const project = data.projects.find(p => p.id === task.projectId); const goal = data.goals.find(g => g.id === task.goalId);
    const count = pageCounts ? pageCounts[task.id] ?? 0 : scoped ? (counts ? counts[task.id] ?? 0 : null) :
      data.artifacts.filter(a => a.taskId === task.id).length;
    return <div className="acms-completed-row" key={task.id}><div><button className="text" onClick={() => select(task.id)}>{task.title}</button><small>{project?.name ?? '未知项目'} · {goal?.title ?? '未知目标'} · {task.kind === 'review' ? '审查' : task.kind === 'plan' ? '规划' : '任务'}</small></div><Badge status={task.status} /><span className="acms-muted">{count === null ? (error ? '产物数量不可用' : '正在读取产物数量…') : `${count} 份产物`}</span><time className="acms-muted">{date(task.activityAt)}</time><button className="text" onClick={() => select(task.id)}>详情与证据 ↗</button></div>;
  })}</div></section>;
}

const graphOpenSections = new Map();

function Graph({ data, tasks, project, goal, select }) {
  const known = [...(data.knownTasks ?? []), ...data.tasks];
  const model = graphSections({ projects: data.projects, goals: data.goals, tasks, projectId: project, goalId: goal, knownTasks: known });
  if (!model.sections.length) return <Empty title="当前范围没有任务">切换项目或目标，或清空搜索后再查看依赖图。</Empty>;
  const heading = <p className="acms-graph-scope" aria-live="polite">{model.scopeLabel} · {tasks.length} 项任务{model.mode === 'projects' ? ' · 按项目与目标分区，默认收起' : ''}</p>;
  const warning = model.crossScope.length > 0 && <div className="acms-alert" role="alert">检测到 {model.crossScope.length} 条跨分区依赖，未绘制跨区连线：{[...new Set(model.crossScope.map(entry => entry.taskTitle))].join('、')}。这是归属数据异常，请先核对任务归属；图不会自动修正数据。</div>;
  if (model.mode === 'single') { const section = model.sections[0]; return <div className="acms-graph-view">{heading}{warning}<GraphCanvas id={section.key} tasks={section.tasks} known={known} select={select} /></div>; }
  return <div className="acms-graph-view">{heading}{warning}{model.sections.map(section => <GraphSection key={section.key} section={section} known={known} select={select} openByDefault={model.mode !== 'projects'} />)}</div>;
}

function GraphSection({ section, known, select, openByDefault }) {
  const detail = [section.counts.open ? `未完成 ${section.counts.open}` : '', section.counts.reviewing ? `待审查 ${section.counts.reviewing}` : '', section.counts.blocked ? `阻塞 ${section.counts.blocked}` : ''].filter(Boolean).join(' · ');
  return <details className="acms-graph-section" data-scope={section.key} open={graphOpenSections.get(section.key) ?? openByDefault} onToggle={event => {
    if (event.target === event.currentTarget) graphOpenSections.set(section.key, event.currentTarget.open);
  }}>
    <summary onClick={event => { graphOpenSections.set(section.key, !event.currentTarget.parentElement.open); }}>
      <span className="acms-level-tag">{section.kind === 'project' ? '项目' : '目标'}</span><b>{section.title}</b><small>{section.counts.total} 项任务{detail ? ` · ${detail}` : ' · 全部完成'}</small>
    </summary>
    {section.groups ? section.groups.map(group => <div className="acms-graph-goal" key={group.key}><h3>{group.title}<small>{group.counts.total} 项任务</small></h3><GraphCanvas id={group.key} tasks={group.tasks} known={known} select={select} /></div>) : <GraphCanvas id={section.key} tasks={section.tasks} known={known} select={select} />}
  </details>;
}

function GraphCanvas({ id, tasks, known, select }) {
  const layout = graphLayout(tasks);
  const hidden = hiddenDependencies(tasks, known);
  const hiddenByTask = new Map();
  for (const entry of hidden) hiddenByTask.set(entry.taskId, [...(hiddenByTask.get(entry.taskId) ?? []), entry]);
  const arrow = `acms-arrow-${String(id).replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return <div className="acms-graph-canvas">
    <div className="acms-graph-scroll"><div className="acms-graph" style={{ width: layout.width, height: layout.height }}>
      <svg width={layout.width} height={layout.height} aria-hidden="true"><defs><marker id={arrow} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor" /></marker></defs>{tasks.flatMap(task => (task.dependencies ?? []).map(dep => { const a = layout.positions.get(dep), b = layout.positions.get(task.id); return a && b && <path key={`${dep}-${task.id}`} d={`M ${a.x + 240} ${a.y + 44} C ${a.x + 275} ${a.y + 44},${b.x - 30} ${b.y + 44},${b.x} ${b.y + 44}`} fill="none" stroke="currentColor" strokeWidth="1.5" markerEnd={`url(#${arrow})`} />; }))}</svg>
      {tasks.map(task => { const position = layout.positions.get(task.id); const missing = hiddenByTask.get(task.id); return <button key={task.id} className="acms-graph-node" style={{ left: position.x, top: position.y }} onClick={() => select(task.id)} title={missing ? `前置任务未在当前视图：${missing.map(entry => entry.dependencyTitle ?? entry.dependencyId).join('、')}` : undefined}><Badge status={task.status} /><b>{task.title}</b>{missing && <small className="acms-graph-depnote">前置未显示 {missing.length} 项</small>}</button>; })}
    </div></div>
    {hidden.length > 0 && <details className="acms-graph-hidden"><summary>{hidden.length} 项前置任务未在此处显示（不是无依赖）</summary><ul>{hidden.map(entry => <li key={`${entry.taskId}-${entry.dependencyId}`}><button type="button" className="text" onClick={() => select(entry.dependencyId)}>{entry.dependencyTitle ?? `前置 ${entry.dependencyId}`}（{entry.taskTitle} 的前置）</button>{entry.dependencyStatus && <Badge status={entry.dependencyStatus} />}</li>)}</ul><p className="acms-sectionnote">这些前置任务被当前筛选隐藏或不在所选范围内；依赖数据未被修改，切回相应范围即可看到连线。</p></details>}
  </div>;
}
function TextIntegrityNotices({ artifacts }) {
  const labels = { TEXT_QUESTION_MARK_LOSS: '正文多处密集问号，可能发生字符替换', TEXT_REPLACEMENT_CHARACTERS: '正文包含多处 Unicode 替换字符',
    TEXT_INVALID_UTF8: '文件不能按 UTF-8 严格解码', TEXT_ENCODING_NOT_UTF8: '文件使用 UTF-16 标记，需核对交接编码约定' };
  const reports = artifacts.flatMap(artifact => [
    ...(artifact.textIntegrity ? [{ path: artifact.path, ...artifact.textIntegrity }] : []),
    ...(artifact.archiveVerification?.textDiagnostics?.warnings ?? []).map(report => ({ ...report, path: `${artifact.path} → ${report.path}` })),
    ...(artifact.archiveVerification?.textDiagnostics?.skipped ? [{ path: artifact.path, status: 'not-inspected', skipped: artifact.archiveVerification.textDiagnostics.skipped }] : []),
    ...(artifact.archiveVerification?.textDiagnostics?.warningsOmitted ? [{ path: artifact.path, status: 'limited', omitted: artifact.archiveVerification.textDiagnostics.warningsOmitted }] : []),
  ]).filter(report => report.status !== 'no-warning');
  if (!reports.length) return null;
  return <details className="acms-alert"><summary>文本可读性提示（{reports.length}）</summary>
    <p>这是内容异常提示，不是执行环境故障或审查结论。请与原始材料核对；哈希一致不能证明文字可读。</p>
    {reports.map((report, index) => <div key={index}><strong>{report.path}</strong>
      {report.status === 'not-inspected' ? <p>超出文本检查范围，尚未检查{report.skipped ? ` ${report.skipped} 个文件` : ''}。</p> : report.status === 'limited' ? <p>另有 {report.omitted} 个文件的提示未展开，请核对原包。</p> : report.warnings.map(warning => <p key={warning.code}>
        {labels[warning.code] ?? warning.code}{warning.lines?.length ? `（行 ${warning.lines.join('、')}）` : ''}</p>)}
      {report.sha256 && <small>文件字节 SHA-256：<code>{report.sha256}</code></small>}
    </div>)}
  </details>;
}

function ArchiveChecks({ checks }) {
  const archives = (checks ?? []).filter(check => check.kind === 'delivery-archive');
  if (!archives.length) return null;
  return <details><summary>交付归档校验</summary>{archives.map(check => <div key={check.artifactId}>
    <p>{check.id} · {check.passed ? '文件与清单一致' : '校验失败'}</p>
    <dl className="acms-definition"><dt>归档 SHA-256</dt><dd><code>{check.archiveSha256 ?? '未验证'}</code></dd>
      <dt>清单 SHA-256</dt><dd><code>{check.manifestSha256 ?? '未验证'}</code></dd></dl>
    {(check.errors ?? []).map((error, index) => <div key={index}>
      <p>{error.path ?? '归档结构'} · {error.code}</p>
      {error.expectedSha256 && <p>预期摘要：<code>{error.expectedSha256}</code><br />实际摘要：<code>{error.actualSha256 ?? '文件缺失'}</code></p>}
      {error.expectedBytes !== undefined && <p>预期 {error.expectedBytes} 字节 · 实际 {error.actualBytes} 字节</p>}
    </div>)}
  </div>)}</details>;
}

const costRouteReasons = {
  'binding-or-preference': '遵循显式绑定或已命中的用户偏好',
  'protected-task': '沿用任务要求和执行方式',
  'unknown-depth': '默认深度未知，沿用原路线',
  'retry-route': '续用同一任务已选路线',
  'retry-default': '重试依照当前正常选路',
  'retry-route-unavailable': '前一次路线当前无法续用，按原规则选路',
  'unpriced-default': '默认路线缺少可比较组或可用性证据',
  'unknown-rates': '同组有未知费率，沿用原路线',
  'no-comparable-peer': '当前没有同组可比较路线',
  'lower-listed-rates': '两项配置费率均未增加，至少一项更低',
  'default-listed-rates': '原路线的两项配置费率已不高于同组',
  'incomparable-rates': '输入和输出费率存在取舍，沿用原路线',
};
const costSourceStates = { missing: '本机费率未配置', invalid: '本机费率文件无法核验', 'too-large': '本机费率文件超出大小限制', expired: '本机费率已过期' };
const costRatePair = rate => `未缓存输入 ${usdFromMicros(rate.uncachedInputMicros)} · 输出 ${usdFromMicros(rate.outputMicros)} / 百万 token`;
function taskRouteBasis(selection) {
  if (selection.binding?.mode === 'explicit') return '显式绑定';
  if (selection.binding?.mode === 'preference') return '用户偏好第 ' + ((selection.preferenceIndex ?? 0) + 1) + ' 项';
  if (selection.costComparison?.reason === 'lower-listed-rates') return '同组配置费率';
  if (selection.costComparison?.reason === 'retry-route') return '沿用同任务路线';
  return '稳定默认顺序';
}
function TaskRouteCostFacts({ comparison }) {
  return <>
    {comparison.authorization === 'goal-cost-budget' && <><dt>费率比较授权</dt><dd>所有者为本目标启用</dd></>}
    <dt>费率比较</dt><dd>{costRouteReasons[comparison.reason] ?? costSourceStates[comparison.sourceState] ?? '未知'}</dd>
    {comparison.baseline && <><dt>原默认路线</dt><dd>{comparison.baseline.model} · {comparison.baseline.reasoningEffort}</dd></>}
    {comparison.rates && <>
      <dt>原路线费率</dt><dd>{costRatePair(comparison.baseline.rates)}</dd>
      <dt>所选路线费率</dt><dd>{costRatePair(comparison.rates)}</dd>
    </>}
    {comparison.source && <><dt>本机费率来源</dt><dd>{comparison.source}</dd></>}
  </>;
}

function TaskDrawer({ task, data, close, act, busy, open, select, navigate, chat }) {
  const [reviewCostDelivery, setReviewCostDelivery] = useState(null);
  const goal = data.goals.find(g => g.id === task.goalId);
  const goalHold = goal?.status === 'cancelled' ? '所属目标已取消。' : goal?.executionControl ? '请先恢复所属目标。' : '';
  const approvalPlanner = goal?.planApproval?.taskId === task.id;
  const planHold = (task.blocker?.kind === 'plan-approval' && task.status !== 'paused') ||
    (goal?.planApproval && !goal.planApproval.approvedPlanId && ['work', 'repair'].includes(task.kind));
  const history = useTaskAttempts(task, data);
  const panelAttempts = data.attempts.filter(a => a.taskId === task.id).reverse();
  const attempts = history?.attempts ?? panelAttempts;
  const interactions = data.interactions.filter(i => i.taskId === task.id && i.status === 'pending');
  const awaitingRecovery = canReconcileTask(task, panelAttempts);
  const recoveryAttempt = history?.activeAttempts.find(isLiveAttempt) ?? attempts.find(isLiveAttempt) ??
    panelAttempts.find(isLiveAttempt) ?? attempts[0];
  const scope = { taskId: task.id };
  const scoped = data.evidenceView === 'panel';
  const artifactPage = useEvidence('artifacts', scope, data.cursor, scoped);
  const verificationPage = useEvidence('verifications', scope, data.cursor, scoped);
  const artifacts = artifactPage?.rows ?? data.artifacts.filter(a => a.taskId === task.id);
  const verifications = verificationPage ? verificationPage.rows.filter(row => (!row.taskId ||
    data.tasks.some(item => item.id === row.taskId) || data.goals.some(item => item.id === row.taskId)) &&
    (!row.goalId || data.goals.some(item => item.id === row.goalId))) :
    (history?.verifications ?? verificationsForTask(task, attempts, data.verifications)).slice(-6).reverse();
  const childTasks = data.tasks.filter(t => t.parentId === task.id);
  const reviewTasks = data.tasks.filter(t => t.kind === 'review' && t.reviewOf === task.id).sort((a, b) => String(b.updatedAt ?? b.createdAt).localeCompare(String(a.updatedAt ?? a.createdAt)));
  const latestReview = task.reviewSummary;
  const canChooseReviewRates = !latestReview || latestReview.status === 'failed' || terminal.includes(latestReview.status);
  const reviewDisabledReason = busy ? '正在保存，请稍候' : goalHold;
  const reviewDelivery = { artifactHash: task.artifactHash ?? null, generation: task.deliveryGeneration ?? 1, contractVersion: task.goalContractVersion ?? 1 };
  const reviewDeliveryKey = JSON.stringify(reviewDelivery);
  const reviewCostRouting = reviewCostDelivery === reviewDeliveryKey;
  const requestReview = async () => {
    const costChoice = canChooseReviewRates && reviewCostRouting ? { costRouting: true, expectedDelivery: reviewDelivery } : {};
    const review = await act('review.request', { id: task.id, ...costChoice }, '已发起审查');
    if (review) setReviewCostDelivery(null);
  };
  const childButton = t => <button className="text" key={t.id} onClick={() => select(t.id)}>{t.title}</button>;
  return <div className="acms-drawer-shade" onClick={e => { if (e.target === e.currentTarget) close(); }}><aside className="acms-drawer" aria-label="任务详情"><header><span className="acms-small-id">{task.id.slice(-8).toUpperCase()}</span><button className="acms-icon-btn" onClick={close} aria-label="关闭任务详情">×</button></header><Badge status={task.status} /><h2>{task.title}</h2><TaskPath task={task} data={data} select={select} navigate={navigate} /><button className="text" onClick={() => navigate('agent', task.agentId)}>负责人：{data.agents.find(a => a.id === task.agentId)?.name ?? '已删除角色'}</button><CollapsibleText text={task.description} lines={3} label="说明" /><p className="acms-sectionnote">目标合同 v{task.goalContractVersion ?? 1}{task.kind === 'review' && task.reviewedContractVersion && <> · 被审合同 v{task.reviewedContractVersion}</>}{data.goals.find(g => g.id === task.goalId)?.supersededTaskIds?.includes(task.id) && <> · 此交付已安排替代工作</>}</p><section><h3>下级任务（{childTasks.length}）</h3>{!childTasks.length ? <p className="acms-muted">暂无下级任务。</p> : <>{childTasks.slice(0, 8).map(childButton)}{childTasks.length > 8 && <details><summary>显示其余 {childTasks.length - 8} 项</summary>{childTasks.slice(8).map(childButton)}</details>}</>}{task.kind !== 'review' && !goalHold && goal && openGoal(goal) && <button onClick={() => open('task', { goalId: task.goalId, projectId: task.projectId, parentId: task.id })}>＋ 创建子任务</button>}</section>
    <section className="acms-review-state"><h3>审查记录（{reviewTasks.length}）</h3>{!reviewTasks.length ? <p className="acms-muted">尚未添加审查。</p> : <>{!latestReview && <p className="acms-sectionnote">当前交付尚无审查；以下为历史审查。</p>}{latestReview && <p><span className="acms-tag">{LABEL[latestReview.status] ?? latestReview.status}</span>{latestReview.status === 'succeeded' ? (latestReview.passed ? ' 已通过' : ' 未通过（失败证据已保留）') : ''}</p>}{latestReview?.status === 'cancelled' && <p className="acms-sectionnote">审查已取消：{latestReview.cancelReason || '未填写原因'}（{latestReview.cancelledBy === 'owner' ? '所有者' : latestReview.cancelledBy ?? '未知'}，{latestReview.cancelledAt ? new Date(latestReview.cancelledAt).toLocaleString('zh-CN', { hour12: false }) : '时间未知'}）。已交付成果保持不变，可基于当前版本重新发起。</p>}{reviewTasks.slice(0, 5).map(review => <button className="acms-entity-link" key={review.id} onClick={() => select(review.id)}>{review.title} · {LABEL[review.status] ?? review.status} →</button>)}</>}
      {task.status === 'succeeded' && task.kind !== 'review' && <>
        {canChooseReviewRates && <label className="acms-checkbox"><input type="checkbox" checked={reviewCostRouting} disabled={!!reviewDisabledReason} onChange={event => setReviewCostDelivery(event.target.checked ? reviewDeliveryKey : null)} />允许这次低风险审查比较等价模型费率</label>}
        <ActionButton reason={reviewDisabledReason} onClick={requestReview}>{latestReview?.status === 'cancelled' || latestReview?.status === 'failed' ? '重新发起审查' : '添加审查'}</ActionButton>
      </>}
    </section><div className="acms-actions wrap">
    {task.agentId && <button onClick={() => chat(task.agentId, task.id)}>与负责人对话</button>}
    {!terminal.includes(task.status) && !['paused', 'stopping'].includes(task.status) && <ActionButton reason={busy ? '正在保存，请稍候' : ''} onClick={() => act('task.pause', { id: task.id })}>暂停</ActionButton>}
    {planHold && <button className="text" onClick={() => navigate('goal', task.goalId)}>查看所属目标的计划审批 →</button>}
    {['paused', 'blocked'].includes(task.status) && <ActionButton reason={busy ? '正在保存，请稍候' : goalHold || (planHold ? '请在目标详情处理计划审批。' : interactions.length ? '请先回复下方待处理的问题，再继续执行。' : '')} onClick={() => act('task.resume', { id: task.id })}>继续执行</ActionButton>}
    {task.status === 'failed' && <ActionButton reason={busy ? '正在保存，请稍候' : goalHold || (planHold ? '请在目标详情处理计划审批。' : '')} onClick={() => act('task.retry', { id: task.id })}>重新尝试</ActionButton>}
    {awaitingRecovery && <button disabled={busy || task.recoveryRequested} onClick={() => act('task.reconcile', { id: task.id }, '已请求重新读取执行回执')}>重新读取回执</button>}
    {task.kind !== 'review' && task.status !== 'deferred' && <ActionButton reason={approvalPlanner && (goal.planApproval.approvedPlanId || task.blocker?.kind === 'plan-approval') ? '请在目标详情查看计划审批。' : ['integrating', 'reconciling', 'stopping'].includes(task.status) ? '请等待集成、停止或执行核对完成后再编辑。' : ''} onClick={() => open('taskEdit', task)}>编辑任务</ActionButton>}
    {!terminal.includes(task.status) && <ActionButton className="danger" reason={busy ? '正在保存，请稍候' : approvalPlanner ? '可暂停规划，或在目标详情取消整个目标。' : ''} onClick={() => act('task.cancel', { id: task.id }, '已请求取消任务')}>取消任务</ActionButton>}
    <ActionButton className="danger" reason={busy ? '正在保存，请稍候' : taskDeletionReason(task, data.tasks, data.attempts)} onClick={() => open('deleteTask', task)}>删除任务</ActionButton></div>{!!task.ownerAttachments?.length && <section><h3>已提交的回复附件</h3><OwnerAttachmentList files={task.ownerAttachments} /></section>}<section><h3>验收标准</h3><CollapsibleText text={task.acceptance} lines={3} label="验收标准" /></section><section><h3>依赖关系</h3>{task.dependencies.length ? task.dependencies.map(id => <div className="acms-dep" key={id}><Badge status={data.tasks.find(t => t.id === id)?.status} /><button className="text" onClick={() => select(id)}>{data.tasks.find(t => t.id === id)?.title}</button></div>) : <p className="acms-muted">无前置依赖</p>}{['ready', 'blocked', 'paused'].includes(task.status) && <button onClick={() => open('dependencies', task)}>调整依赖</button>}</section>
    <section className="acms-evidence">
      <TextIntegrityNotices artifacts={artifacts} />
      <h3>产物与验收{!scoped ? `（${artifacts.length}）` : artifactPage.total !== null ? `（${artifactPage.total}）` : ''}</h3>
      {!artifacts.length && !verifications.length && !artifactPage?.loading && !verificationPage?.loading &&
        !artifactPage?.error && !verificationPage?.error && !(!scoped && history?.loading) &&
        <p className="acms-muted">{!scoped && history?.error ? '可在执行记录中重试读取验收记录。' : '尚无产物或验收记录。'}</p>}
      {artifacts.map(artifact => <button className="acms-entity-link" key={artifact.id} onClick={() => open('artifact', artifact)}>{artifact.title} · {artifact.path} ↗</button>)}
      <EvidencePager page={artifactPage} label="产物" />
      {verifications.map(verification => <TaskVerification key={verification.id} verification={verification} />)}
      <EvidencePager page={verificationPage} label="验收记录" />
    </section>
    {task.integration?.delivery && <section aria-label="Git 交付版本"><h3>Git 交付版本</h3><dl className="acms-definition">
      <dt>交付提交</dt><dd><code>{task.integration.delivery.commit}</code></dd>
      <dt>基准提交</dt><dd><code>{task.integration.delivery.baseCommit}</code></dd>
      <dt>本机交付包</dt><dd><code>{task.integration.delivery.path}</code></dd>
      <dt>包 SHA-256</dt><dd><code>{task.integration.delivery.sha256}</code></dd>
    </dl></section>}
    {task.feedback && <section><h3>最近反馈</h3><p className="acms-preserve">{task.feedback}</p></section>}
    {goalHold && <p className="acms-sectionnote">{goalHold}</p>}
    {attempts.some(attempt => attempt.resultDeferred) && <p className="acms-sectionnote">已有执行结果等待入库，恢复后将沿用该结果。</p>}
    {task.environmentBlock && <section className="acms-alert"><h3>等待执行环境恢复</h3>
      <ul>{task.environmentBlock.failures.map(failure => <li key={failure.fingerprint}>
        <strong>{failure.reason}</strong><p>{failure.recovery}</p><small>错误指纹 <code>{failure.fingerprint.slice(0, 12)}</code></small>
      </li>)}</ul>
      {task.environmentBlock.handoffId && <button className="text" onClick={() => select(task.environmentBlock.handoffId)}>查看负责人待办</button>}
      <details><summary>环境版本 {task.environmentBlock.report.version.slice(0, 12)}</summary><EnvironmentFacts report={task.environmentBlock.report} /></details>
      <a href={'/api/acms/environment?id=' + encodeURIComponent(task.id)} download="acms-environment.json">导出环境诊断</a>
    </section>}
    {task.blocker?.kind === 'environment-handoff' && <section className="acms-alert"><h3>执行环境待办</h3>
      <p>{task.blocker.reason}</p><p>可直接处理缺项。需要负责人执行协调时，可手动继续此待办。</p>
    </section>}
    {!task.environmentBlock && attempts[0]?.environment && <details><summary>最近执行环境</summary><EnvironmentFacts report={attempts[0].environment} /></details>}
    {awaitingRecovery && <section className="acms-alert"><h3>执行待核对</h3><p className="acms-preserve">{recoveryAttempt?.recovery?.reason || recoveryAttempt?.cleanupError || '尚无可靠结束回执，资源占位继续保留。'}</p>{task.stopRequested && <p>已请求{task.stopRequested === 'paused' ? '暂停' : '取消'}，确认执行停止且进程树清理后生效。</p>}<p>可重新读取回执，或检查该执行的日志和工作副本。只有身份匹配且已确认进程树清理的回执才能恢复结果或落实停止请求；没有停止请求且确认无完整结果时才允许重试。状态未知时不会重新调用模型。</p></section>}
    {attempts[0]?.progress && <section><h3>最近执行进度</h3><p className="acms-preserve">{attempts[0].progress.lastSnippet?.slice(-4000) || attempts[0].progress.reason || '正在工作…'}</p><small>{attempts[0].progress.toolCalls ?? 0} 次工具调用 · {date(attempts[0].progress.updatedAt)}</small></section>}
    {interactions.map(i => <section className="acms-alert" key={i.id}><h3>需要补充信息</h3><p>{i.reason}</p><p>{i.question}</p><button onClick={() => open('answer', i)}>回复并继续</button></section>)}
    <section><h3>执行记录</h3>{!attempts.length && !history?.loading && !history?.error && <p className="acms-muted">尚未开始执行。</p>}{attempts.map(a => <details className="acms-run" key={a.id}><summary><Badge status={a.status} /><span>{date(a.startedAt)}</span></summary><p className="acms-preserve">{a.summary || '执行进行中'}</p><dl className="acms-definition"><TaskRouteEvidence attempt={a} /><DispatchContextEvidence attempt={a} />{!!a.ownerAttachments?.length && <><dt>本次派发的所有者附件</dt><dd><OwnerAttachmentList files={a.ownerAttachments} /></dd></>}{a.selection && <><dt>选择依据</dt><dd>{taskRouteBasis(a.selection)}</dd>{a.selection.fallbacks?.length ? <><dt>回退说明</dt><dd>{(a.selection.fallbacks ?? []).slice(0, 3).map(fallbackText).join("；")}{(a.selection.fallbacks ?? []).length > 3 ? " 等" : ""}</dd></> : null}{a.selection.costComparison && <><TaskRouteCostFacts comparison={a.selection.costComparison} />{a.preflightOnly && <><dt>执行状态</dt><dd>此轮在实际启动前结束</dd></>}</>}{a.selection.blocked ? <><dt>候选阻塞</dt><dd>{a.selection.blocked.message || a.selection.blocked.code}</dd></> : null}</>}<dt>上下文</dt><dd><code>{a.contextKey}</code></dd><dt>工作副本</dt><dd><code>{a.workspace?.path}</code></dd></dl></details>)}{history?.loading && <p role="status" className="acms-muted">正在读取执行记录…</p>}{history?.error && <p role="alert">{history.error}</p>}{history && !history.loading && (history.nextBefore !== null || history.error) && <button onClick={history.load}>{history.error ? '重试读取执行记录' : '加载更早的执行记录'}</button>}</section><ChangeHistory kind="task" id={task.id} data={data} /><section><h3>目标模板</h3><p>{(data.goals.find(g => g.id === task.goalId)?.templateSnapshot?.name) ?? (data.templates ?? []).find(t => t.id === (data.goals.find(g => g.id === task.goalId)?.templateId ?? 'base'))?.name ?? '基础模板'}</p>{task.reviewScope && <p className="acms-muted">审查范围：{task.reviewScope === 'goal' ? '目标整体交付' : '单个交付物'}</p>}<p className="acms-muted">{task.longLived ? '任务完成后保留临时执行人员，便于后续分配' : '任务完成后临时执行人员退出可分配名单；历史记录保留'}</p></section></aside></div>;
}
function TaskVerification({ verification }) {
  const hostChecks = verification.checks?.filter(check => check.checkVersion) ?? [];
  return <div className="acms-verification"><Badge status={verification.passed ? 'succeeded' : 'failed'} />
    <span>{verification.kind === 'goal-review' ? '目标审查' : verification.kind === 'review' ? '独立审查' : '自动检查'}</span>
    <small>{verification.summary ?? ''}</small><ArchiveChecks checks={verification.checks} />
    {hostChecks.length > 0 && <details><summary>宿主检查证据</summary><ul>{hostChecks.map(check => <li key={check.id}>
      {check.id} · {check.reused ? '复用' : '本次运行'} · 退出码 {check.code ?? '未知'}{check.reason && <p>{check.reason}</p>}
      <dl className="acms-definition"><dt>命令</dt><dd><code>{[check.command, ...(check.args ?? [])].join(' ')}</code></dd>
        <dt>工作目录</dt><dd><code>{check.cwd}</code></dd><dt>输入版本</dt><dd><code>{check.inputHash}</code></dd>
        <dt>宿主环境</dt><dd><code>{check.environment}</code></dd><dt>日志指纹</dt><dd><code>{check.log?.hash}</code></dd></dl>
    </li>)}</ul></details>}
  </div>;
}
function Editor({ modal, data, close, act, busy, error, budgetGoal, runtimeNow }) {
  const [attachmentDraft, setAttachmentDraft] = useState({ files: [], pending: false, error: '' });
  const attachmentSubmission = useRef(null);
  const attachmentHold = attachmentDraft.pending ? '正在读取附件，请稍候或撤销选择。' : attachmentDraft.error;
  const { type, value = {} } = modal; const [form, setForm] = useState(() => ({ ...value, ...(type === 'agent' ? initialModelBinding(value, data.runtime) : {}), phases: value.phases ?? [{ id: 'plan', name: '拆分' }, { id: 'execute', name: '执行' }, { id: 'final-review', name: '最终审查' }], checksText: JSON.stringify(value.checks ?? [], null, 2), preparationText: value.preparation ? JSON.stringify(value.preparation, null, 2) : '', ...(type === 'project' ? { deliveryRepoRoot: value.deliveryRepository?.targetRoot ?? '' } : {}), dependencies: value.dependencies ?? [], goalId: value.goalId ?? data.goals.find(g => openGoal(g) && !g.executionControl && (!value.projectId || g.projectId === value.projectId))?.id, projectId: value.projectId ?? data.projects[0]?.id, templateId: value.templateId ?? 'base', priority: value.priority ?? 50 }));
  const [localError, setLocalError] = useState(''); const [artifact, setArtifact] = useState(null);
  useEffect(() => {
    if (type !== 'artifact') return;
    const controller = new AbortController();
    api.artifact(value.id, controller.signal).then(row => {
      if (!controller.signal.aborted) setArtifact(row);
    }).catch(error => {
      if (!controller.signal.aborted) setLocalError(error.message);
    });
    return () => controller.abort();
  }, [type, value.id]);
  const change = (key, value) => setForm(f => ({ ...f, [key]: value }));
  const changesContract = type === 'goalEdit' && ['description', 'acceptance'].some(key => form[key]?.trim() !== value[key]);
  const goalTasksUsed = changesContract ? goalTaskCount(data.tasks, value.id) : 0;
  const goalTasksLimit = data.policy.maxTasksPerGoal;
  const needsContractCoordination = !value.planApproval || !!value.planApproval.approvedPlanId;
  const contractCapacityReason = changesContract && needsContractCoordination && goalTasksUsed >= goalTasksLimit
    ? `合同变更尚未保存。${goalContractCapacityMessage(goalTasksUsed, goalTasksLimit)}` : '';
  const answerPaused = type === 'answer' && data.tasks.find(t => t.id === value.taskId)?.status === 'paused';
  const extendingGoal = type === 'goalRuntime';
  const budgetUsed = budgetGoal ? goalRuntimeSpent(budgetGoal, data.attempts, runtimeNow) : 0;
  const budgetLimit = budgetGoal ? goalRuntimeLimit(budgetGoal, data.policy) : 0;
  const extraMinutes = Number(form.additionalRuntimeMinutes || 0);
  const extraRuntimeMs = extraMinutes * 60000;
  const projectedLimit = Math.max(budgetUsed, budgetLimit) + extraRuntimeMs;
  let budgetReason = '';
  if (extendingGoal && !canExtendGoalRuntime(budgetGoal)) budgetReason = '目标已关闭。';
  else if (extendingGoal && budgetGoal.revision !== value.revision) budgetReason = '目标已变化，请关闭此表单并重新打开。';
  else if (budgetGoal && form.additionalRuntimeMinutes && (!Number.isSafeInteger(extraMinutes) || extraMinutes <= 0)) budgetReason = '追加分钟数须为正整数。';
  else if (budgetGoal && extraMinutes > 0 && projectedLimit > MAX_GOAL_RUNTIME_MS) budgetReason = '追加后的额度超出允许范围，请减少分钟数。';
  else if (extendingGoal && !extraMinutes) budgetReason = '请填写追加分钟数。';
  else if (budgetGoal && budgetUsed >= budgetLimit && !extraMinutes) budgetReason = '目标累计额度已用完，请填写追加分钟数。';
  const answerLabel = answerPaused ? '保存回复（保持暂停）' : budgetGoal && extraMinutes > 0 ? '追加额度并继续' : '回复并继续';
  const titles = { project: value.id ? '编辑项目' : '添加项目', goal: '新建目标', goalEdit: '编辑目标', goalCancel: '取消目标', goalRuntime: '追加目标执行额度', deleteEntity: `删除${entityLabels[value.entityKind] ?? ''}`, task: '新建任务', taskEdit: '编辑任务', deleteTask: '删除任务', purgeTask: '彻底删除任务', agent: value.id ? '编辑角色' : '创建角色', workflow: value.id ? '发布目标模板新版本' : '创建目标模板', answer: '回复阻塞问题', dependencies: '调整任务依赖', policy: '公司级硬边界', artifact: '交付物预览', reconcile: '核对中断执行' };
  const submit = async e => {
    e.preventDefault(); setLocalError('');
    if (contractCapacityReason || budgetReason || deliveryApprovalReason || attachmentHold || busy) return;
    if (type === 'task' && !form.goalId) { setLocalError('请选择授权目标，任务必须归属于目标。'); return; }
    try {
      let command, args;
      if (type === 'project') {
        command = 'project.save';
        const mode = form.mode ?? 'copy';
        const deliveryRepoRoot = mode === 'git' ? form.deliveryRepoRoot.trim() || null : null;
        args = { id: value.id, name: form.name, repoRoot: form.repoRoot, mode, checks: JSON.parse(form.checksText),
          preparation: form.preparationText.trim() ? JSON.parse(form.preparationText) : null, autoMerge: !!form.autoMerge,
          expectedRevision: value.revision, ...(form.planApproval === undefined ? {} : { planApproval: form.planApproval }),
          ...(form.deliveryApproval === undefined ? {} : { deliveryApproval: form.deliveryApproval }), ...(deliveryRepoRoot === (value.deliveryRepository?.targetRoot ?? null) ? {} : { deliveryRepoRoot }) };
      }
      if (type === 'goal') {
        command = 'goal.create';
        const cost = form.costLimitUsd?.trim() ? { costLimitUsd: form.costLimitUsd.trim(),
          ...(form.bestEffort ? { bestEffortEstimateUsd: form.bestEffortEstimateUsd?.trim() } : {}),
          ...(form.compareCostRoutes ? { compareCostRoutes: true } : {}) } : {};
        args = { title: form.title, description: form.description, acceptance: form.acceptance, projectId: form.projectId, templateId: form.templateId,
          priority: form.priority === '' || form.priority === undefined ? 50 : Number(form.priority),
          ...(deliveryMode && form.composeDelivery ? { deliveryMode } : {}), ...cost };
        if (!form.projectId) {
          command = 'goal.createWithProject';
          args = { goal: args, project: { name: form.projectName, repoRoot: form.repoRoot, mode: form.mode ?? 'copy', checks: [], autoMerge: false } };
        }
      }
      if (type === 'goalEdit') { command = 'goal.edit'; args = { id: value.id, expectedRevision: value.revision, patch: { title: form.title, description: form.description, acceptance: form.acceptance, priority: form.priority === '' || form.priority === undefined ? 50 : Number(form.priority) } }; }
      if (extendingGoal) { command = 'goal.runtime.extend'; args = { id: value.id, expectedRevision: value.revision, additionalRuntimeMs: extraRuntimeMs }; }
      if (type === 'goalCancel') { command = 'goal.cancel'; args = { id: value.id, expectedRevision: value.revision, reason: form.cancelReason?.trim() || undefined }; }
      if (type === 'deleteEntity') { command = `${value.entityKind}.delete`; args = { id: value.id, expectedRevision: value.revision }; }
      if (type === 'purgeTask') { command = 'task.purge'; args = { id: value.id, expectedRevision: value.revision, confirmTitle: form.confirmTitle }; }
      if (type === 'deleteTask') { command = 'task.delete'; args = { id: value.id, expectedRevision: value.revision }; }
      if (type === 'task') { command = 'task.create'; args = { title: form.title, description: form.description, acceptance: form.acceptance, goalId: form.goalId, parentId: form.parentId || undefined, agentId: form.agentId || undefined, longLived: !!form.longLived, ...(form.requirements ? { requirements: form.requirements } : {}), ...(form.contextBudgetKiB ? { contextBudgetKiB: form.contextBudgetKiB } : {}), ...(form.contextRetention ? { contextRetention: form.contextRetention } : {}), ...(form.costRouting !== undefined ? { costRouting: form.costRouting } : {}) }; }
      if (type === 'taskEdit') { command = 'task.edit'; args = { id: value.id, expectedRevision: value.revision, patch: { title: form.title, description: form.description, acceptance: form.acceptance, priority: Number(form.priority), agentId: form.agentId, longLived: !!form.longLived, ...(form.requirements !== value.requirements ? { requirements: form.requirements } : {}), ...(form.contextBudgetKiB !== value.contextBudgetKiB ? { contextBudgetKiB: form.contextBudgetKiB } : {}), ...(form.contextRetention !== value.contextRetention ? { contextRetention: form.contextRetention } : {}), ...(form.costRouting !== value.costRouting ? { costRouting: form.costRouting } : {}) } }; }
      if (type === 'agent') { command = 'agent.save'; args = { id: value.id, name: form.name, description: form.description ?? '', role: form.role ?? 'worker', provider: form.provider ?? 'auto', model: form.model ?? '', llmProvider: form.llmProvider ?? '', reasoningEffort: form.reasoningEffort ?? '', temporary: !!form.temporary, status: form.status ?? 'available', expectedRevision: value.revision }; }
      if (type === 'workflow') { command = 'workflow.publish'; args = { id: value.id, name: form.name, phases: form.phases, ...(form.planApproval === undefined ? {} : { planApproval: form.planApproval }), ...(form.deliveryApproval === undefined ? {} : { deliveryApproval: form.deliveryApproval }), reason: form.reason ?? '', expectedRevision: value.revision }; }
      if (type === 'answer') { command = 'interaction.answer'; args = { id: value.id, answer: form.answer, expectedRevision: value.revision, ...(budgetGoal && extraMinutes > 0 ? { additionalRuntimeMs: extraRuntimeMs } : {}) }; }
      if (type === 'dependencies') { command = 'task.dependencies'; args = { id: value.id, dependencies: form.dependencies, expectedRevision: value.revision }; }
      if (type === 'reconcile') { command = 'task.reconcile'; args = { id: value.id }; }
      if (type === 'policy') { command = 'policy.update'; args = { expectedRevision: value.revision, patch: Object.fromEntries(['maxConcurrent', 'controlSlots', 'maxTasksPerGoal', 'maxTemporaryAgents', 'maxAttempts', 'maxReworks', 'turnTimeoutMs', 'maxGoalRuntimeMs', 'goalTimeBoxMs', 'timeBoxReserveMs'].map(k => [k, Number(form[k])])) }; args.patch.contextBudgetKiB = form.contextBudgetKiB ?? 0; args.patch.contextBudgetsByProvider = form.contextBudgetsByProvider ?? []; args.patch.allowedProviders = (form.providerList ?? value.allowedProviders.join('\n')).split('\n').map(s => s.trim()).filter(Boolean); args.patch.allowedModels = (form.modelList ?? value.allowedModels.join('\n')).split('\n').map(s => s.trim()).filter(Boolean); args.patch.allowedProjectRoots = (form.rootList ?? value.allowedProjectRoots.join('\n')).split('\n').map(s => s.trim()).filter(Boolean); }
      const success = extendingGoal ? '已追加目标执行额度' : ['taskEdit', 'goalEdit'].includes(type) || (['project', 'agent'].includes(type) && value.id) ? '已保存变更，并加入负责智能体的通知队列' : '已保存';
      if (attachmentDraft.files.length && ['goal', 'answer'].includes(type)) {
        const target = command === 'goal.createWithProject' ? args.goal : args;
        target.attachments = attachmentDraft.files;
        // A lost response or failed refresh can safely replay the same business command.
        const key = JSON.stringify([command, args], (k, v) => k === 'base64' ? undefined : v);
        if (attachmentSubmission.current?.key !== key) attachmentSubmission.current = { key, id: crypto.randomUUID() };
        await act(command, args, '已提交 ' + attachmentDraft.files.length + ' 个附件', attachmentSubmission.current.id);
      } else await act(command, args, success);
      close();
    } catch (e) { setLocalError(e.message); }
  };
  const input = (key, placeholder = '', required = true) => <input required={required} value={form[key] ?? ''} placeholder={placeholder} onChange={e => change(key, e.target.value)} />;
  const area = (key, placeholder = '', required = true) => <textarea required={required} rows={4} value={form[key] ?? ''} placeholder={placeholder} onChange={e => change(key, e.target.value)} />;
  const assignmentReason = type === 'taskEdit' && !data.agents.some(a => a.id === form.agentId && a.status === 'available') ? '原负责人已释放或删除，请选择可分配的执行人员。' : '';
  const taskGoalReason = type === 'task' && !form.goalId ? '请先选择授权目标，任务必须归属于目标。' : '';
  const selectedProject = form.projectId && data.projects.find(project => project.id === form.projectId);
  const selectedTemplate = data.templates?.find(template => template.id === form.templateId);
  const requiresPlanApproval = selectedProject?.planApproval || selectedTemplate?.planApproval;
  const requiresDeliveryApproval = selectedProject?.deliveryApproval || selectedTemplate?.deliveryApproval;
  const deliveryApprovalReason = type === 'goal' && requiresDeliveryApproval && !(
    selectedProject?.mode === 'git' && selectedProject.checks.length
  ) ? '交付审批需要配置验收检查的 Git 项目。请选择兼容项目或更换模板。' : '';
  const projectMode = form.projectId ? selectedProject?.mode : form.mode ?? 'copy';
  const deliveryMode = !selectedProject?.autoMerge && ['git', 'copy'].includes(projectMode) ? `${projectMode}-composite` : null;
  const projectLocked = type === 'project' && value.id && [...data.tasks, ...(data.trash ?? [])].some(t => t.projectId === value.id);
  const agentSelect = <select value={form.agentId ?? ''} onChange={e => change('agentId', e.target.value)}><option value="" disabled={type === 'taskEdit'}>{type === 'taskEdit' ? '请选择执行人员' : '按需创建临时执行员'}</option>{assignmentReason && form.agentId && <option value={form.agentId} disabled>原负责人不可分配，请重新选择</option>}{data.agents.filter(a => a.status === 'available').map(a => <option key={a.id} value={a.id}>{a.name} · {ROLE[a.role]}</option>)}</select>;
  const budgetFields = budgetGoal && <>
    <dl className="acms-definition"><dt>目标</dt><dd>{budgetGoal.title}</dd><dt>累计已用</dt><dd>{(budgetUsed / 60000).toFixed(2)} 分钟</dd><dt>当前累计额度</dt><dd>{(budgetLimit / 60000).toFixed(2)} 分钟</dd><dt>单次执行时限</dt><dd>{(data.policy.turnTimeoutMs / 60000).toFixed(2)} 分钟（分别计算）</dd></dl>
    <Field label="追加目标累计执行额度（分钟）" hint="并行执行按各项执行时间累计。超额时，从实际已用时间起计算追加额度。"><input type="number" min="1" step="1" required={extendingGoal || budgetUsed >= budgetLimit} value={form.additionalRuntimeMinutes ?? ''} onChange={e => change('additionalRuntimeMinutes', e.target.value)} /></Field>
    {extraMinutes > 0 && <p>预计追加后累计额度：{(projectedLimit / 60000).toFixed(2)} 分钟。</p>}
  </>;
  return <Modal title={titles[type]} onClose={close} locked={busy && !!attachmentDraft.files.length} wide={['workflow', 'artifact', 'agent', 'goal'].includes(type)}><form onSubmit={submit}><div className="acms-form-body">
    {(localError || error) && <div className="acms-alert error" role="alert">{localError || error}</div>}
    {type === 'project' && <><Field label="项目名称">{input('name', '例如：产品 Demo')}</Field>{projectLocked && <p className="acms-sectionnote">已有任务使用此目录与副本方式。为保证历史交付可追溯，这两项保持固定；新目录请另建项目。</p>}<fieldset disabled={projectLocked} className="acms-directory-settings"><DirectoryField label="源项目目录" value={form.repoRoot} onChange={value => change('repoRoot', value)} hint="支持整段粘贴和目录选择。保存时会在项目根目录建立 .acms 协作目录；执行时自动同步到隔离副本。" /><Field label="工作副本方式"><select value={form.mode ?? 'copy'} onChange={e => change('mode', e.target.value)}><option value="git">Git 工作副本</option><option value="copy">独立目录副本</option></select></Field></fieldset>{form.mode === 'git' && <DirectoryField label="裸交付仓库（可选）" required={false} value={form.deliveryRepoRoot} onChange={value => change('deliveryRepoRoot', value)} hint="选择独立的本机裸 Git 仓库。使用完整 Git 候选的目标可经所有者确认更新其中的已有分支。" />}<Field label="验收检查" hint='JSON 数组，例如 [{"id":"test","command":"node","args":["--test"]}]。只有所有者能配置可执行检查。'>{area('checksText', '', false)}</Field><Field label="依赖准备（可选）" hint="所有者批准的 JSON 对象。填写绝对命令路径、args 和 network。离线 npm 使用 offline-npm。留空关闭准备。">{area('preparationText', '', false)}</Field><label className="acms-checkbox"><input type="checkbox" checked={!!form.autoMerge} onChange={e => change('autoMerge', e.target.checked)} />对无需交付审批的目标，任务交付和隔离合并检查通过后自动合入源 Git 分支（源目录必须干净，目标最终审查随后安排）</label><label className="acms-checkbox"><input type="checkbox" checked={!!form.planApproval} onChange={e => change('planApproval', e.target.checked)} />新目标须经所有者或项目审批成员批准计划后派工</label><label className="acms-checkbox"><input type="checkbox" checked={!!form.deliveryApproval} onChange={e => change('deliveryApproval', e.target.checked)} />新目标须经所有者或项目审批成员批准交付后合入</label>{form.deliveryApproval && <p className="acms-sectionnote">请使用 Git 工作副本并配置至少一项验收检查。启用交付审批的目标会等待人工批准完整候选后合入。</p>}</>}
    {['goal', 'task', 'taskEdit'].includes(type) && <><Field label="标题">{input('title', '明确描述要达成的结果')}</Field><Field label={type === 'goal' ? '目标说明' : '任务说明'}>{area('description', '输入、范围和约束条件')}</Field><Field label="验收标准">{area('acceptance', '必须交付什么？依据什么证据判断完成？')}</Field>{type === 'goal' ? <><Field label="所属项目" hint="项目用于组织文件；目标描述交付结果，任务由负责人自动生成。"><select value={form.projectId ?? ''} onChange={e => change('projectId', e.target.value)}><option value="">同时创建新项目</option>{data.projects.map(p => <option value={p.id} key={p.id}>{p.name}</option>)}</select></Field>{!form.projectId && <section className="acms-onboarding-project"><h3>为这个目标设置工作目录</h3><Field label="项目名称">{input('projectName', '例如：产品 Demo')}</Field><DirectoryField value={form.repoRoot} onChange={value => change('repoRoot', value)} /><Field label="工作副本方式" hint="演示项目可选独立目录副本；Git 工作副本要求目录已是有提交记录的仓库。"><select value={form.mode ?? 'copy'} onChange={e => change('mode', e.target.value)}><option value="copy">独立目录副本</option><option value="git">Git 工作副本</option></select></Field></section>}<Field label="优先级（0–100）" hint="同类可派发任务先按任务优先级，再按目标优先级；默认 50。"><input type="number" min="0" max="100" value={form.priority ?? 50} onChange={e => change('priority', e.target.value)} /></Field><Field label="目标模板"><select value={form.templateId} onChange={e => change('templateId', e.target.value)}>{(data.templates ?? []).map(t => <option value={t.id} key={t.id}>{t.name} · v{t.version} · {(t.phases ?? []).map(p => p.name).join(' → ')}</option>)}</select></Field><p className="acms-sectionnote">{requiresPlanApproval ? '负责人提交计划后，将在目标详情等待所有者批准派工。' : '负责人随后自动规划并派工。'}</p></> : <>{type === 'task' && <Field label="授权目标"><select required value={form.goalId ?? ''} onChange={e => { change('goalId', e.target.value); change('parentId', ''); }}><option value="">请选择授权目标</option>{data.goals.filter(g => openGoal(g) && !g.executionControl).map(g => <option value={g.id} key={g.id}>{g.title}</option>)}</select></Field>}{type === 'task' && <Field label="父任务" hint="不选择父任务时，直接归属于目标；选择后创建子任务。"><select value={form.parentId ?? ''} onChange={e => change('parentId', e.target.value)}><option value="">直接归属于目标</option>{data.tasks.filter(t => t.goalId === form.goalId && t.kind !== 'review').map(t => <option key={t.id} value={t.id}>{t.title}</option>)}</select></Field>}<Field label="执行人员">{agentSelect}</Field>{type === 'taskEdit' && <Field label="优先级（0–100）"><input type="number" min="0" max="100" value={form.priority} onChange={e => change('priority', e.target.value)} /></Field>}<label className="acms-checkbox"><input type="checkbox" checked={!!form.longLived} onChange={e => change('longLived', e.target.checked)} />任务完成后保留临时执行人员，便于后续分配</label><p className="acms-sectionnote">此设置控制人员是否留任；同一任务能否续接上下文由所选执行方式决定。</p></>}</>}
    {['goal', 'answer'].includes(type) && <OwnerAttachmentPicker scope={type} state={attachmentDraft} change={setAttachmentDraft} disabled={busy} />}
    {type === 'goal' && <Field label="金额上限（美元，可选）" hint="包括规划与审查。默认严格控制，每次调用须有执行器承诺的费用上界。"><input inputMode="decimal" value={form.costLimitUsd ?? ''} onChange={e => change('costLimitUsd', e.target.value)} /></Field>}
    {type === 'goal' && form.costLimitUsd?.trim() && <>
      <label className="acms-checkbox"><input type="checkbox" checked={!!form.bestEffort} onChange={e => change('bestEffort', e.target.checked)} />允许缺少费用上界的执行器尽力控制预算</label>
      {form.bestEffort && <Field label="单次模型费用估算（美元）" hint="请填写正数。实际账单可能超过目标金额。每次尽力执行独占余额，完成清理后需取得费用回执或由你核对账单才能继续。"><input required inputMode="decimal" value={form.bestEffortEstimateUsd ?? ''} onChange={e => change('bestEffortEstimateUsd', e.target.value)} /></Field>}
      <label className="acms-checkbox"><input type="checkbox" checked={!!form.compareCostRoutes} onChange={e => change('compareCostRoutes', e.target.checked)} />允许本目标的普通任务从本机已配置的等价模型中选择较低费率</label>
    </>}
    {type === 'goal' && requiresDeliveryApproval && <p className="acms-sectionnote">此目标使用完整 Git 候选。联合检查和所需最终审查通过后，所有者可预览分支并决定交付。</p>}
    {type === 'goal' && deliveryMode && !requiresDeliveryApproval && <Field label="交付方式" hint="合成已选任务版本。至少配置一项项目验收检查才能核对完整候选。"><label className="acms-checkbox"><input type="checkbox" checked={!!form.composeDelivery} onChange={e => change('composeDelivery', e.target.checked)} />{projectMode === 'git' ? '生成完整 Git 候选' : '生成完整目录候选'}</label></Field>}
    {type === 'goalEdit' && <><Field label="标题">{input('title')}</Field><Field label="目标说明">{area('description')}</Field><Field label="验收标准">{area('acceptance')}</Field><Field label="优先级（0–100）" hint="调整只影响后续派发；在途任务、依赖、暂停和清理占位保持不变。"><input type="number" min="0" max="100" value={form.priority ?? 50} onChange={e => change('priority', e.target.value)} /></Field><p className="acms-sectionnote">保存后通知关联任务负责人。执行中的任务会停止旧轮次并按新说明继续；已暂停或等待材料的任务保持等待。</p></>}
    {type === 'goalCancel' && <><p>取消「{value.title}」会终止此目标尚未完成的工作。已交付产物、审查、审计记录和实际合入结果会保留。需要继续工作时可创建新目标。</p><Field label="取消原因（可选）">{area('cancelReason', '', false)}</Field></>}
    {extendingGoal && budgetFields}
    {(type === 'task' || (type === 'taskEdit' && value.kind === 'work')) && <>
      <ContextLimit label="本任务上下文上限（KiB）" value={form.contextBudgetKiB} onChange={n => change('contextBudgetKiB', n)} />
      <RetentionChoice label="本任务优先引用历史材料" value={form.contextRetention} onChange={retention => change('contextRetention', retention)} />
      <TaskRouteRequirements value={form.requirements} onChange={requirements => change('requirements', requirements)} />
      <label className="acms-checkbox"><input type="checkbox" checked={form.costRouting ?? !!data.goals.find(goal => goal.id === form.goalId)?.costBudget?.compareCostRoutes} onChange={event => change('costRouting', event.target.checked)} />允许此低风险任务比较等价模型费率</label>
      <p className="acms-sectionnote">仅比较本机已配置的同组费率。任务要求、显式绑定和用户偏好优先。</p>
    </>}
    {type === 'taskEdit' && <p className="acms-sectionnote">保存后通知原负责人及新负责人。执行中会先停止旧轮次，清理完成后按新要求继续；已完成任务将重新执行和审查，暂停任务保持暂停。</p>}
    {type === 'deleteEntity' && <><p>将“{value.title ?? value.name}”移入回收站。</p><p>{value.entityKind === 'agent' ? '角色不再参与分配，历史执行记录保留。' : '本次一并移入回收站的下级目标和任务可随此记录恢复，源文件与工作副本保留。'}</p></>}
    {type === 'agent' && <><Field label="角色名称">{input('name')}</Field><Field label="职责">{area('description', '职责范围与工作方式', false)}</Field><Field label="角色权限"><select value={form.role ?? 'worker'} onChange={e => change('role', e.target.value)}><option value="worker">执行人员</option><option value="reviewer">独立审查员</option><option value="manager">管理人员：可调整分工与工作流</option></select></Field><ModelPicker form={form} setForm={setForm} data={data} /><Field label="人员类型" hint={form.temporary ? '短期任务完成后退出可分配名单；若任务设置了保留执行人员，则继续保留。' : '任务完成后仍留在可分配名单，可继续承担后续工作。'}><select value={form.temporary ? 'temporary' : 'resident'} onChange={e => change('temporary', e.target.value === 'temporary')}><option value="resident">常驻人员</option><option value="temporary">临时人员</option></select></Field><p className="acms-sectionnote">每轮执行结束都会回收执行资源，与人员是否常驻无关。任务、交付物和历史记录保留。</p></>}
    {type === 'workflow' && <><Field label="模板名称">{input('name')}</Field><label className="acms-checkbox"><input type="checkbox" checked={!!form.planApproval} onChange={e => change('planApproval', e.target.checked)} />使用此版本的新目标须经所有者或项目审批成员批准计划后派工</label><label className="acms-checkbox"><input type="checkbox" checked={!!form.deliveryApproval} onChange={e => change('deliveryApproval', e.target.checked)} />使用此版本的新目标须经所有者或项目审批成员批准交付后合入</label><div className="acms-workflow-editor">{form.phases.map((p, i) => <div className="acms-stage-edit" key={p.id}><b>{i + 1}</b><select aria-label={`阶段 ${i + 1} 类型`} value={p.id} onChange={e => change('phases', form.phases.map((x, j) => i === j ? { ...x, id: e.target.value } : x))}><option value="plan">拆分</option><option value="execute">执行</option><option value="final-review">最终审查</option></select><input aria-label={`阶段 ${i + 1} 名称`} value={p.name} onChange={e => change('phases', form.phases.map((x, j) => i === j ? { ...x, name: e.target.value } : x))} /><ActionButton type="button" reason={i === 0 ? '已是第一阶段，不能继续上移' : ''} compact aria-label="上移阶段" onClick={() => { const phases = [...form.phases]; [phases[i - 1], phases[i]] = [phases[i], phases[i - 1]]; change('phases', phases); }}>↑</ActionButton><button type="button" aria-label="删除阶段" onClick={() => change('phases', form.phases.filter((_, j) => i !== j))}>×</button></div>)}</div><button type="button" onClick={() => change('phases', [...form.phases, { id: 'execute', name: '执行' }])}>＋ 添加阶段</button><Field label="变更说明">{area('reason', '为什么调整模板？', false)}</Field><p className="acms-sectionnote">模板作用于整个目标：拆分由负责人执行，最终审查在目标交付时进行一次；任务本身没有阶段。含最终审查的模板会让目标等待审查结论，不含审查的模板交付即完成。</p></>}
    {type === 'answer' && <><div className="acms-alert"><p>{value.reason}</p><b>{budgetGoal ? '此目标累计执行额度不足，需要明确追加时间后继续。' : value.question}</b></div>{budgetFields}{budgetGoal && <p className="acms-sectionnote">额度恢复后，同目标下仅因时间额度阻塞的任务会自动重新排队。材料等待和手动暂停保持不变。历史中断记录保留，续跑会新增执行记录。</p>}<Field label="你的回复" hint={answerPaused ? '任务已暂停。保存回复后仍保持暂停，需要另行点击继续执行。' : budgetGoal ? '请在上面的数值栏填写追加时间。' : ''}>{area('answer')}</Field></>}
    {type === 'dependencies' && <>{data.tasks.filter(t => t.goalId === value.goalId && t.id !== value.id && t.kind !== 'review').map(t => <label className="acms-dep-choice" key={t.id}><input type="checkbox" checked={form.dependencies.includes(t.id)} onChange={e => change('dependencies', e.target.checked ? [...form.dependencies, t.id] : form.dependencies.filter(id => id !== t.id))} /><span>{t.title}</span><Badge status={t.status} /></label>)}<p className="acms-sectionnote">系统会检查循环依赖。取消的前置任务不会自动视为完成。</p></>}
    {type === 'policy' && <><CompanyContextLimits form={form} providers={data.runtime.providers ?? []} change={change} /><div className="acms-form-grid">{[['maxConcurrent', '最大并发'], ['controlSlots', '协调预留'], ['maxTasksPerGoal', '每个目标任务上限'], ['maxTemporaryAgents', '临时人员上限'], ['maxAttempts', '最大执行尝试'], ['maxReworks', '最大返工次数'], ['turnTimeoutMs', '单次执行时限（毫秒）'], ['maxGoalRuntimeMs', '目标总执行额度（毫秒）'], ['goalTimeBoxMs', '目标效率时间盒（毫秒，0=不启用）'], ['timeBoxReserveMs', '收尾预留（毫秒，0=不启用）']].map(([key, label]) => <Field key={key} label={label}><input required type="number" min={['controlSlots', 'goalTimeBoxMs', 'timeBoxReserveMs'].includes(key) ? 0 : 1} value={form[key]} onChange={e => change(key, e.target.value)} /></Field>)}</div><Field label="允许的执行器（每行一个，空白表示已安装执行器）"><textarea rows={3} value={form.providerList ?? value.allowedProviders.join('\n')} onChange={e => change('providerList', e.target.value)} /></Field><Field label="允许的模型（每行一个，空白表示执行器支持的模型）"><textarea rows={3} value={form.modelList ?? value.allowedModels.join('\n')} onChange={e => change('modelList', e.target.value)} /></Field><Field label="允许的项目根目录（每行一个）"><textarea rows={3} value={form.rootList ?? value.allowedProjectRoots.join('\n')} onChange={e => change('rootList', e.target.value)} /></Field></>}
    {type === 'reconcile' && <p>重新读取执行回执。身份、锁或清理状态不确定时继续保留占位；不会凭人工勾选重新派发。</p>}
    {type === 'purgeTask' && <><p>将永久清除「{value.title}」及关联审查、执行、验收和产物索引，无法恢复。项目源文件和本机工作副本不会被删除。</p><Field label="输入任务标题确认">{input('confirmTitle', value.title)}</Field></>}
    {type === 'deleteTask' && <><p>将“{value.title}”及关联审查移入回收站，停止在任务看板中显示。</p><p className="acms-sectionnote">执行记录与交付物保留，可从任务工作台的回收站恢复。</p></>}{type === 'artifact' && (artifact ? <><p>{artifact.title} · {artifact.path}</p><code className="acms-hash">SHA 标识：{artifact.hash}</code><pre className="acms-artifact-preview">{artifact.content}</pre>{artifact.truncated && <p>预览已截断；完整原始文件仍可下载。</p>}<p><a className="acms-download" href={'/api/acms/artifact/download?id=' + encodeURIComponent(artifact.id)} download={(artifact.path ?? 'artifact').split(/[\\/]/).pop()}>下载原始文件（{artifact.bytes} 字节）</a></p></> : <p>正在读取交付物…</p>)}
    </div><footer><button type="button" disabled={busy && !!attachmentDraft.files.length} onClick={close}>{type === 'artifact' ? '关闭' : '取消'}</button>{type !== 'artifact' && <ActionButton className={type === 'goalCancel' ? 'danger' : 'primary'} reason={busy ? '正在保存，请稍候' : type === 'agent' ? form.modelBlockReason || '' : type === 'deleteEntity' ? entityDeletionReason(value.entityKind, value, data) : attachmentHold || contractCapacityReason || budgetReason || assignmentReason || taskGoalReason || deliveryApprovalReason} type="submit">{busy ? '正在保存…' : type === 'goal' ? '创建目标并启动' : type === 'goalCancel' ? '确认取消目标' : extendingGoal ? '确认追加' : type === 'answer' ? answerLabel : type === 'purgeTask' ? '确认彻底删除' : ['deleteTask', 'deleteEntity'].includes(type) ? '移入回收站' : '保存'}</ActionButton>}</footer></form></Modal>;
}
export function Logo() { return <svg width="32" height="32" viewBox="0 0 32 32" fill="none" aria-hidden="true"><rect width="32" height="32" rx="9" fill="currentColor" /><path d="M8 23 16 8l8 15M12 17h8" stroke="var(--acms-bg,#fff)" strokeWidth="2.3" strokeLinejoin="round" /></svg>; }
