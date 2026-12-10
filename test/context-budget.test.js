import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { DshAdapter } from '../src/adapters/dsh.js';
import { PairedRuntimes } from '../src/adapters/paired.js';
import { defaultSimulation } from '../src/adapters/simulated.js';
import { digest, OWNER } from '../src/core/util.js';
import { fixture, taskWaitDiagnostics, until } from './helpers.js';

const constraint = { key: 'source', text: 'Only use the owner-approved ledger and preserve exact totals.' };
const createGoal = (f, extra = {}) => f.store.transaction(() => f.company.createGoalRecord({ projectId: f.project.id, templateId: f.template.id,
  title: 'Verify transfer totals', description: 'Coordinate current evidence', acceptance: 'Keep the total and original artifacts',
  plan: false, ...extra }, OWNER, { constraints: [constraint] }));
const waitTask = (f, task, state) => until(() => f.store.require('tasks', task.id).status === state && !f.engine.live.size,
  undefined, taskWaitDiagnostics(f, task.id));

test('a long manager history fits the owner prompt budget with verified on-demand decisions and unchanged current grants', async t => {
  async function run(limit, retention = 'adaptive') {
    const f = await fixture(t);
    const goal = createGoal(f);
    const work = f.task({ goalId: goal.id, agentId: 'manager', title: 'Check the ledger', contextBudgetKiB: limit,
      contextRetention: retention });
    f.store.transaction(() => {
      for (let i = 0; i < 20; i++) f.store.event('coordination.decided', work.id,
        { decision: { basis: 'Historical decision ' + i + '. ' + 'Compare documentation. '.repeat(55) } }, OWNER);
    });
    await f.start();
    await waitTask(f, work, 'succeeded');
    const [input] = f.adapter.calls;
    const receipt = f.store.require('attempts', input.attempt.id).promptContext;
    const text = input.prompt, contract = JSON.parse(text.split('CONTRACT:\n')[1]);
    assert.equal(receipt.submittedBytes, Buffer.byteLength(text));
    assert.deepEqual(contract.goal.constraints, [constraint]);
    assert.ok(contract.role.grants.includes('task.create'));
    assert.equal(contract.task.acceptance, work.acceptance);
    assert.equal(f.adapter.calls.length, 1);
    assert.equal(receipt.retention, retention);
    if (limit || retention === 'references') {
      if (limit) assert.ok(receipt.submittedBytes <= limit * 1024);
      assert.equal(contract.decisionLog.length, 2);
      assert.match(contract.decisionLog.at(-1).decision.basis, /Historical decision 19/);
      assert.equal(receipt.omitted.decisionLog, 18);
      const archived = await readFile(path.join(input.task.workspace.path, receipt.materials.path), 'utf8');
      assert.equal(digest(archived), receipt.materials.sha256);
      assert.equal(JSON.parse(archived).sections.decisionLog.length, 20);
    } else assert.equal(contract.decisionLog.length, 20);
    return receipt.submittedBytes;
  }
  const before = await run(0), after = await run(16);
  assert.ok(await run(0, 'references') < before / 2);
  assert.ok(after < before / 2);
  t.diagnostic(JSON.stringify({ unboundedBytes: before, boundedBytes: after, dispatches: [1, 1], providerCalls: 0 }));
});

test('an impossible budget holds one attempt; raising the limit preserves the current contract including at final review', async t => {
  const f = await fixture(t, defaultSimulation);
  const goal = createGoal(f);
  const task = f.task({ goalId: goal.id, contextBudgetKiB: 1 });
  await f.start();
  await waitTask(f, task, 'blocked');
  const attempt = f.store.list('attempts').find(row => row.taskId === task.id);
  assert.equal(attempt.preflightOnly, true);
  assert.ok(attempt.promptContext.preparedBytes > 1024);
  assert.equal(attempt.promptContext.submittedBytes, undefined);
  assert.equal(f.store.require('tasks', task.id).blocker.kind, 'context-budget');
  await f.engine.tick();
  assert.equal(f.adapter.calls.length, 0);
  const current = f.command('task.edit', { id: task.id, patch: { contextBudgetKiB: 40, acceptance: 'Use the current source version only.' } });
  await waitTask(f, current, 'succeeded');
  const review = f.command('review.request', { goalId: goal.id });
  await waitTask(f, review, 'succeeded');
  const reviewed = JSON.parse(f.adapter.calls.find(input => input.task.id === review.id).prompt.split('CONTRACT:\n')[1]);
  assert.deepEqual(reviewed.goal.constraints, [constraint]);
  assert.equal(reviewed.review.targets[0].acceptance, current.acceptance);
  assert.equal(reviewed.role.grants.includes('task.create'), false);
});

test('oversize Codex fallback releases a best-effort reservation only with a confirmed undispatched receipt', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t);
  const goal = createGoal(f, { costLimitUsd: '0.000010', bestEffortEstimateUsd: '0.000002' });
  const log = path.join(f.root, 'protocol.jsonl');
  const model = { id: 'paired:budget-fixture', name: 'Offline peer', model: 'fixture-model', runtime: 'codex-app-server',
    persistent: true, reasoningEffort: 'high', command: process.execPath,
    args: [fileURLToPath(new URL('./fixtures/task-continuation-runtime.mjs', import.meta.url)), 'app-server', log, 'no-history'] };
  f.store.put('externalModels', model);
  f.command('policy.update', { patch: { contextBudgetKiB: 32, contextBudgetsByProvider: [
    { provider: model.id, limitKiB: 1, retention: 'references' },
  ] } });
  const task = f.task({ goalId: goal.id, contextBudgetKiB: 24 });
  f.engine.adapter = new DshAdapter({ get: () => null, subagents: { providers: new Map() } }, f.company, f.dataDir,
    { paired: new PairedRuntimes(f.company, f.dataDir) });
  await f.start();
  await waitTask(f, task, 'blocked');
  const saved = f.store.list('attempts').find(a => a.execution);
  assert.equal(f.store.require('tasks', task.id).blocker.kind, 'context-budget');
  const fact = await f.engine.adapter.reconcile(saved);
  assert.equal(fact.undispatchedRunKey, saved.execution.runKey);
  assert.equal(fact.cleanupConfirmed, true);
  assert.deepEqual(saved.promptContext.limitsKiB, { company: 32, task: 24, provider: 1 });
  assert.equal(saved.promptContext.retention, 'references');
  assert.ok(saved.promptContext.preparedBytes > saved.promptContext.limitBytes);
  assert.equal(saved.promptContext.submittedBytes, undefined);
  assert.equal(f.store.require('goalCostBudgets', goal.id).reservedMicros, '0');
  assert.doesNotMatch(await readFile(log, 'utf8'), /turn\/start/);
});
