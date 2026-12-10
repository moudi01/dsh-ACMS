import { assert, digest, integer } from './util.js';
import { redactActivityText } from './activity.js';
import { exceptionEventTypes as eventTypes } from './exception-blocks.js';

export const exceptionTypes = ['blocked', 'failure', 'rework', 'cleanup'];
const knownActors = new Set(['agent', 'owner', 'system', 'user-agent', 'member']);
const closed = new Set(['cancelled', 'deleted', 'archived', 'deferred']);
const blockLabels = { human: '等待所有者补充材料', execution: '执行条件未满足', integration: '等待集成处理', environment: '等待执行环境恢复',
  budget: '等待运行额度', 'cost-budget': '等待费用授权', 'plan-approval': '等待计划批准', dependency: '等待依赖交付',
  'model-selection': '等待可用执行入口', 'context-budget': '等待调整上下文额度', assignment: '等待分配执行者', reworks: '等待返工决定' };
const cache = new WeakMap();
export const exceptionSettings = store => {
  const setting = store.get('exceptionSettings','owner');
  return { blockedMinutes: setting?.blockedMinutes ?? 60, revision: setting?.revision ?? 0 };
};
export function setExceptionThreshold(store, minutes, revision) {
  integer(minutes, '持续阻塞分钟', 1, 43200);
  integer(revision, '设置版本', 0, Number.MAX_SAFE_INTEGER);
  return store.transaction(() => {
    store.put('exceptionSettings', { id: 'owner', blockedMinutes: minutes }, revision);
    return exceptionSettings(store);
  });
}
const readRows = (db, collection, keys, condition = '', bindings = []) => db.prepare('SELECT id,rowid AS position,' +
  keys.split(' ').map(key => "json_extract(body,'$." + key + "') AS \"" + key + "\"").join(',') +
  ' FROM entities WHERE collection=? ' + condition + ' ORDER BY rowid').all(collection,...bindings);
const byId = rows => new Map(rows.map(row => [row.id,row]));
const actor = event => event ? { kind: knownActors.has(event.principal_kind) ? event.principal_kind : 'unknown', id: event.actor ?? null, ...(event.on_behalf_of && { onBehalfOf: JSON.parse(event.on_behalf_of) }) } : { kind: 'unknown', id: null };
const fact = (action, reason, at, event, refs = {}) => ({ action, reason, at, actor: actor(event), ...(event && { eventSeq: event.seq }), ...refs });
function project(store) {
  const db = store.db;
  const projects = byId(readRows(db,'projects','name status'));
  const goals = byId(readRows(db,'goals','projectId title status contractVersion updatedAt supersededTaskIds candidateMerge.id compositionRecheck.id githubFailure.episode githubFailure.number githubFailure.head githubFailure.version'));
  // Healthy attempts and accepted checks outside an exceptional task have no
  // bearing on its history. Avoid materializing those receipts on a badge read.
  const verifications = readRows(db,'verifications','taskId goalId attemptId goalContractVersion taskGeneration kind passed createdAt reviewerId',
    "AND (json_extract(body,'$.passed')=0 OR (json_extract(body,'$.kind') IN ('review','goal-review') AND json_extract(body,'$.taskId') IN " +
    "(SELECT json_extract(body,'$.taskId') FROM entities WHERE collection='verifications' AND json_extract(body,'$.kind') IN ('review','goal-review') AND json_extract(body,'$.passed')=0)))");
  const scopeAttempts = db.prepare("SELECT DISTINCT json_extract(body,'$.taskId') AS taskId FROM entities WHERE collection='attempts' AND " +
    "(json_extract(body,'$.status') IN ('failed','reconciling') OR id IN (SELECT entity_id FROM exception_boundaries WHERE field='cleanup') OR id IN (SELECT entity_id FROM events WHERE type IN " +
    "('attempt.failed','attempt.recovery','attempt.cleanup.failed') OR (type='attempt.finished' AND json_extract(body,'$.status')='failed')))").all();
  const attempts = byId(readRows(db,'attempts','taskId agentId taskGeneration goalContractVersion status finishedAt startedAt updatedAt resultAccepted cleanupUncertain cleanupPending',
    "AND (json_extract(body,'$.taskId') IN (SELECT value FROM json_each(?)) OR id IN (SELECT value FROM json_each(?)))",
    [JSON.stringify(scopeAttempts.map(row=>row.taskId)),JSON.stringify(verifications.map(v=>v.attemptId).filter(Boolean))]));
  const integrations = readRows(db,'integrations','taskId goalId generation goalContractVersion phase updatedAt finishedAt candidateMergeId compositionRecheckId');
  const taskIds = new Set([...db.prepare('SELECT DISTINCT task_id FROM exception_blocks').all().map(b => b.task_id),
    ...[...attempts.values()].map(a => a.taskId), ...verifications.map(v => v.taskId), ...integrations.map(r => r.taskId)]);
  const tasks = byId(readRows(db,'tasks','goalId projectId title status generation updatedAt','AND id IN (SELECT value FROM json_each(?))',
    [JSON.stringify([...taskIds])]));
  const byAttempt = new Map();
  for (const item of verifications) if (item.attemptId) {
    if (!byAttempt.has(item.attemptId)) byAttempt.set(item.attemptId,[]);
    byAttempt.get(item.attemptId).push(item);
  }
  // Select only durable routing fields. Free-form errors, prompts, commands,
  // credentials, review findings and attachments never enter this projection.
  const fields = ['status','decision','taskId','fact.status','fact.cleanupConfirmed','reviewTaskId','integrationId','episode','number','head','version','contractVersion'];
  const subjects = JSON.stringify([...new Set([...taskIds,...attempts.keys()])]);
  const events = db.prepare('SELECT seq,at,type,entity_id,goal_id,actor,principal_kind,on_behalf_of,' +
    fields.map(key => "json_extract(body,'$." + key + "') AS \"" + key + "\"").join(',') +
    ' FROM events WHERE type IN (' + eventTypes.map(() => '?').join(',') + ') AND (' +
    "entity_id IN (SELECT value FROM json_each(?)) OR type IN ('goal.github.check_failed','goal.github.check_cleared','goal.cancelled','goal.contract.changed') " +
    'OR seq IN (SELECT event_seq FROM exception_block_sources UNION SELECT event_seq FROM exception_boundaries WHERE event_seq IS NOT NULL)) ' +
    'ORDER BY seq').all(...eventTypes,subjects);
  const bySubject = new Map();
  for (const e of events) {
    for (const key of new Set([e.entity_id,e.taskId,e.integrationId].filter(Boolean))) {
      if (!bySubject.has(key)) bySubject.set(key,[]);
      bySubject.get(key).push(e);
    }
  }
  const records = [];
  const retirementScopes = [];
  const bySeq = new Map(events.map(e => [e.seq,e]));
  const boundaries = new Map();
  for (const edge of db.prepare('SELECT * FROM exception_boundaries ORDER BY id').iterate()) {
    if (!boundaries.has(edge.entity_id)) boundaries.set(edge.entity_id,[]);
    boundaries.get(edge.entity_id).push(edge);
  }
  const boundary = (id,field,accept) => (boundaries.get(id) ?? []).find(edge => edge.field === field && accept(edge));
  function add(kind, key, goal, task, opening) {
    if (!goal || !projects.has(goal.projectId)) return null;
    const row = { id: digest([kind,key]), kind, goalId: goal.id, projectId: goal.projectId, taskId: task?.id ?? null,
      state: 'open', history: [opening] };
    records.push(row); return row;
  }
  function resolve(row, reason, at, event, refs = {}) {
    if (!row) return;
    if (row.state === 'resolved') {
      const existing = row.history.at(-1);
      if (!at || existing.at && existing.at <= at) return;
      row.history.pop();
    }
    row.state = 'resolved'; row.history.push(fact('resolved',reason,at,event,refs));
  }
  function cleanupEpisodes(subject, goal, task, refs, pending, first, end, reason, cleared) {
    const edges = (boundaries.get(subject.id) ?? []).filter(b => b.field === 'cleanup');
    let row;
    // Before this journal existed, only stored uncertainty and cleanup
    // receipts can establish an old episode. A later duplicate is not a hold.
    const existing = !edges.length || edges[0].old_value === 1 || (first && end && end.at < edges[0].at);
    if (existing && (first || pending && !edges.length || edges[0]?.old_value === 1)) {
      row = add('cleanup',subject.id,goal,task,fact('opened',reason,first?.at ?? subject.updatedAt,first,refs));
      if (end && (!edges.length || end.at < edges[0].at)) resolve(row,cleared,end.at,end,refs);
      else if (!pending && !edges.length) resolve(row,cleared,null,null,refs);
    }
    for (const edge of edges) {
      const e = bySeq.get(edge.event_seq);
      if (edge.new_value) row = add('cleanup',[subject.id,edge.id],goal,task,fact('opened',reason,edge.at,e,refs));
      else resolve(row,cleared,edge.at,e,refs);
    }
  }
  function retire(row, task, goal, generation, version) {
    if (!row) return;
    for (const subject of [task,goal].filter(Boolean)) {
      const edge = boundary(subject.id,'status',b => closed.has(b.new_value) && b.at >= row.history[0].at);
      if (!edge && !closed.has(subject.status)) continue;
      const e = bySeq.get(edge?.event_seq) ?? (bySubject.get(subject.id) ?? []).find(e => e.at >= row.history[0].at &&
        ['goal.cancelled','task.stop.completed','task.cancelled.requested','task.deleted','goal.deleted'].includes(e.type));
      resolve(row,'关联工作已结束',edge?.at ?? e?.at ?? null,e);
    }
    if ((task && generation != null && generation !== task.generation) ||
        (version != null && version !== (goal.contractVersion ?? 1)) || (task && JSON.parse(goal.supersededTaskIds ?? '[]').includes(task.id))) {
      const changed = [boundary(task?.id,'generation',b => b.old_value === generation),
        boundary(goal.id,'contractVersion',b => (b.old_value ?? 1) === version)].filter(Boolean).sort((a,b) => a.at.localeCompare(b.at))[0];
      const currentContract = (bySubject.get(goal.id) ?? []).find(e => e.type === 'goal.contract.changed' && e.contractVersion === version + 1);
      const e = bySeq.get(changed?.event_seq) ?? (changed ? null : currentContract);
      resolve(row,'原交付或合同已被替代',changed?.at ?? e?.at ?? null,e);
    }
  }
  for (const b of db.prepare("SELECT b.*,s.event_seq AS startSource,f.event_seq AS endSource FROM exception_blocks b " +
    "LEFT JOIN exception_block_sources s ON s.block_id=b.id AND s.edge='start' " +
    "LEFT JOIN exception_block_sources f ON f.block_id=b.id AND f.edge='end' ORDER BY b.id").iterate()) {
    const task = tasks.get(b.task_id), goal = goals.get(task?.goalId);
    if (!goal) continue;
    const row = add('blocked',[task.id,b.id],goal,task,fact('opened',Object.hasOwn(blockLabels,b.kind) ? blockLabels[b.kind] : '任务持续等待执行条件',b.opened_at,bySeq.get(b.startSource)));
    if (!row) continue;
    row.observed = !!b.observed;
    if (b.closed_at) {
      resolve(row,'任务已离开本次阻塞',b.closed_at,bySeq.get(b.endSource));
    }
  }
  const failures = new Map();
  for (const a of attempts.values()) {
    const task = tasks.get(a.taskId), goal = goals.get(task?.goalId);
    if (!goal) continue;
    const candidates = bySubject.get(a.id) ?? [], refs = { attemptId: a.id, ...(a.agentId && { executorId: a.agentId }) };
    const key = JSON.stringify([task.id,a.taskGeneration ?? 1]);
    const checks = byAttempt.get(a.id)?.find(v => v.kind === 'checks' && !v.passed);
    if (checks) refs.verificationId = checks.id;
    const failed = candidates.find(e => e.type === 'attempt.finished' && e.status === 'failed');
    const failure = candidates.find(e => e.type === 'attempt.failed') ?? failed;
    if (failed || a.status === 'failed' || checks) {
      let row = failures.get(key);
      const cause = fact(row ? 'updated' : 'opened',checks ? '配置的验收检查失败' : '执行尝试失败',
        failed?.at ?? a.finishedAt ?? checks?.createdAt ?? a.updatedAt,failure,refs);
      if (row) row.history.push(cause);
      else {
        row = add('failure',[key,a.id],goal,task,cause);
        if (row) { failures.set(key,row); retirementScopes.push([row,task,goal,a.taskGeneration,a.goalContractVersion]); }
      }
    }
    if (a.status === 'completed' && a.resultAccepted && !checks && failures.has(key)) {
      const done = candidates.find(e => e.type === 'attempt.finished' && e.status === 'completed');
      resolve(failures.get(key),'同一任务代次有后续执行通过',a.finishedAt ?? done?.at ?? a.updatedAt,done,refs);
      failures.delete(key);
    }
    const first = candidates.find(e => e.type === 'attempt.cleanup.failed' || e.type === 'attempt.recovery' && ['unknown','running'].includes(e['fact.status']));
    const pending = !!a.cleanupPending && (a.status === 'reconciling' || !!a.cleanupUncertain);
    const end = candidates.find(e => e.seq > (first?.seq ?? 0) && (e.type === 'attempt.cleanup.confirmed' ||
      e.type === 'attempt.result.recovered' || e.type === 'attempt.recovery' && e['fact.cleanupConfirmed']));
    cleanupEpisodes(a,goal,task,refs,pending,first,end,'执行进程或回执等待核对','执行清理占用已解除');
  }
  for (const row of failures.values()) {
    const task = tasks.get(row.taskId);
    const done = boundary(task.id,'status',b => b.new_value === 'succeeded' && b.at >= row.history.at(-1).at);
    if (done || task.status === 'succeeded') {
      const e = bySeq.get(done?.event_seq) ?? (bySubject.get(task.id) ?? []).find(e => e.type === 'task.succeeded' && e.at >= row.history.at(-1).at);
      resolve(row,'任务已完成交付',done?.at ?? e?.at ?? null,e);
    }
  }
  const reviews = new Map(), seen = new Set();
  // Dispatch order is stable even when a delayed audit event is delivered
  // after a later review. The immutable accepted verification is authoritative.
  for (const v of verifications.filter(v => ['review','goal-review'].includes(v.kind))
    .sort((a,b) => (attempts.get(a.attemptId)?.position ?? a.position) - (attempts.get(b.attemptId)?.position ?? b.position))) {
    const a = attempts.get(v.attemptId), review = tasks.get(a?.taskId);
    const task = v.kind === 'goal-review' ? null : tasks.get(v.taskId);
    const goal = goals.get(v.goalId ?? task?.goalId ?? review?.goalId);
    if (!goal || (!task && v.kind === 'review') || (review && review.goalId !== goal.id)) continue;
    const key = JSON.stringify([goal.id,task?.id ?? null,v.goalContractVersion ?? 1]);
    const identity = JSON.stringify([key,v.attemptId || v.id]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    const entry = reviews.get(key) ?? { row: null, first: null };
    const e = (bySubject.get(review?.id) ?? []).find(e => e.type === 'review.decided' && e.entity_id === review.id &&
      e.decision === (v.passed ? 'approve' : 'changes_requested'));
    const refs = { verificationId: v.id, ...(a && { attemptId: a.id }), ...(review && { reviewTaskId: review.id }),
      ...(v.reviewerId && { executorId: v.reviewerId }) };
    const reviewFact = fact('opened','审查要求返工',v.createdAt,e,refs);
    if (!e && v.reviewerId) reviewFact.actor = { kind: 'agent', id: v.reviewerId };
    if (v.passed) {
      resolve(entry.row,'后续审查已通过',v.createdAt,e,refs); reviews.delete(key);
    } else if (!entry.first) {
      entry.first = reviewFact; reviews.set(key,entry);
    } else {
      if (!entry.row) {
        entry.row = add('rework',[key,entry.first.verificationId],goal,task,entry.first);
        if (entry.row) retirementScopes.push([entry.row,task,goal,null,v.goalContractVersion]);
      }
      if (entry.row) entry.row.history.push({ ...reviewFact, action: 'updated', reason: '同一交付范围再次要求返工' });
    }
  }
  const integrationFailures = new Map();
  for (const run of integrations) {
    const goalLevel = !!(run.candidateMergeId || run.compositionRecheckId);
    const task = goalLevel ? null : tasks.get(run.taskId), goal = goals.get(run.goalId ?? task?.goalId);
    if (!goal) continue;
    const list = (bySubject.get(run.id) ?? []).filter(e => e.integrationId === run.id);
    const refs = { integrationId: run.id };
    const pending = list.find(e => e.type === 'integration.reconciling');
    const end = list.find(e => ['integration.completed','integration.failed','integration.stopped'].includes(e.type) &&
      e.seq > (pending?.seq ?? 0));
    cleanupEpisodes(run,goal,task,refs,run.phase === 'reconciling',pending,end,'集成执行或目标状态等待核对','集成核对已结束');
    const key = JSON.stringify([goal.id,task?.id,goalLevel ? null : run.generation,run.goalContractVersion,
      run.candidateMergeId ?? run.compositionRecheckId ?? null]);
    if (run.phase === 'failed') {
      const e = list.find(e => e.type === 'integration.failed');
      const f = fact('opened','集成未通过',e?.at ?? run.finishedAt ?? run.updatedAt,e,refs);
      const prior = integrationFailures.get(key);
      if (prior) prior.history.push({ ...f, action: 'updated' });
      else {
        const row = add('failure',run.id,goal,task,f);
        if (row) { integrationFailures.set(key,row); retirementScopes.push([row,task,goal,run.generation,run.goalContractVersion]); }
      }
    } else if (run.phase === 'completed') {
      const e = list.find(e => e.type === 'integration.completed');
      resolve(integrationFailures.get(key),'同一范围后续集成已完成',e?.at ?? run.finishedAt ?? run.updatedAt,e,refs);
      integrationFailures.delete(key);
    }
  }
  const runs = byId(integrations);
  for (const row of integrationFailures.values()) {
    const goal = goals.get(row.goalId), run = runs.get(row.history.at(-1).integrationId);
    if (run.candidateMergeId && run.candidateMergeId !== goal['candidateMerge.id'] ||
        run.compositionRecheckId && run.compositionRecheckId !== goal['compositionRecheck.id'])
    {
      const field = run.candidateMergeId ? 'candidateMerge.id' : 'compositionRecheck.id';
      const edge = boundary(goal.id,field,b => b.old_value === (run.candidateMergeId ?? run.compositionRecheckId));
      resolve(row,'原交付操作已结束或被替代',edge?.at ?? null,bySeq.get(edge?.event_seq));
    }
  }
  for (const goal of goals.values()) {
    const notices = (bySubject.get(goal.id) ?? []).filter(e => e.type.startsWith('goal.github.check_'));
    const episodes = new Map();
    for (const e of notices) {
      const key = JSON.stringify([e.number,e.version,e.head,e.episode ?? null]);
      const refs = { pullNumber: e.number, head: e.head, candidateVersion: e.version };
      if (e.type === 'goal.github.check_failed' && !episodes.has(key)) {
        const row = add('failure',[goal.id,key],goal,null,fact('opened','交付 PR 检查失败',e.at,e,refs));
        if (row) episodes.set(key,row);
      } else if (e.type === 'goal.github.check_cleared') {
        resolve(episodes.get(key),'交付 PR 已离开本轮失败状态',e.at,e,refs);
      }
    }
    const number = goal['githubFailure.number'], head = goal['githubFailure.head'], version = goal['githubFailure.version'];
    const current = number ? JSON.stringify([number,version,head,goal['githubFailure.episode'] ?? null]) : null;
    if (current && !episodes.has(current)) add('failure',[goal.id,current],goal,null,
      fact('opened','已记录的交付 PR 检查失败',goal.updatedAt,null,{ pullNumber: number,head,candidateVersion: version }));
    for (const [key,row] of episodes) if (key !== current)
      resolve(row,'原检查失败已离开当前待办',null,null);
  }
  for (const scope of retirementScopes) retire(...scope);
  return { records, tasks, projects, goals };
}

function dateLimit(params, name) {
  const value = params.get(name);
  if (!value) return null;
  const time = Date.parse(value);
  assert(Number.isFinite(time) && /^\d{4}-\d{2}-\d{2}T/.test(value),'INVALID_INPUT','请选择有效的筛选时间。');
  return new Date(time).toISOString();
}
function safeId(value) {
  if (!value || ['owner','scheduler','manager','worker','reviewer','system'].includes(value)) return value;
  if (/^(task|attempt|verification|integration|project|goal|agent|member|delegate)_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)) return value;
  return 'ref_' + digest(value).slice(0,24);
}
function safeFact(record) {
  const { action,reason,at,actor,eventSeq,pullNumber,head,candidateVersion } = record;
  const result = { action,reason,at: Number.isFinite(Date.parse(at)) ? new Date(at).toISOString() : null,
    actor: {kind: actor.kind,id: safeId(actor.id), ...(actor.onBehalfOf && {onBehalfOf: {kind: actor.onBehalfOf.kind,id: safeId(actor.onBehalfOf.id)}})} };
  if (Number.isSafeInteger(eventSeq)) result.eventSeq = eventSeq;
  if (Number.isSafeInteger(pullNumber)) result.pullNumber = pullNumber;
  for (const key of ['attemptId','executorId','verificationId','reviewTaskId','integrationId'])
    if (record[key]) result[key] = safeId(record[key]);
  for (const [key,value] of Object.entries({head,candidateVersion}))
    if (value) result[key] = /^[0-9a-f]{40,64}$/i.test(value) ? value : safeId(value);
  return result;
}
export function exceptionReport(store, params, now = Date.now()) {
  return store.readSnapshot(() => {
    const settings = exceptionSettings(store);
    const stamp = store.db.prepare('SELECT revision FROM exception_projection WHERE id=1').get().revision;
    let result = !store.inTransaction && cache.get(store);
    if (!result || result.stamp !== stamp) {
      result = { stamp, ...project(store) }; if (!store.inTransaction) cache.set(store,result);
    }
    const { projects, goals, tasks } = result;
    const type = params.get('type') ?? '', state = params.get('state') ?? 'open';
    const from = dateLimit(params,'from'), to = dateLimit(params,'to');
    const projectId = params.get('projectId') || null, goalId = params.get('goalId') || null;
    assert((!type || exceptionTypes.includes(type)) && ['open','resolved','all'].includes(state) &&
      (!from || !to || from <= to) && (!projectId || projects.has(projectId)) &&
      (!goalId || goals.has(goalId) && (!projectId || goals.get(goalId).projectId === projectId)),
      'INVALID_INPUT','异常筛选的项目、目标、类型、状态或时间范围无效。');
    const summary = params.get('summary') === '1', exporting = params.get('export') === '1';
    const offset = Number(params.get('offset') ?? 0), rows = [];
    integer(offset,'列表位置',0,Number.MAX_SAFE_INTEGER);
    let openCount = 0, nextThresholdAt = null;
    for (const row of result.records) {
      const first = row.history[0], last = row.history.at(-1);
      if (row.kind === 'blocked') {
        const crossing = Date.parse(first.at) + settings.blockedMinutes * 60000;
        if (crossing > (row.state === 'open' ? now : Date.parse(last.at))) {
          if (row.state === 'open') nextThresholdAt = nextThresholdAt == null ? crossing : Math.min(nextThresholdAt,crossing);
          continue;
        }
      }
      if (row.state === 'open') openCount++;
      if (summary || (type && row.kind !== type) || (state !== 'all' && row.state !== state) ||
          (projectId && row.projectId !== projectId) || (goalId && row.goalId !== goalId)) continue;
      const history = row.history.filter(item => (!from && !to) || (item.at && (!from || item.at >= from) && (!to || item.at <= to)));
      if (!history.length) continue;
      rows.push({ ...row, history, changedAt: history.reduce((latest,item) => item.at > latest ? item.at : latest,'') });
    }
    if (summary) return { openCount, nextThresholdAt };
    rows.sort((a,b) => b.changedAt.localeCompare(a.changedAt) || a.id.localeCompare(b.id));
    if (exporting) return {
      format: 'acms-exceptions-v1', generatedAt: new Date(now).toISOString(), blockedMinutes: settings.blockedMinutes,
      filters: { projectId: safeId(projectId), goalId: safeId(goalId), type: type || null, state, from, to },
      records: rows.map(({ id,kind,state,projectId,goalId,taskId,history,observed }) => ({
        id,kind,state,projectId: safeId(projectId),goalId: safeId(goalId),taskId: safeId(taskId),
        ...(observed && { startObserved: true }), history: history.map(safeFact),
      })),
    };
    const selectable = items => [...items].map(([id,item]) => ({ id, name: item.name ?? item.title ?? id, projectId: item.projectId }));
    return { ...settings, openCount, nextThresholdAt, total: rows.length, projects: selectable(projects), goals: selectable(goals),
      rows: rows.slice(offset,offset + 40).map(row => ({ ...row,
        taskTitle: tasks.get(row.taskId)?.title, goalTitle: goals.get(row.goalId)?.title,
        projectName: projects.get(row.projectId)?.name, canOpen: goals.get(row.goalId)?.status !== 'deleted' &&
          projects.get(row.projectId)?.status !== 'deleted' && (!row.taskId || tasks.get(row.taskId)?.status !== 'deleted') })) };
  });
}

// Directly resolve one original receipt, including evidence older than the
// first page of task history. Follow its recorded owner and trash visibility.
export function exceptionSource(store, params) {
  const kind = params.get('source'), id = params.get('id'), goalId = params.get('goalId');
  const collection = { attempt: 'attempts', verification: 'verifications', integration: 'integrations' }[kind];
  assert(collection && id && goalId,'INVALID_INPUT','请选择原始执行或验收记录。');
  return store.readSnapshot(() => {
    const record = store.get(collection,id), attempt = record?.attemptId && store.get('attempts',record.attemptId);
    const goalLevel = kind === 'integration' && (record?.candidateMergeId || record?.compositionRecheckId);
    const task = !goalLevel && record && store.get('tasks',record.taskId), owner = attempt && store.get('tasks',attempt.taskId);
    const goal = store.get('goals',goalId);
    assert(record && goal && goal.status !== 'deleted' && store.get('projects',goal.projectId)?.status !== 'deleted' &&
      (task?.goalId ?? record.goalId ?? owner?.goalId) === goal.id && task?.status !== 'deleted' && owner?.status !== 'deleted',
      'NOT_FOUND','源记录已不可查看。');
    return { id, kind, taskId: task?.id ?? owner?.id, attemptId: record.attemptId, goalId,
      status: record.status ?? record.phase, startedAt: record.startedAt ?? record.createdAt, finishedAt: record.finishedAt,
      generation: record.taskGeneration ?? record.generation, contractVersion: record.goalContractVersion,
      passed: record.passed, artifactHash: record.artifactHash, reviewerId: record.reviewerId, executorId: record.agentId ?? attempt?.agentId,
      summary: typeof record.summary === 'string' ? redactActivityText(record.summary).slice(0,2000) : null,
      checks: record.checks?.map(({id,passed}) => ({ id, passed })) };
  });
}
