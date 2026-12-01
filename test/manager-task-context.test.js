import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { digest, OWNER } from '../src/core/util.js';
import { fixture, until } from './helpers.js';

async function managerRun(t, mode) {
  const f = await fixture(t, async () => ({ outcome: 'blocked', kind: 'human', reason: 'Ready for owner decision', question: 'Proceed?' }));
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-15T00:00:00Z') });
  const base = f.task({ agentId: 'manager' });
  f.command('task.edit', { id: base.id, patch: { description: 'Latest owner instruction for this coordination' } });
  const createRow = (id, fields = {}) => f.store.put('tasks', { ...base, id, kind: 'work', agentId: 'worker', title: id,
    status: 'paused', ...fields });
  const other = f.command('goal.create', { projectId: f.project.id, title: 'Separate goal', description: 'Separate scope', acceptance: 'Separate evidence', plan: false });
  f.store.transaction(() => {
    f.store.put('goals', { ...f.store.require('goals', f.goal.id), constraints: ['Use fixture inputs only'] });
    createRow('source-parent');
    createRow('source-input');
    createRow('coordination-source', { parentId: 'source-parent', dependencies: ['source-input'], status: 'blocked',
      blocker: { kind: 'technical', reason: 'Awaiting coordination' }, feedback: 'Keep this feedback' });
    createRow('task-parent');
    createRow('open-question');
    createRow('foreign-task', { goalId: other.id, title: 'Private other goal' });
    for (let i = 0; i < 48; i++) createRow('history-' + i, { title: '已结束的独立工作 ' + i + ' 记录'.repeat(20), status: 'succeeded',
      coordinationKey: 'archived-' + i, reworks: 1, origin: { kind: 'manager-plan', basis: '历史计划' } });
    f.store.put('tasks', { ...f.store.require('tasks', base.id), kind: 'coordination', parentId: 'task-parent',
      coordinationOf: 'coordination-source', feedback: 'Recheck current decision' });
    for (const [id, goalId] of [['pending', f.goal.id], ['wrong-scope', other.id]]) {
      f.store.put('interactions', { id, kind: 'human', taskId: 'open-question', goalId,
        status: 'pending', taskGeneration: base.generation, reason: 'Waiting on owner', question: id + ' decision' });
    }
    f.store.event('coordination.decided', base.id, { decision: { basis: 'Current delivery decision' } }, OWNER);
  });
  const prepare = f.workspaces.prepare.bind(f.workspaces);
  let prior;
  if (mode === 'prior-contract') {
    const task = f.store.require('tasks', base.id);
    prior = await prepare(task, { id: 'old-manager-attempt', taskGeneration: task.generation });
    f.store.transaction(() => {
      f.store.put('goals', { ...f.store.require('goals', f.goal.id), contractVersion: 2, acceptance: 'Deliver according to version two' });
      f.store.put('tasks', { ...task, goalContractVersion: 2 });
    });
  }
  if (mode === 'wrong-goal') prior = await prepare({ ...f.store.require('tasks', base.id), goalId: other.id },
    { id: 'other-goal-attempt', taskGeneration: base.generation });
  f.workspaces.prepare = async (...args) => {
    if (prior) return prior;
    const workspace = await prepare(...args);
    if (mode === 'legacy-full') {
      const { managerIndex, ...legacy } = workspace.collaboration;
      return { ...workspace, collaboration: legacy };
    }
    if (mode === 'changed') f.store.transaction(() => createRow('history-47', { title: 'Changed after the snapshot' }));
    if (mode === 'parent-edited') f.command('task.edit', { id: 'source-parent',
      expectedRevision: f.store.require('tasks', 'source-parent').revision,
      patch: { acceptance: 'New acceptance after workspace preparation' } });
    if (mode === 'tampered') await writeFile(path.join(workspace.path, '.acms', 'context.json'), '{}');
    return workspace;
  };
  let added;
  if (['late-change', 'foreign-change'].includes(mode)) {
    const start = f.adapter.start.bind(f.adapter);
    f.adapter.start = async input => {
      await Promise.resolve();
      if (!added) {
        const goalId = mode === 'late-change' ? f.goal.id : other.id;
        added = f.task({ title: 'Task added during adapter setup', goalId });
        f.command('task.pause', { id: added.id });
      }
      f.store.transaction(() => f.store.event('attempt.progress', input.attempt.id, { taskId: base.id }, OWNER));
      input.assertCurrent();
      return start(input);
    };
  }
  f.engine.kick = () => {};
  await f.start();
  await f.engine.tick();
  await until(() => !f.engine.live.size);
  if (mode === 'late-change') {
    assert.equal(f.adapter.calls.length, 0, 'the outdated request stopped before model start');
    await f.engine.tick();
    await until(() => !f.engine.live.size);
  }
  assert.ok(f.store.list('attempts').length, 'manager dispatch reached a terminal attempt');
  return { f, base, added, input: f.adapter.calls[0] };
}

test('manager coordination reads omitted tasks by verified goal snapshot and retains its current instructions', async t => {
  let fullBytes;
  await t.test('legacy full index', async t => {
    const { f, input } = await managerRun(t, 'legacy-full');
    assert.equal(f.adapter.calls.length, 1);
    const contract = JSON.parse(input.prompt.split('CONTRACT:\n')[1]);
    assert.equal(contract.goalTasks.length, 54);
    fullBytes = Buffer.byteLength(input.prompt);
  });
  await t.test('related index', async t => {
    const { f, base, input } = await managerRun(t, 'related');
    assert.equal(f.adapter.calls.length, 1);
    const contract = JSON.parse(input.prompt.split('CONTRACT:\n')[1]);
    assert.deepEqual(new Set(contract.goalTasks.map(row => row.id)), new Set([base.id, 'task-parent', 'coordination-source',
      'source-parent', 'source-input', 'open-question']));
    assert.equal(contract.coordination.sourceFeedback, 'Keep this feedback');
    assert.equal(contract.task.description, 'Latest owner instruction for this coordination');
    assert.equal(contract.changeNotifications[0].changes[0].after, contract.task.description);
    assert.ok(contract.role.grants.includes('task.create'));
    assert.deepEqual(contract.goalConstraints, ['Use fixture inputs only']);
    assert.equal(contract.decisionLog.at(-1).decision.basis, 'Current delivery decision');
    assert.deepEqual(contract.pendingQuestions.map(item => item.id), ['pending']);
    assert.equal(contract.goalTaskIndex.omittedTasks, 48);
    const bytes = await readFile(path.join(input.task.workspace.path, contract.goalTaskIndex.path));
    assert.equal(digest(bytes.toString('utf8')), contract.goalTaskIndex.sha256);
    const snapshot = JSON.parse(bytes);
    assert.deepEqual(snapshot.goals.map(row => row.id), [f.goal.id]);
    assert.equal(snapshot.tasks.some(row => row.id === 'foreign-task'), false);
    assert.deepEqual(snapshot.interactions.map(item => item.id), ['pending']);
    assert.equal(snapshot.tasks.find(row => row.id === 'history-47').coordinationKey, 'archived-47');
    const receipt = f.store.require('attempts', input.attempt.id).managerContext;
    assert.deepEqual(receipt, { ...contract.goalTaskIndex, promptUtf8Bytes: Buffer.byteLength(input.prompt) });
    assert.ok(receipt.promptUtf8Bytes < fullBytes / 2);
    t.diagnostic(`Full and related prompts used ${fullBytes} and ${receipt.promptUtf8Bytes} UTF-8 bytes. Each made one simulated dispatch and zero provider calls.`);
  });
});

test('a task changed after snapshot preparation is present in the live manager prompt', async t => {
  const { input } = await managerRun(t, 'changed');
  const contract = JSON.parse(input.prompt.split('CONTRACT:\n')[1]);
  assert.equal(contract.goalTaskIndex.mode, 'live-full');
  assert.equal(contract.goalTaskIndex.omittedTasks, 0);
  assert.equal(contract.goalTasks.find(row => row.id === 'history-47').title, 'Changed after the snapshot');
});

test('an owner edit to a coordination ancestor after preparation supplies the new acceptance and generation', async t => {
  const { f, input } = await managerRun(t, 'parent-edited');
  const contract = JSON.parse(input.prompt.split('CONTRACT:\n')[1]);
  const latest = contract.goalTasks.find(row => row.id === 'source-parent');
  assert.equal(latest.acceptance, 'New acceptance after workspace preparation');
  assert.equal(latest.taskGeneration, f.store.require('tasks', latest.id).generation);
  const snapshot = JSON.parse(await readFile(path.join(input.task.workspace.path, contract.goalTaskIndex.path), 'utf8'));
  assert.notEqual(snapshot.tasks.find(row => row.id === latest.id).acceptance, latest.acceptance);
  assert.equal(contract.goalTaskIndex.mode, 'live-full');
  assert.equal(f.adapter.calls.length, 1);
});

test('a new goal task during adapter setup refreshes once and both attempts retain their exact snapshots', async t => {
  const { f, base, added } = await managerRun(t, 'late-change');
  const attempts = f.store.list('attempts').filter(row => row.taskId === base.id);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].preflightOnly, true);
  assert.equal(attempts[0].cleanupPending, false);
  assert.equal(f.adapter.calls.length, 1);
  assert.equal(f.store.page().entries.filter(row => row.type === 'attempt.manager_context.recheck').length, 1);
  assert.equal(attempts[0].workspace.path, attempts[1].workspace.path);
  assert.notEqual(attempts[0].managerContext.path, attempts[1].managerContext.path);
  for (const [i, attempt] of attempts.entries()) {
    const index = attempt.managerContext;
    const text = await readFile(path.join(attempt.workspace.path, index.path), 'utf8');
    assert.equal(digest(text), index.sha256);
    const rows = JSON.parse(text).tasks;
    assert.equal(rows.length, 54 + i);
    assert.equal(rows.some(row => row.id === added.id), i === 1);
  }
});

test('progress and another goal changing during manager dispatch do not repeat preparation', async t => {
  const { f, base, added, input } = await managerRun(t, 'foreign-change');
  assert.equal(f.adapter.calls.length, 1);
  assert.equal(f.store.list('attempts').filter(row => row.taskId === base.id).length, 1);
  const index = JSON.parse(input.prompt.split('CONTRACT:\n')[1]).goalTaskIndex;
  const snapshot = JSON.parse(await readFile(path.join(input.task.workspace.path, index.path), 'utf8'));
  assert.equal(snapshot.tasks.some(row => row.id === added.id), false);
});

test('a retained snapshot from an old contract yields the full live manager index and current acceptance', async t => {
  const { input } = await managerRun(t, 'prior-contract');
  const contract = JSON.parse(input.prompt.split('CONTRACT:\n')[1]);
  const index = contract.goalTaskIndex;
  assert.equal(index.mode, 'live-full');
  assert.equal(index.omittedTasks, 0);
  assert.equal(JSON.parse(await readFile(path.join(input.task.workspace.path, index.path), 'utf8')).goals[0].contractVersion, 1);
  assert.equal(index.goalContractVersion, 1);
  assert.equal(contract.goal.contractVersion, 2);
  assert.equal(contract.goal.acceptance, 'Deliver according to version two');
  assert.equal(contract.changeNotifications[0].changes[0].after, contract.task.description);
});

test('planning receives a verified task index and its own current grant set', async t => {
  const f = await fixture(t);
  const goal = f.command('goal.create', { projectId: f.project.id, title: 'Plan objective', description: 'Plan scope', acceptance: 'Plan accepted' });
  await f.start();
  await until(() => f.adapter.calls.some(input => input.task.goalId === goal.id && input.task.kind === 'plan'));
  const input = f.adapter.calls.find(item => item.task.goalId === goal.id && item.task.kind === 'plan');
  const contract = JSON.parse(input.prompt.split('CONTRACT:\n')[1]);
  assert.equal(contract.goalTaskIndex.goalId, goal.id);
  assert.equal(contract.goalTaskIndex.mode, 'related');
  assert.equal(contract.goalTasks[0].id, input.task.id);
  assert.ok(contract.role.grants.includes('task.create'));
});

test('changed manager snapshot bytes prevent dispatch', async t => {
  const { f } = await managerRun(t, 'tampered');
  assert.equal(f.adapter.calls.length, 0);
  assert.match(f.store.list('attempts')[0].summary, /固定协作上下文/);
});

test('a valid snapshot for another goal cannot serve as the manager index', async t => {
  const { f } = await managerRun(t, 'wrong-goal');
  assert.equal(f.adapter.calls.length, 0);
  assert.match(f.store.list('attempts')[0].summary, /负责人任务索引/);
});
