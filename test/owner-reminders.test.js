import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { OwnerReminders } from '../src/host/owner-reminders.js';
import { Store } from '../src/core/store.js';
import { Company } from '../src/core/domain.js';
import { SYSTEM } from '../src/core/util.js';
import { fixture, until } from './helpers.js';

const all = { decisions: true, completed: true, failures: true };
function receiver({ clicked = true } = {}) {
  return { supported: true, messages: [], links: [],
    async show(message) { this.messages.push(message); return clicked; },
    async open(url) { this.links.push(url); } };
}
function configure(service, categories = all, workbench = 'http://127.0.0.1:9001/') {
  return service.configure({ categories, workbench, revision: service.view().revision });
}
function block(f, task) {
  f.store.transaction(() => f.engine.blockForOwner(task, 'human', 'Private reason', 'Private question'));
  return f.store.list('interactions').find(row => row.taskId === task.id && row.status === 'pending');
}
const web = () => 'http://127.0.0.1:9001';
const linkId = link => new URL(link).searchParams.get('acmsReminder');

test('reminder event subscription follows the enabled categories and is released on shutdown', async t => {
  const f = await fixture(t), service = new OwnerReminders(f.company, { notifier: receiver(), webOrigin: web });
  const listeners = () => f.store.events.listeners('event');
  const original = listeners();
  try {
    service.start();
    assert.deepEqual(listeners(), original);
    configure(service);
    configure(service, { ...all, completed: false });
    assert.deepEqual(listeners(), [...original, service.onEvent]);
    configure(service, { decisions: false, completed: false, failures: false });
    assert.deepEqual(listeners(), original);
    configure(service);
    await service.close();
    assert.deepEqual(listeners(), original);
    const unavailable = new OwnerReminders(f.company, { notifier: { supported: false } });
    unavailable.start();
    assert.deepEqual(listeners(), original);
    await unavailable.close();
  } finally { await service.close(); }
});

for (const fails of [false, true]) test('goal cancellation only notifies when execution cleanup remains unresolved: ' + fails, async t => {
  const f = await fixture(t), notifier = receiver(), task = f.task();
  const service = new OwnerReminders(f.company, { notifier, webOrigin: web });
  const start = f.adapter.start.bind(f.adapter);
  f.adapter.start = async input => {
    const activation = await start(input);
    return { ...activation, async dispose() {
      await activation.dispose();
      if (fails) throw new Error('Local fixture cleanup could not be confirmed');
    } };
  };
  f.adapter.delay = 30000;
  service.start(); configure(service);
  try {
    await f.start();
    await until(() => f.adapter.calls.length === 1);
    f.command('goal.cancel', { id: task.goalId });
    await until(() => !f.engine.live.size);
    await service.working;
    assert.equal(f.store.require('tasks', task.id).status, fails ? 'reconciling' : 'cancelled');
    assert.equal(notifier.messages.length, fails ? 1 : 0);
    if (fails) assert.equal(service.target(linkId(notifier.links[0])).target.taskId, task.id);
  } finally { await service.close(); }
});

test('closed panel notifications follow current port and business identity across replay, scope and SQLite restart', async t => {
  const f = await fixture(t), notifier = receiver();
  const old = f.task();
  block(f, old);
  const one = f.task(), two = f.task(), service = new OwnerReminders(f.company, { notifier, webOrigin: web });
  service.start(); configure(service);
  assert.equal(service.view().categories.decisions, true);
  const original = block(f, one);
  block(f, two);
  await service.working;
  assert.equal(notifier.messages.length, 2);
  assert.doesNotMatch(notifier.messages.join(''), /Private|task_|goal_/);
  assert.deepEqual(notifier.links.map(url => service.target(linkId(url)).target.taskId), [one.id, two.id]);
  assert.ok(notifier.links.every(link => new URL(link).origin === web() && !link.includes(one.id)));
  f.store.transaction(() => {
    f.store.event('task.blocked', one.id, { interactionId: original.id }, SYSTEM);
    f.store.put('ownerReminderSettings', { id: 'cursor', seq: 0 });
  });
  await service.working;
  assert.equal(notifier.messages.length, 2);
  const another = await fixture(t);
  assert.equal(new OwnerReminders(another.company).target(linkId(notifier.links[0])), null);
  await service.close();
  const pending = f.task();
  block(f, pending);  // committed while the notification service is offline
  const db = new Store(path.join(f.dataDir, 'company.db'));
  const resumed = new OwnerReminders(new Company(db), { notifier, webOrigin: () => 'http://127.0.0.1:9012' });
  try {
    resumed.start(); await resumed.working;
    assert.equal(notifier.messages.length, 3);
    assert.equal(new URL(notifier.links[2]).port, '9012');
    assert.equal(resumed.target(linkId(notifier.links[2])).target.taskId, pending.id);
    const id = linkId(notifier.links[0]); assert.equal(resumed.pending(false), id);
    resumed.acknowledge(id); assert.notEqual(resumed.pending(false), id);
    assert.equal(resumed.pending(), null);
  } finally { await resumed.close(); db.close(); }
  assert.equal(f.adapter.calls.length, 0);
});

test('turning off one category preserves an active click in another, while disabling that category cancels it', async t => {
  const f = await fixture(t), notifier = receiver(), pending = [];
  notifier.show = (message, signal) => new Promise(resolve => {
    pending.push({ message, signal, resolve }); signal.addEventListener('abort', () => resolve(false), { once: true });
  });
  const service = new OwnerReminders(f.company, { notifier }); t.after(() => service.close());
  service.start(); configure(service, all, 'desktop');
  const task = f.task();
  block(f, task);
  await until(() => pending.length === 1);
  configure(service, { ...all, completed: false }, 'desktop');
  assert.equal(pending[0].signal.aborted, false);
  pending[0].resolve(true);
  await service.working;
  assert.deepEqual(notifier.links, ['dsh://open']);
  const clicked = await service.watch();
  assert.deepEqual(service.target(clicked).target, { goalId: f.goal.id, taskId: task.id });
  service.acknowledge(clicked);
  const other = f.task();
  block(f, other);
  await until(() => pending.length === 2);
  configure(service, { ...all, decisions: false }, 'desktop');
  await service.working;
  assert.equal(pending[1].signal.aborted, true);
  assert.equal(notifier.links.length, 1);
  assert.equal(service.pending(), null);
});

test('owner decisions use current plan, bill and CI versions, and only terminal failures require action', async t => {
  const f = await fixture(t), notifier = receiver();
  const service = new OwnerReminders(f.company, { notifier, webOrigin: web }); t.after(() => service.close());
  service.start(); configure(service);
  const planTask = f.task(), failedTask = f.task(), retry = f.task();
  f.store.transaction(() => {
    f.store.put('plans', { id: 'proposal', goalId: f.goal.id, taskId: planTask.id, generation: 1, approvalStatus: 'pending' });
    f.store.put('tasks', { ...planTask, status: 'blocked', blocker: { planId: 'proposal', awaitingPlanningBill: 'bill' } });
    f.store.event('plan.approval.proposed', planTask.id, { planId: 'proposal' }, SYSTEM);
    f.store.put('goalCostBudgets', { id: f.goal.id, bestEffortAttempt: { id: 'bill', status: 'awaiting-receipt' } });
    f.store.event('goal.cost_budget.awaiting_receipt', f.goal.id, { attemptId: 'bill' }, SYSTEM);
    const gh = { number: 12, version: 'v1', head: 'current' };
    f.store.put('goals', { ...f.goal, githubFailure: gh });
    f.store.event('goal.github.check_failed', f.goal.id, { ...gh, head: 'obsolete' }, SYSTEM);
    f.store.event('goal.github.check_failed', f.goal.id, gh, SYSTEM);
    for (const [task, id, status] of [[failedTask,'terminal','reconciling'],[retry,'automatic','ready']]) {
      f.store.put('tasks', { ...task, status, activeAttemptId: id });
      f.store.put('attempts', { id, taskId: task.id, taskGeneration: task.generation });
      f.store.event('attempt.failed', id, { taskId: task.id, retry: status === 'ready' }, SYSTEM, { goalId: f.goal.id });
    }
  });
  await service.working;
  assert.deepEqual(notifier.messages.map(text => /费用|检查|停止/.exec(text)?.[0]), ['费用','检查','停止']);
  assert.equal(service.target(linkId(notifier.links[2])).target.taskId, failedTask.id);
  f.store.transaction(() => {
    f.store.put('tasks', { ...f.store.require('tasks', planTask.id), blocker: { planId: 'proposal' } });
    f.store.event('plan.approval.required', planTask.id, { planId: 'proposal' }, SYSTEM);
    const goal = f.store.require('goals', f.goal.id);
    f.store.put('goals', { ...goal, status: 'succeeded', completedDeliveryHash: 'accepted', completedContractVersion: 1 });
    for (let i = 0; i < 2; i++) f.store.event('goal.succeeded', goal.id, { deliveryHash: 'accepted', contractVersion: 1 }, SYSTEM);
  });
  await service.working;
  assert.deepEqual(notifier.messages.slice(3).map(text => /计划|完成/.exec(text)?.[0]), ['计划','完成']);
  assert.throws(() => configure(service, all, 'https://example.invalid/'));
  assert.throws(() => configure(service, all, 'http://127.0.0.1:9100/'));
  assert.throws(() => configure(service, all, 'http://127.0.0.1:9001/?token=private'));
  assert.equal(f.adapter.calls.length, 0);
});
