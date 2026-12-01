import { assert, digest } from '../core/util.js';
import { contractVersion } from '../core/goal-contract.js';

export function managerTaskRow(task) {
  return { id: task.id, title: task.title, kind: task.kind, status: task.status, agentId: task.agentId ?? null,
    parentId: task.parentId ?? null, dependencies: task.dependencies ?? [], reworks: task.reworks ?? 0,
    coordinationKey: task.coordinationKey ?? null, origin: task.origin ?? null };
}

export function managerTaskContext(store, task) {
  const goal = store.require('goals', task.goalId);
  const collaboration = task.workspace.collaboration, pinned = collaboration.managerIndex;
  assert(pinned.goalId === goal.id && pinned.projectId === goal.projectId && collaboration.taskId === task.id &&
    collaboration.index === '.acms/context.json' && /^[a-f0-9]{64}$/.test(collaboration.files?.['context.json']),
  'COLLABORATION_PROJECT', '负责人任务索引与当前任务的目标、项目或固定文件不符。');
  const tasks = store.tasksForGoal(goal.id).filter(row => row.projectId === goal.projectId && row.status !== 'deleted');
  const byId = new Map(tasks.map(row => [row.id, row]));
  const pendingQuestions = store.pendingInteractions().filter(item => {
    const row = byId.get(item.taskId);
    return row && (!item.goalId || item.goalId === goal.id) &&
      (item.taskGeneration === undefined || item.taskGeneration === row.generation);
  }).map(({ id, taskId, kind, reason, question }) => ({ id, taskId, kind, reason, question }));
  const all = tasks.map(managerTaskRow);
  const current = pinned.goalContractVersion === contractVersion(goal) &&
    pinned.taskGeneration === task.generation && pinned.taskDigest === digest(all);
  const related = new Set([task.id, task.coordinationOf, task.reviewTaskId, ...pendingQuestions.map(item => item.taskId)].filter(Boolean));
  for (const id of related) {
    const row = byId.get(id);
    if (row?.parentId) related.add(row.parentId);
    for (const dependency of row?.dependencies ?? []) related.add(dependency);
  }
  const goalTasks = current ? all.filter(row => related.has(row.id)) : all;
  return { goalTasks, pendingQuestions, goalTaskIndex: { path: collaboration.index, sha256: collaboration.files['context.json'],
    goalId: goal.id, goalContractVersion: pinned.goalContractVersion, mode: current ? 'related' : 'live-full',
    includedTasks: goalTasks.length, omittedTasks: all.length - goalTasks.length } };
}
