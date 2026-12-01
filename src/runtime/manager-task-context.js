import { assert, digest } from '../core/util.js';
import { contractVersion, taskContractVersion } from '../core/goal-contract.js';

export function managerTaskRow(task) {
  return { id: task.id, title: task.title, kind: task.kind, status: task.status, agentId: task.agentId ?? null,
    parentId: task.parentId ?? null, dependencies: task.dependencies ?? [], reworks: task.reworks ?? 0,
    coordinationKey: task.coordinationKey ?? null, origin: task.origin ?? null };
}

export function managerTaskFacts(task) {
  return { ...managerTaskRow(task), description: task.description ?? null, acceptance: task.acceptance ?? null,
    taskGeneration: task.generation ?? task.taskGeneration ?? null, goalContractVersion: taskContractVersion(task),
    blocker: task.blocker ?? null, feedback: task.feedback ?? null, lastAnswer: task.lastAnswer ?? null,
    coordinationOf: task.coordinationOf ?? null, reviewTaskId: task.reviewTaskId ?? null };
}

function managerState(store, goal) {
  const tasks = store.tasksForGoal(goal.id).filter(row => row.projectId === goal.projectId && row.status !== 'deleted');
  const byId = new Map(tasks.map(row => [row.id, row]));
  const pendingQuestions = store.pendingInteractions().filter(item => {
    const row = byId.get(item.taskId);
    return row && (!item.goalId || item.goalId === goal.id) &&
      (item.taskGeneration === undefined || item.taskGeneration === row.generation);
  }).map(({ id, taskId, kind, reason, question }) => ({ id, taskId, kind, reason, question }));
  const all = tasks.map(managerTaskFacts), taskDigest = digest(all);
  return { byId, pendingQuestions, all, taskDigest, version: digest([contractVersion(goal), taskDigest, pendingQuestions]) };
}

export function assertManagerContextCurrent(store, task, version) {
  assert(store.readSnapshot(() => managerState(store, store.require('goals', task.goalId)).version) === version,
    'MANAGER_CONTEXT_STALE', '负责人的目标任务或待答问题已变化，需要用当前材料重新准备本次派发。');
}

export function managerTaskContext(store, task) {
  return store.readSnapshot(() => readManagerTaskContext(store, task));
}

function readManagerTaskContext(store, task) {
  const goal = store.require('goals', task.goalId);
  const collaboration = task.workspace.collaboration, pinned = collaboration.managerIndex;
  const sha256 = collaboration.files?.['context.json'];
  const filename = `task-history-${sha256}.json`;
  assert(pinned.goalId === goal.id && pinned.projectId === goal.projectId && collaboration.taskId === task.id &&
    collaboration.index === '.acms/context.json' && /^[a-f0-9]{64}$/.test(sha256) && collaboration.files[filename] === sha256,
  'COLLABORATION_PROJECT', '负责人任务索引与当前任务的目标、项目或固定文件不符。');
  const { byId, pendingQuestions, all, taskDigest, version } = managerState(store, goal);
  const current = pinned.goalContractVersion === contractVersion(goal) &&
    pinned.taskGeneration === task.generation && pinned.taskDigest === taskDigest;
  const related = new Set([task.id, task.coordinationOf, task.reviewTaskId, ...pendingQuestions.map(item => item.taskId)].filter(Boolean));
  for (const id of related) {
    const row = byId.get(id);
    if (row?.parentId) related.add(row.parentId);
    for (const dependency of row?.dependencies ?? []) related.add(dependency);
  }
  const goalTasks = current ? all.filter(row => related.has(row.id)).map(managerTaskRow) : all;
  return { version, contract: { goalTasks, pendingQuestions, goalTaskIndex: { path: '.acms/' + filename, sha256,
    goalId: goal.id, goalContractVersion: pinned.goalContractVersion, mode: current ? 'related' : 'live-full',
    includedTasks: goalTasks.length, omittedTasks: all.length - goalTasks.length } } };
}
