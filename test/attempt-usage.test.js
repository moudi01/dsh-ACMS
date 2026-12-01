import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol';
import { DshAdapter } from '../src/adapters/dsh.js';
import { PairedRuntimes } from '../src/adapters/paired.js';
import { defaultSimulation } from '../src/adapters/simulated.js';
import { createRoutes } from '../src/host/http.js';
import { Company } from '../src/core/domain.js';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/runtime/engine.js';
import { WorkspaceManager } from '../src/runtime/workspaces.js';
import { executionIdentity, ExecutionReceipt, readExecution } from '../src/runtime/execution-receipt.js';
import { withAttemptUsage } from '../src/runtime/attempt-usage.js';
import { captureCodexUsageRate } from '../src/runtime/codex-usage-cost.js';
import { startOwnedProcess } from '../src/runtime/owned-process.js';
import { fixture, taskWaitDiagnostics, until } from './helpers.js';

const runner = fileURLToPath(new URL('./fixtures/recovery-runtime.mjs', import.meta.url));
async function view(f, params, status = 200, pathname = '/api/acms/usage') {
  const route = createRoutes(f).find(route => route.path === pathname);
  const response = await route.fetch(new Request(`http://127.0.0.1${pathname}?${new URLSearchParams(params)}`));
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}

const summary = (f, params, status) => view(f, params, status, '/api/acms/usage/summary');

const priceRow = { provider: 'paired:metering-fixture', model: 'protocol-fixture', modelProvider: 'fixture-channel', serviceTier: null,
  uncachedInputMicros: '3', cachedInputMicros: '1', outputMicros: '5' };
const priceSheet = { schema: 'acms-codex-usage-rates/1', unit: 'USD-micros-per-million-tokens', source: 'Owner fixture',
  version: 'v1', effectiveFrom: '2026-01-01T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z', routes: [priceRow] };

for (const protocol of ['runner', 'codex-app-server']) {
  for (const cutoff of ['before-start', 'before-request', 'after-acceptance', ...(protocol === 'codex-app-server' ? ['after-price-write'] : [])]) {
    test(`${protocol} reaching its runtime cap ${cutoff} preserves owner notification and usage evidence`, { skip: process.platform !== 'win32' }, async t => {
      const f = await fixture(t), calls = path.join(f.root, 'model-requests.jsonl');
      f.command('policy.update', { patch: { maxGoalRuntimeMs: 1000 } });
      const model = { id: 'paired:dispatch-fixture', name: 'Dispatch fixture', model: 'fixture-model', reasoningEffort: 'high',
        runtime: protocol, persistent: false, command: process.execPath, args: [runner, protocol, calls, 'complete'] };
      f.store.transaction(() => f.store.put('externalModels', model));
      const task = f.task();
      f.command('task.edit', { id: task.id, patch: { title: 'Owner updated task' } });
      const [notice] = f.store.list('notifications');
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      f.engine.kick = () => {}; // Run the next scheduler tick only at the chosen dispatch boundary.
      let retry = false;
      if (cutoff === 'after-price-write') {
        await writeFile(path.join(f.dataDir, 'codex-usage-rates.json'), JSON.stringify({ ...priceSheet,
          routes: [{ ...priceRow, provider: model.id, model: model.model }] }));
        const update = ExecutionReceipt.prototype.update;
        t.mock.method(ExecutionReceipt.prototype, 'update', function(fields) {
          update.call(this, fields);
          if (fields.usageRate && !retry) t.mock.timers.tick(1000);
        });
      }
      const accepted = cutoff === 'after-acceptance';
      const paired = new PairedRuntimes(f.company, f.dataDir, { ownedProcess: async (spec, options) => {
        if (!retry && cutoff === 'before-start') t.mock.timers.tick(1000);
        const argv = !retry && accepted ? [...spec.argv.slice(0, -1), 'hold'] : spec.argv;
        const child = await startOwnedProcess({ ...spec, argv }, options);
        if (!retry && cutoff === 'before-request') t.mock.timers.tick(1000);
        return child;
      } });
      const adapter = new DshAdapter({ get: () => null, subagents: { providers: new Map() } }, f.company, f.dataDir, { paired });
      const prompts = [];
      f.engine.adapter = { reconcile: attempt => adapter.reconcile(attempt), start: input => {
        prompts.push(input.prompt);
        return adapter.start(input);
      } };
      await f.start();
      await f.engine.tick();
      if (accepted) {
        await until(() => f.store.require('notifications', notice.id).status === 'delivered');
        await until(() => readFile(calls, 'utf8').then(Boolean, () => false));
        t.mock.timers.tick(1000);
        await f.engine.tick();
      }
      await until(() => !f.engine.live.size);
      const [attempt] = f.store.list('attempts');
      assert.equal(f.store.require('tasks', task.id).blocker?.kind, 'budget');
      assert.equal(attempt.status, 'interrupted');
      assert.equal(attempt.cleanupPending, false);
      assert.equal(paired.running.size, 0);
      assert.equal((await view(f, { taskId: task.id })).attempts[0].state, accepted ? 'unknown' : 'not-executed');
      assert.equal(f.store.require('notifications', notice.id).status, accepted ? 'delivered' : 'pending');
      if (!accepted) await assert.rejects(readFile(calls), { code: 'ENOENT' });
      const goal = f.store.require('goals', f.goal.id);
      f.command('goal.runtime.extend', { id: goal.id, expectedRevision: goal.revision, additionalRuntimeMs: 1000 });
      retry = true;
      await f.engine.tick();
      await until(() => !f.engine.live.size);
      const attempts = f.store.list('attempts');
      assert.equal(attempts[1].status, 'completed');
      assert.equal(prompts[1].includes(notice.id), !accepted);
      assert.equal(f.store.require('notifications', notice.id).attemptId, attempts[accepted ? 0 : 1].id);
      assert.equal(f.store.page().entries.filter(row => row.type === 'notifications.delivered').length, 1);
      assert.equal((await readFile(calls, 'utf8')).trim().split('\n').length, accepted ? 2 : 1);
    });
  }
}

test('full usage summaries cover retained attempts independently of page, route group, and other goals', async t => {
  const f = await fixture(t), a = f.task(), b = f.task();
  const other = f.command('goal.create', { projectId: f.project.id, title: 'Other goal', description: 'Separate scope', acceptance: 'Independent', plan: false });
  const outside = f.task({ goalId: other.id });
  const huge = Number.MAX_SAFE_INTEGER;
  const saved = { taskId: a.id, goalId: f.goal.id, kind: 'work', status: 'completed', provider: 'paired:chosen', llmProvider: 'observed-channel',
    model: 'chosen-model', reasoningEffort: 'high', startedAt: '2026-11-20T07:59:59+08:00',
    selection: { binding: { provider: 'requested', model: 'requested-model', reasoningEffort: 'low' }, chosen: { provider: 'paired:chosen' } } };
  const receipt = n => ({ source: 'codex-app-server', threadId: 'fixture', turnId: 'fixture-turn', finishedAt: '2026-11-20T00:01:00Z',
    counts: { inputTokens: null, cachedInputTokens: 0, cacheWriteInputTokens: null, outputTokens: null, reasoningOutputTokens: null, totalTokens: n } });
  f.store.transaction(() => {
    f.store.put('attempts', { ...saved, id: 'attempt_zero', taskId: b.id, reasoningEffort: 'low',
      startedAt: '2026-11-20T08:30:00+08:00', meteredUsage: receipt(0) });
    f.store.put('attempts', { ...saved, id: 'attempt_preflight', taskId: b.id, status: 'failed', preflightOnly: true,
      startedAt: '2026-11-20T10:00:00Z' });
    for (let index = 0; index < 33; index++) f.store.put('attempts', {
      ...saved, id: `attempt_counted_${index}`, meteredUsage: receipt(huge),
    });
    f.store.put('attempts', { ...saved, id: 'attempt_reserved', status: 'running', startedAt: '2026-11-20T00:15:00Z',
      childId: 'attempt_reserved', execution: { runtime: 'codex-app-server' } });
    f.store.put('attempts', { ...saved, id: 'attempt_legacy', startedAt: '2026-11-20',
      provider: 'auto', model: 'unverified', progress: { tokenUsage: { totalTokens: 999999 } } });
    f.store.put('attempts', { ...saved, id: 'attempt_other_goal', goalId: other.id, taskId: outside.id, meteredUsage: receipt(1000) });
  });
  const aggregate = await summary(f, { goalId: f.goal.id, limit: 1 });
  const amount = (33n * BigInt(huge)).toString();
  assert.deepEqual(aggregate.coverage, { reported: 34, pending: 1, unknown: 1, 'not-executed': 1 });
  assert.deepEqual(aggregate.estimatedCost, { currency: 'USD', estimated: 0, unknown: 35, subtotalPicoUsd: null });
  assert.deepEqual(aggregate.summary.totalTokens, { reported: 34, subtotal: amount });
  assert.deepEqual(aggregate.summary.inputTokens, { reported: 0, subtotal: null });
  assert.deepEqual(aggregate.summary.cachedInputTokens, { reported: 34, subtotal: '0' });
  assert.equal(aggregate.groups.length, 1);
  assert.equal(aggregate.attemptPage, undefined);
  const second = await summary(f, { goalId: f.goal.id, limit: 1, after: aggregate.nextAfter });
  assert.deepEqual(second.summary, aggregate.summary);
  assert.deepEqual(second.coverage, aggregate.coverage);
  const knownGroups = [...aggregate.groups, ...second.groups];
  const high = knownGroups.find(group => group.reasoningEffort === 'high');
  const low = knownGroups.find(group => group.reasoningEffort === 'low');
  assert.deepEqual(['provider', 'llmProvider', 'model'].map(key => high[key]), ['paired:chosen', 'observed-channel', 'chosen-model']);
  assert.equal(high.coverage.reported, 33);
  assert.equal(high.coverage.pending, 0);
  assert.deepEqual(low.summary.totalTokens, { reported: 1, subtotal: '0' });
  const missing = await summary(f, { goalId: f.goal.id, limit: 1, after: second.nextAfter });
  assert.equal(missing.groups[0].provider, null);
  assert.deepEqual(missing.groups[0].coverage, { reported: 0, pending: 1, unknown: 1, 'not-executed': 1 });
  assert.equal(missing.groups[0].summary.totalTokens.subtotal, null);
  assert.equal(missing.nextAfter, null);
  const task = await summary(f, { taskId: b.id });
  assert.equal(task.scope, 'task');
  assert.deepEqual(task.summary.totalTokens, { reported: 1, subtotal: '0' });
  assert.equal(task.coverage['not-executed'], 1);
  assert.equal((await summary(f, { goalId: other.id })).summary.totalTokens.subtotal, '1000');

  const date = await summary(f, { goalId: f.goal.id, groupBy: 'date', limit: 2 });
  assert.equal(date.dateBasis, 'started-at-utc');
  assert.deepEqual(date.groups.map(({ dateUtc }) => dateUtc), ['2026-11-20', '2026-11-19']);
  assert.deepEqual(date.groups[0].coverage, { reported: 1, pending: 1, unknown: 0, 'not-executed': 1 });
  assert.equal(date.groups[1].summary.totalTokens.subtotal, amount);
  const undated = await summary(f, { goalId: f.goal.id, groupBy: 'date', limit: 2, after: date.nextAfter });
  assert.equal(undated.groups[0].dateUtc, null);
  assert.equal(undated.groups[0].coverage.unknown, 1);

  const priorView = await view(f, { goalId: f.goal.id });
  assert.equal(priorView.attempts.length, 30);
  assert.equal(priorView.coverage.reported, 28);
  assert(priorView.nextBefore);
  const combined = await summary(f, { goalId: f.goal.id, attemptBefore: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(combined.attemptPage, priorView);
  const older = await summary(f, { goalId: f.goal.id, attemptBefore: combined.attemptPage.nextBefore });
  assert.deepEqual(older.attemptPage, await view(f, { goalId: f.goal.id, before: priorView.nextBefore }));
  assert.deepEqual(older.summary, aggregate.summary);
  assert.equal((await summary(f, { goalId: f.goal.id, groupBy: 'unknown' }, 400)).error.code, 'INVALID_INPUT');
  assert.equal((await summary(f, { taskId: b.id, limit: 101 }, 400)).error.code, 'INVALID_INPUT');
  assert.equal((await summary(f, { taskId: b.id, attemptBefore: 0 }, 400)).error.code, 'INVALID_INPUT');
  assert.equal((await summary(f, { taskId: b.id, groupBy: 'date', after: aggregate.nextAfter }, 400)).error.code, 'INVALID_INPUT');
});

test('a registered long model can round-trip every route cursor', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t), long = f.task({ title: 'Long paired route' }), short = f.task({ title: 'Short simulated route' });
  const paired = new PairedRuntimes(f.company, f.dataDir);
  const invite = await paired.invite();
  const token = JSON.parse(invite.prompt.slice(invite.prompt.indexOf('{\n  "protocol"'), invite.prompt.lastIndexOf('\n完成后'))).token;
  const calls = path.join(f.root, 'long-model-calls.jsonl'), model = 'm'.repeat(4096);
  await writeFile(invite.responseFile, JSON.stringify({ protocol: 'acms.runner.v1', inviteId: invite.id, token,
    name: 'Long model fixture', model, command: process.execPath, args: [runner, 'runner', calls, 'complete'], persistent: false }));
  const candidate = await paired.inspect(invite.id);
  await paired.accept(invite.id, candidate.fingerprint);
  const adapter = new DshAdapter({ get: () => null, subagents: { providers: new Map() } }, f.company, f.dataDir, { paired });
  f.engine.adapter = { start: input => (input.task.id === long.id ? adapter : f.adapter).start(input),
    reconcile: attempt => (attempt.taskId === long.id ? adapter : f.adapter).reconcile(attempt) };
  f.store.put('attempts', { id: 'attempt_old_unverified', taskId: long.id, goalId: f.goal.id, status: 'completed', provider: 'auto' });
  await f.start();
  const diagnostics = () => [long, short].map(task => taskWaitDiagnostics(f, task.id)());
  await until(() => {
    const states = [long, short].map(task => f.store.require('tasks', task.id).status);
    assert(!states.some(status => ['blocked', 'failed', 'cancelled', 'reconciling'].includes(status)), JSON.stringify(diagnostics()));
    return states.every(status => status === 'succeeded');
  }, 45000, diagnostics);
  assert.equal((await readFile(calls, 'utf8')).trim().split('\n').length, 1);

  let after;
  const routes = [];
  for (let index = 0; index < 3; index++) {
    const page = await summary(f, { goalId: f.goal.id, limit: 1, ...(after ? { after } : {}) });
    assert.equal(page.groups.length, 1);
    assert.equal(page.groups[0].coverage.unknown, 1);
    assert.equal(page.coverage.unknown, 3);
    if (index < 2) assert.match(page.nextAfter, /^0:[a-f0-9]{64}$/);
    routes.push(page.groups[0]);
    after = page.nextAfter;
  }
  assert.equal(after, null);
  assert.equal(routes[2].provider, null);
  assert.equal(routes.find(group => group.provider === candidate.id)?.model, model);
  assert(routes.some(group => group.provider === 'simulation'));
  assert.equal(new Set(routes.map(group => group.key)).size, routes.length);
});

test('usage attempts use the scoped expression indexes on upgraded stores', async t => {
  const f = await fixture(t), task = f.task();
  f.store.db.exec('DROP INDEX attempts_usage_by_goal; DROP INDEX attempts_usage_by_task');
  const reopened = new Store(f.store.filename);
  reopened.close();
  const original = f.store.db.prepare.bind(f.store.db);
  const statements = [];
  f.store.db.prepare = sql => {
    if (sql.includes("collection='attempts'") && sql.startsWith('SELECT')) statements.push(sql);
    return original(sql);
  };
  await view(f, { goalId: f.goal.id });
  await view(f, { taskId: task.id });
  await summary(f, { goalId: f.goal.id });
  await summary(f, { taskId: task.id });
  const cases = [
    ['goal', [f.goal.id, Number.MAX_SAFE_INTEGER, 31]], ['task', [task.id, Number.MAX_SAFE_INTEGER, 31]],
    ['goal', [f.goal.id]], ['task', [task.id]],
  ];
  assert.equal(statements.length, cases.length);
  for (const [index, [scope, args]] of cases.entries()) {
    const plan = original(`EXPLAIN QUERY PLAN ${statements[index]}`).all(...args).map(row => row.detail).join('\n');
    assert.match(plan, new RegExp(`SEARCH .* USING INDEX attempts_usage_by_${scope}`));
    assert.doesNotMatch(plan, /TEMP B-TREE/);
  }
});

test('the scope summary reflects task purge without carrying removed usage into another task', async t => {
  const f = await fixture(t), first = f.task({ title: 'Remove me' }), second = f.task({ title: 'Retain me' });
  f.store.transaction(() => {
    for (const [task, amount] of [[first, 13], [second, 7]]) f.store.put('attempts', { id: 'attempt_' + task.id,
      taskId: task.id, goalId: task.goalId, status: 'completed', provider: 'paired:fixture', model: 'fixture',
      meteredUsage: { source: 'codex-app-server', counts: { totalTokens: amount } },
    });
  });
  const initial = await summary(f, { goalId: f.goal.id, attemptBefore: Number.MAX_SAFE_INTEGER });
  assert.equal(initial.summary.totalTokens.subtotal, '20');
  assert.equal(initial.attemptPage.summary.totalTokens.subtotal, '20');
  const deleted = f.command('task.delete', { id: first.id });
  f.command('task.purge', { id: first.id, confirmTitle: first.title, expectedRevision: deleted.revision });
  const refreshed = await summary(f, { goalId: f.goal.id, groupBy: 'date', attemptBefore: Number.MAX_SAFE_INTEGER });
  assert.equal(refreshed.summary.totalTokens.subtotal, '7');
  assert.equal(refreshed.attemptPage.summary.totalTokens.subtotal, '7');
  assert.deepEqual(refreshed.attemptPage.attempts.map(row => row.taskId), [second.id]);
  assert.equal((await summary(f, { taskId: first.id }, 404)).error.code, 'NOT_FOUND');
  assert.equal((await summary(f, { taskId: second.id })).summary.totalTokens.subtotal, '7');
});

test('complete usage and its group page share one SQLite read snapshot', async t => {
  const f = await fixture(t), task = f.task();
  const attempt = (id, totalTokens) => ({ id, taskId: task.id, goalId: task.goalId, status: 'completed',
    provider: 'paired:fixture', model: 'fixture', meteredUsage: { counts: { totalTokens } } });
  const attempts = [attempt('attempt_first', 1), attempt('attempt_second', 2)];
  f.store.transaction(() => { for (const row of attempts) f.store.put('attempts', row); });
  const writer = new Store(f.store.filename);
  const scopedRows = f.store.attemptUsageRows.bind(f.store);
  let updated = false;
  f.store.attemptUsageRows = function* (...args) {
    for (const row of scopedRows(...args)) {
      yield row;
      if (!updated) {
        const unseen = attempts.find(item => item.id !== row.attempt.id);
        writer.put('attempts', attempt(unseen.id, unseen.meteredUsage.counts.totalTokens + 10));
        updated = true;
      }
    }
  };
  try {
    const params = { goalId: task.goalId, attemptBefore: Number.MAX_SAFE_INTEGER };
    const before = await summary(f, params);
    assert.equal(before.summary.totalTokens.subtotal, '3');
    assert.deepEqual(before.groups[0].summary, before.summary);
    assert.deepEqual(before.attemptPage.summary, before.summary);
    const after = await summary(f, params);
    assert.equal(after.summary.totalTokens.subtotal, '13');
    assert.deepEqual(after.attemptPage.summary, after.summary);
    assert.deepEqual(after.groups[0].summary, after.summary);
  } finally { writer.close(); }
});

test('owner usage pages distinguish an observed zero, unknown historical data and executions with no terminal', async t => {
  const f = await fixture(t), task = f.task(), other = f.task();
  const now = new Date().toISOString();
  const ref = executionIdentity({ id: 'paired:fixture', model: 'fixture-model', runtime: 'codex-app-server' }, {
    mode: 'task', attemptId: 'attempt_reported', contextKey: 'verified-context', generation: task.generation, kind: task.kind,
  });
  const root = { goalId: task.goalId, taskId: task.id, kind: task.kind, status: 'completed', startedAt: now };
  const metered = { source: 'codex-app-server', threadId: 'verified-thread', turnId: 'verified-turn', counts: { totalTokens: 0, inputTokens: 0 } };
  const accepted = { ...root, id: ref.attemptId, execution: ref, provider: ref.provider, model: ref.model, reasoningEffort: 'high',
    contextKey: ref.contextKey, taskGeneration: ref.generation };
  const receipt = new ExecutionReceipt(f.dataDir, ref);
  receipt.finish({ executed: true, output: { outcome: 'completed', meteredUsage: { counts: { totalTokens: 99 } } }, meteredUsage: metered });
  const fact = readExecution(f.dataDir, accepted);
  assert.equal(fact.meteredUsage.counts.totalTokens, 0);
  assert.equal(fact.result.meteredUsage.counts.totalTokens, 99);
  assert.equal(withAttemptUsage(accepted, { ...fact, cleanupConfirmed: false }), accepted);
  assert.equal(withAttemptUsage(accepted, { ...fact, meteredUsage: { ...fact.meteredUsage, runKey: 'not-this-run' } }), accepted);
  const accounted = withAttemptUsage(accepted, fact);
  assert.equal(withAttemptUsage(accounted, fact), accounted);
  f.store.transaction(() => {
    f.store.put('attempts', { ...root, id: 'attempt_history', progress: { tokenUsage: { totalTokens: 999 } } });
    f.store.put('attempts', { ...root, id: 'attempt_check', preflightOnly: true });
    f.store.put('attempts', { ...root, id: 'attempt_pending', status: 'reconciling', cleanupPending: true });
    f.store.put('attempts', accounted);
    f.store.put('attempts', { ...root, id: 'attempt_other', taskId: other.id });
  });
  const latest = await view(f, { taskId: task.id, limit: 2 });
  assert.deepEqual(latest.attempts.map(row => row.state), ['reported', 'pending']);
  assert.equal(latest.attempts[0].usage.counts.totalTokens, 0);
  assert.equal(latest.attempts[0].reasoningEffort, 'high');
  assert.deepEqual(latest.summary.totalTokens, { reported: 1, subtotal: '0' });
  assert.deepEqual(latest.summary.cachedInputTokens, { reported: 0, subtotal: null });
  const earlier = await view(f, { taskId: task.id, limit: 2, before: latest.nextBefore });
  assert.deepEqual(earlier.attempts.map(row => row.state), ['not-executed', 'unknown']);
  assert.deepEqual(earlier.summary.totalTokens, { reported: 0, subtotal: null });
  assert.equal(earlier.nextBefore, null);
  assert.equal((await view(f, { goalId: f.goal.id })).attempts.length, 5);
  assert.equal((await view(f, { taskId: task.id, limit: 101 }, 400)).error.code, 'INVALID_INPUT');
  assert.equal((await view(f, { taskId: task.id, goalId: f.goal.id }, 400)).error.code, 'INVALID_INPUT');
  assert.equal(f.company.snapshot().attempts.find(row => row.id === accepted.id).meteredUsage, undefined);
});

test('usage rates require one exact current Codex route and recover with the confirmed receipt', async t => {
  const f = await fixture(t), task = f.task(), prices = path.join(f.dataDir, 'codex-usage-rates.json');
  const ref = executionIdentity({ id: priceRow.provider, model: priceRow.model, runtime: 'codex-app-server' },
    { attemptId: 'priced-attempt', contextKey: 'priced-context', generation: task.generation, kind: task.kind });
  const route = { threadId: 'verified-thread', model: priceRow.model, modelProvider: priceRow.modelProvider, serviceTier: null };
  const attempt = { id: ref.attemptId, kind: ref.kind, taskGeneration: ref.generation, contextKey: ref.contextKey,
    execution: ref, model: ref.model, provider: ref.provider, taskId: task.id, goalId: task.goalId, status: 'failed' };
  const get = (identity = ref, served = route) => captureCodexUsageRate(f.dataDir, identity, served);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(priceSheet.effectiveFrom) });
  assert.equal(get(), null);
  for (const changes of [{ source: '' }, { version: '' }, { effectiveFrom: '2026-01-02T00:00:00Z' }, { expiresAt: priceSheet.effectiveFrom },
    { routes: [priceRow, priceRow] }, { routes: [{ ...priceRow, cachedInputMicros: null }] }]) {
    await writeFile(prices, JSON.stringify({ ...priceSheet, ...changes }));
    assert.equal(get(), null, JSON.stringify(changes));
  }
  const huge = Number.MAX_SAFE_INTEGER;
  await writeFile(prices, JSON.stringify({ ...priceSheet, routes: [{ ...priceRow, uncachedInputMicros: String(huge) }] }));
  for (const field of ['model', 'modelProvider', 'serviceTier']) {
    for (const value of [undefined, 'other']) assert.equal(get(ref, { ...route, [field]: value }), null);
  }
  assert.equal(get({ ...ref, provider: 'paired:other' }), null);
  assert.equal(get({ ...ref, runtime: 'runner' }), null);
  assert.equal(get({ ...ref, kind: 'chat' }), null);
  const prepared = get();
  assert.equal(prepared.version, 'v1');
  const receipt = new ExecutionReceipt(f.dataDir, ref);
  receipt.update({ usageRate: prepared });
  receipt.recordTurnSubmission(Date.now(), Date.now());
  const original = { source: 'codex-app-server', threadId: route.threadId, turnId: 'turn-one', servedModel: route.model, modelProvider: route.modelProvider,
    counts: { inputTokens: huge - 2, cachedInputTokens: 1, cacheWriteInputTokens: 3, outputTokens: 2, reasoningOutputTokens: 2, totalTokens: huge } };
  receipt.finish(null, Object.assign(new Error('failed after usage'), { meteredUsage: original }));
  t.mock.timers.setTime(Date.parse(priceSheet.expiresAt));
  await writeFile(prices, '{}');
  const fact = readExecution(f.dataDir, attempt);
  const snapshot = fact.usageRate;
  const saved = withAttemptUsage(attempt, fact);
  assert.equal(saved.meteredUsage.estimate.amountPicoUsd, (BigInt(huge - 3) * BigInt(huge) + 11n).toString());
  assert.equal(withAttemptUsage(saved, { ...fact, usageRate: null }), saved);
  const cost = (rate, usage) => withAttemptUsage(attempt, { ...fact, usageRate: rate, meteredUsage: usage }).meteredUsage.estimate;
  assert.equal(cost(undefined, fact.meteredUsage), undefined);
  assert.equal(cost(prepared, fact.meteredUsage), undefined);
  for (const changes of [{ runKey: 'other' }, { threadId: 'another' }, { modelProvider: 'other-channel' }, { capturedAt: priceSheet.expiresAt },
    { requestStartedAt: '2025-12-31T23:59:59Z' }, { requestSubmittedAt: '2025-12-31T23:59:59Z' }])
    assert.equal(cost({ ...snapshot, ...changes }, fact.meteredUsage), undefined);
  assert.equal(cost(snapshot, { ...fact.meteredUsage, modelRerouted: true }), undefined);
  for (const counts of [{ cachedInputTokens: null }, { totalTokens: 27 }, { reasoningOutputTokens: 10 }, { cacheWriteInputTokens: huge }]) {
    assert.equal(cost(snapshot, { ...fact.meteredUsage, counts: { ...original.counts, ...counts } }), undefined);
  }
  const zero = cost(snapshot, { ...fact.meteredUsage, counts: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 } });
  assert.equal(zero.amountPicoUsd, '0');
  f.store.put('attempts', saved);
  const priced = await summary(f, { taskId: task.id });
  assert.equal(priced.estimatedCost.subtotalPicoUsd, saved.meteredUsage.estimate.amountPicoUsd);
  f.store.put('attempts', { ...saved, meteredUsage: { ...saved.meteredUsage, estimate: zero } });
  assert.deepEqual((await view(f, { taskId: task.id })).estimatedCost, { currency: 'USD', estimated: 1, unknown: 0, subtotalPicoUsd: '0' });
});

test('a model-authored output cannot report usage through the business result', async t => {
  const f = await fixture(t, async input => ({ ...await defaultSimulation(input), meteredUsage: { source: 'codex-app-server', counts: { totalTokens: 1000 } } }));
  const task = f.task();
  await f.start();
  await until(() => f.store.require('tasks', task.id).status === 'succeeded', 45000, taskWaitDiagnostics(f, task.id));
  const report = await view(f, { taskId: task.id });
  assert.deepEqual(report.attempts.map(row => row.state), ['unknown']);
  assert.deepEqual(report.summary.totalTokens, { reported: 0, subtotal: null });
});

test('failed Codex price snapshot write leaves an undispatched receipt', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t), calls = path.join(f.root, 'never-called.jsonl');
  const model = { id: priceRow.provider, model: priceRow.model, name: 'Write failure fixture', runtime: 'codex-app-server',
    command: process.execPath, args: [runner, 'codex-app-server', calls, 'usage'], persistent: false };
  f.store.put('externalModels', model);
  await writeFile(path.join(f.dataDir, 'codex-usage-rates.json'), JSON.stringify(priceSheet));
  const update = ExecutionReceipt.prototype.update;
  t.mock.method(ExecutionReceipt.prototype, 'update', function(fields) {
    if (fields.usageRate) throw new Error('fixture write failed');
    update.call(this, fields);
  });
  const paired = new PairedRuntimes(f.company, f.dataDir);
  const input = { kind: 'work', mode: 'task', cwd: f.source, contextKey: 'fixture', attemptId: 'priced-write-failure', generation: 1,
    prompt: 'Offline fixture', onAccepted: () => assert.fail('No turn may be accepted') };
  const ref = paired.execution(model.id, input);
  await assert.rejects(paired.run(model.id, input));
  const fact = readExecution(f.dataDir, { id: input.attemptId, taskGeneration: 1, contextKey: input.contextKey, kind: input.kind,
    provider: model.id, model: model.model, execution: ref });
  assert.equal(fact.cleanupConfirmed, true);
  assert.equal(fact.undispatchedRunKey, ref.runKey);
  assert.equal(fact.meteredUsage, undefined);
  await assert.rejects(readFile(calls), { code: 'ENOENT' });
});

for (const [name, prepareDelay, writeDelay, priced] of [
  ['before expiry', 999, 0, true], ['exact expiry', 1000, 0, false],
  ['after expiry', 1001, 0, false], ['crossing expiry in the write', 999, 1, false],
]) test(`Codex uses the submitted turn's rate window: ${name}`, { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t), calls = path.join(f.root, 'rate-window.jsonl');
  const model = { id: priceRow.provider, model: priceRow.model, runtime: 'codex-app-server', name: 'Window fixture',
    command: process.execPath, args: [runner, 'codex-app-server', calls, 'usage'], persistent: false };
  f.store.put('externalModels', model);
  const start = Date.parse(priceSheet.effectiveFrom), at = ms => new Date(start + ms).toISOString();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  await writeFile(path.join(f.dataDir, 'codex-usage-rates.json'), JSON.stringify({ ...priceSheet, expiresAt: at(1000) }));
  const update = ExecutionReceipt.prototype.update;
  t.mock.method(ExecutionReceipt.prototype, 'update', function(fields) {
    update.call(this, fields);
    if (fields.usageRate) t.mock.timers.tick(prepareDelay);
  });
  const request = JsonRpcLineTransport.prototype.request;
  t.mock.method(JsonRpcLineTransport.prototype, 'request', function(method, ...args) {
    if (method === 'turn/start') t.mock.timers.tick(writeDelay);
    return request.call(this, method, ...args);
  });
  const paired = new PairedRuntimes(f.company, f.dataDir);
  const adapter = new DshAdapter({ get: () => null, subagents: { providers: new Map() } }, f.company, f.dataDir, { paired });
  f.engine.adapter = { start: input => adapter.start(input), reconcile: old => adapter.reconcile(old) };
  const task = f.task();
  await f.start();
  await until(() => f.store.require('tasks', task.id).status === 'succeeded' && !f.engine.live.size);
  const rows = await view(f, { taskId: task.id });
  assert.equal(rows.summary.totalTokens.subtotal, '25');
  assert.deepEqual(rows.estimatedCost, { currency: 'USD', estimated: Number(priced), unknown: Number(!priced), subtotalPicoUsd: priced ? '65' : null });
  assert.equal((await readFile(calls, 'utf8')).trim().split('\n').length, 1);
  const restored = new Store(f.store.filename);
  try {
    const saved = restored.require('attempts', rows.attempts[0].id);
    const fact = readExecution(f.dataDir, saved);
    assert.equal(fact.usageRate.capturedAt, at(0));
    assert.equal(fact.usageRate.requestStartedAt, at(prepareDelay));
    assert.equal(fact.usageRate.requestSubmittedAt, at(prepareDelay + writeDelay));
    await writeFile(path.join(f.dataDir, 'codex-usage-rates.json'), '{}');
    const replay = withAttemptUsage({ ...saved, meteredUsage: undefined }, fact);
    assert.deepEqual(replay.meteredUsage, saved.meteredUsage);
    assert.equal(withAttemptUsage(replay, fact), replay);
  } finally { restored.close(); }
});

for (const behavior of ['silent', 'reroute-no-usage', 'usage-reroute']) test(`paired Codex keeps ${behavior} evidence on disk and in owner usage`, { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t), calls = path.join(f.root, 'rerouted-calls.jsonl');
  const model = { id: priceRow.provider, model: priceRow.model, name: 'Reroute fixture', runtime: 'codex-app-server',
    command: process.execPath, args: [runner, 'codex-app-server', calls, behavior], reasoningEffort: 'high', persistent: false };
  f.store.put('externalModels', model);
  if (behavior === 'usage-reroute') await writeFile(path.join(f.dataDir, 'codex-usage-rates.json'), JSON.stringify(priceSheet));
  const paired = new PairedRuntimes(f.company, f.dataDir);
  const adapter = new DshAdapter({ get: () => null, subagents: { providers: new Map() } }, f.company, f.dataDir, { paired });
  f.engine.adapter = { start: input => adapter.start(input), reconcile: attempt => adapter.reconcile(attempt) };
  const task = f.task();
  await f.start();
  await until(() => f.store.require('tasks', task.id).status === 'succeeded' && !f.engine.live.size);
  const [attempt] = f.store.list('attempts').filter(row => row.taskId === task.id);
  const rows = await view(f, { taskId: task.id });
  const rerouted = behavior.includes('reroute');
  assert.equal(rows.attempts[0].model, rerouted ? null : model.model);
  assert.equal(rows.attempts[0].costEstimate, null);
  assert.equal(rows.attempts[0].state, behavior === 'usage-reroute' ? 'reported' : 'unknown');
  assert.equal(rows.summary.totalTokens.subtotal, behavior === 'usage-reroute' ? '25' : null);
  assert.deepEqual(rows.estimatedCost, { currency: 'USD', estimated: 0, unknown: 1, subtotalPicoUsd: null });
  await f.engine.stop();
  const restored = new Store(f.store.filename), company = new Company(restored);
  const restart = new Engine(company, { reconcile: old => readExecution(f.dataDir, old), start: () => assert.fail('Recovery must not launch a turn') },
    new WorkspaceManager(f.dataDir, company));
  try {
    const current = restored.require('attempts', attempt.id);
    const fact = readExecution(f.dataDir, current);
    if (rerouted) assert.deepEqual(fact.reroutedTurn, { runKey: attempt.execution.runKey, threadId: 'fixture-thread', turnId: 'fixture-turn', status: 'confirmed' });
    else assert.equal(fact.reroutedTurn, undefined);
    // Model the interruption between durable terminal receipt and attempt accounting.
    restored.put('attempts', { ...current, meteredUsage: undefined, reroutedTurn: undefined, cleanupPending: true });
    await restart.start();
    const replay = restored.require('attempts', attempt.id);
    assert.equal(replay.cleanupPending, false);
    assert.deepEqual(replay.reroutedTurn, fact.reroutedTurn);
    assert.equal(withAttemptUsage(replay, fact), replay);
    const [group] = (await summary({ ...f, company }, { taskId: task.id })).groups;
    assert.equal(group.provider, model.id);
    assert.equal(group.model, rerouted ? null : model.model);
    assert.equal(group.llmProvider, null);
    assert.deepEqual(group.estimatedCost, rows.estimatedCost);
  } finally { await restart.stop(); restored.close(); }
  assert.equal((await readFile(calls, 'utf8')).trim().split('\n').length, 1);
});

test('a failed paired Codex turn and its successful retry record independent real fixture increments', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t);
  const calls = path.join(f.root, 'metered-calls.jsonl');
  const model = { id: 'paired:metering-fixture', model: 'protocol-fixture', runtime: 'codex-app-server', reasoningEffort: 'high',
    persistent: false, command: process.execPath, args: [runner, 'codex-app-server', calls, 'usage-first-failure'], name: 'Protocol fixture' };
  f.store.transaction(() => f.store.put('externalModels', model));
  const prices = path.join(f.dataDir, 'codex-usage-rates.json');
  await writeFile(prices, JSON.stringify(priceSheet));
  const paired = new PairedRuntimes(f.company, f.dataDir);
  const adapter = new DshAdapter({ get: () => null, subagents: { providers: new Map() } }, f.company, f.dataDir, { paired });
  const failures = [];
  f.engine.adapter = { reconcile: attempt => adapter.reconcile(attempt), start: async input => {
    const activation = await adapter.start(input);
    activation.result = activation.result.catch(async error => {
      failures.push([error.message, error.cause?.message, error.cause?.cause?.message]);
      await writeFile(prices, JSON.stringify({ ...priceSheet, version: 'v2', routes: [{ ...priceRow, uncachedInputMicros: '8' }] }));
      throw error;
    });
    return activation;
  } };
  const task = f.task();
  await f.start();
  const diagnostics = () => ({ ...taskWaitDiagnostics(f, task.id)(),
    evidence: f.store.list('attempts').filter(attempt => attempt.taskId === task.id).map(({ status, summary, meteredUsage }) => ({ status, summary, meteredUsage })),
    engineError: f.engine.lastError, failures });
  await until(async () => {
    const report = await view(f, { taskId: task.id });
    const current = f.store.require('tasks', task.id);
    assert(!['blocked', 'failed', 'cancelled', 'reconciling'].includes(current.status), JSON.stringify(diagnostics()));
    return current.status === 'succeeded' && report.attempts.length === 2 && report.coverage.reported === 2;
  }, 45000, diagnostics);
  const report = await view(f, { taskId: task.id });
  assert.deepEqual(report.attempts.map(row => row.status), ['completed', 'failed']);
  assert.deepEqual(report.attempts.map(row => row.usage.counts.totalTokens), [25, 25]);
  assert.deepEqual(report.attempts.map(row => row.reasoningEffort), ['high', 'high']);
  assert.deepEqual(report.summary.totalTokens, { reported: 2, subtotal: '50' });
  assert.equal(report.attempts[0].usage.counts.cachedInputTokens, 10);
  assert.equal(report.attempts[0].usage.counts.reasoningOutputTokens, 5);
  assert.deepEqual(report.attempts.map(({ costEstimate: e }) => [e.rate.version, e.amountPicoUsd]), [['v2', '115'], ['v1', '65']]);
  assert.notEqual(report.attempts[0].costEstimate.rate.fingerprint, report.attempts[1].costEstimate.rate.fingerprint);
  assert.deepEqual(report.estimatedCost, { currency: 'USD', estimated: 2, unknown: 0, subtotalPicoUsd: '180' });
  const latest = await summary(f, { goalId: f.goal.id, groupBy: 'date', attemptBefore: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(latest.groups[0].estimatedCost, report.estimatedCost);
  assert.deepEqual(latest.attemptPage.attempts, report.attempts);
  const routes = await summary(f, { taskId: task.id });
  assert.equal(routes.groups[0].llmProvider, 'fixture-channel');
  assert.deepEqual(routes.groups[0].estimatedCost, report.estimatedCost);
  assert.equal(f.store.list('goalCostAttempts').length, 0);
  assert.equal((await readFile(calls, 'utf8')).trim().split('\n').length, 2);
});
