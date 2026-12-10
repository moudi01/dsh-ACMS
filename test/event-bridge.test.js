import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createAgentApi } from '../src/host/agent-api.js';
import { createRoutes } from '../src/host/http.js';
import { EventDeliveries } from '../src/host/event-bridge.js';
import { fixture, until } from './helpers.js';

async function setup(t) {
  const f = await fixture(t);
  let kicks = 0;
  const runtime = { ...f, engine: { kick: () => kicks++ } };
  const api = createAgentApi(runtime); await api.start();
  t.after(() => api.close());
  const post = async (token, body, route = '/bridge/events') => {
    const r = await fetch(api.baseUrl + route, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body) }); return r.json();
  };
  const read = async () => (await createRoutes(runtime).find(r => r.path === '/api/acms/event-bridge').fetch(new Request('http://localhost'))).json();
  const issue = (commands, extra = {}) => f.command('agentCredential.create', { name: 'fixture', projectIds: [f.project.id], commands, ...extra });
  return { ...f, post, read, issue, kicks: () => kicks };
}

test('authenticated event creates one goal under the configured rule across concurrent replay and revoked scopes', async t => {
  const f = await setup(t), c = f.issue(['event.submit']), stranger = f.issue(['event.submit']);
  const rule = f.command('eventRule.save', { projectId: f.project.id, credentialId: c.credential.id, eventType: 'build.done',
    templateId: f.template.id, acceptance: 'Approved files only' });
  const event = { ruleId: rule.id, eventId: 'source-123', type: 'build.done', title: 'Source reports completion', description: 'Review latest run' };
  const before = f.store.list('goals').length;
  assert.equal((await f.post('invalid', event)).error.code, 'UNAUTHORIZED');
  assert.equal((await f.post(stranger.token, event)).error.code, 'SCOPE_DENIED');
  assert.equal((await f.post(c.token, { ...event, type: 'ignored' })).error.code, 'SCOPE_DENIED');
  assert.equal((await f.post(c.token, { ...event, projectId: f.project.id })).error.code, 'INVALID_REQUEST');
  assert.equal((await f.post(c.token, { ...event }, '/goals')).error.code, 'FORBIDDEN');
  const duplicates = await Promise.all([f.post(c.token, event), f.post(c.token, event)]);
  assert.deepEqual(duplicates.map(x => x.replayed).sort(), [false, true]);
  const result = duplicates[0].value, goal = f.store.require('goals', result.goalId);
  assert.equal(f.store.list('goals').length, before + 1);
  assert.equal(f.kicks(), 1);
  assert.equal(goal.templateId, f.template.id); assert.equal(goal.acceptance, 'Approved files only');
  assert.equal(goal.source.externalEvent.eventId, event.eventId); assert.equal(goal.source.principalId, c.credential.id);
  assert.equal((await f.post(c.token, { ...event, title: 'Changed' })).error.code, 'IDEMPOTENCY_CONFLICT');
  f.command('eventRule.save', { id: rule.id, expectedRevision: rule.revision, enabled: false });
  assert.equal((await f.post(c.token, event)).error.code, 'SCOPE_DENIED');
  f.command('eventRule.save', { id: rule.id, expectedRevision: rule.revision + 1, enabled: true });
  const other = f.command('project.save', { name: 'Second', repoRoot: f.source, mode: 'copy', checks: [] });
  f.command('agentCredential.updateScope', { credentialId: c.credential.id, expectedRevision: f.store.require('agentCredentials', c.credential.id).revision, projectIds: [other.id] });
  assert.equal((await f.post(c.token, event)).error.code, 'SCOPE_DENIED');
  f.command('agentCredential.revoke', { credentialId: c.credential.id });
  assert.equal((await f.post(c.token, event)).error.code, 'UNAUTHORIZED');
  assert.equal(f.kicks(), 1); assert.equal(f.adapter.calls.length, 0);
  const state = await f.read();
  assert.ok(state.failures.some(r => r.code === 'IDEMPOTENCY_CONFLICT'));
  assert.ok(!JSON.stringify(state.failures).includes(event.description));
});

test('local receiver retries one durable event ID after restart and checks changed scopes before every send', async t => {
  const f = await setup(t);
  const c = f.issue(['events.read'], { goalIds: [f.goal.id] });
  const received = []; let status = 503;
  const receiver = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({ key: req.headers['idempotency-key'], bearer: req.headers.authorization, payload: JSON.parse(Buffer.concat(chunks)) });
    res.writeHead(status); res.end();
  });
  receiver.listen(0, '127.0.0.1'); await once(receiver, 'listening');
  t.after(() => new Promise(resolve => receiver.close(resolve)));
  const sub = f.command('eventSubscription.save', { credentialId: c.credential.id, goalId: f.goal.id, categories: ['decision', 'failure', 'delivery'],
    receiverUrl: 'http://127.0.0.1:' + receiver.address().port + '/receive' });
  const emit = (type, data = {}) => f.store.transaction(() => f.store.event(type, f.goal.id, data, { kind: 'system', id: 'scheduler' }, { goalId: f.goal.id }));
  emit('plan.approval.proposed', { requiresOwner: false });
  emit('goal.cost_budget.awaiting_receipt', { requiresOwner: false });
  emit('task.blocked', { route: 'owner', reason: 'PRIVATE_INPUT' });
  let pump = new EventDeliveries(f.store, { retryMs: 0 });
  await Promise.all([pump.tick(), pump.tick()]);
  assert.equal(received.length, 1); assert.equal(received[0].payload.category, 'decision');
  assert.equal(received[0].bearer, undefined);
  assert.ok(!JSON.stringify(received[0]).includes('PRIVATE_INPUT'));
  assert.equal((await f.read()).subscriptions[0].delivery.status, 'retry');
  await pump.close(); status = 200;
  pump = new EventDeliveries(f.store, { retryMs: 0 });
  await pump.tick(); await pump.tick();
  assert.equal(received.length, 2);
  assert.equal(received[0].key, received[1].key); assert.deepEqual(received[0].payload, received[1].payload);
  emit('goal.succeeded', { contractVersion: 2, deliveryHash: 'a'.repeat(64) }); await pump.tick();
  assert.equal(received[2].payload.deliveryHash, 'a'.repeat(64));
  emit('goal.delivery_approval.required', { contractVersion: 2, deliveryHash: 'a'.repeat(64) });
  await pump.tick(); assert.equal(received.at(-1).payload.category, 'decision');
  emit('goal.github.check_failed', { number: 7, head: 'b'.repeat(40), episode: 'fixed-episode' });
  await pump.tick(); assert.equal(received.at(-1).payload.category, 'failure'); assert.equal(received.at(-1).payload.pullNumber, 7);
  emit('attempt.recovery', { taskId: 'recovering-task', fact: { status: 'stopped', reason: 'PRIVATE_CLEAN_STOP' } });
  emit('attempt.recovery', { taskId: 'recovering-task', fact: { status: 'unknown', reason: 'PRIVATE_RECOVERY' } });
  emit('integration.reconciling', { integrationId: 'integration-to-check', actualHead: 'PRIVATE_REF' });
  await pump.tick(); await pump.tick(); await pump.tick();
  assert.deepEqual(received.slice(-2).map(({ payload }) => [payload.type, payload.taskId ?? payload.integrationId]),
    [['attempt.recovery', 'recovering-task'], ['integration.reconciling', 'integration-to-check']]);
  assert.ok(!JSON.stringify(received).includes('PRIVATE_'));
  const prior = received.length;
  status = 503;
  emit('attempt.failed', { retry: false, message: 'PRIVATE_ERROR' }); await pump.tick();
  assert.equal(received.at(-1).payload.category, 'failure');
  f.command('agentCredential.updateScope', { credentialId: c.credential.id, expectedRevision: f.store.require('agentCredentials', c.credential.id).revision, goalIds: [] });
  await pump.tick(); assert.equal(received.length, prior + 1); assert.equal(f.store.get('eventDeliveryState', sub.id).status, 'denied');
  f.command('agentCredential.updateScope', { credentialId: c.credential.id, expectedRevision: f.store.require('agentCredentials', c.credential.id).revision, goalIds: [f.goal.id] });
  status = 200; await pump.tick(); assert.equal(received.length, prior + 1);
  f.command('agentCredential.updateScope', { credentialId: c.credential.id, expectedRevision: f.store.require('agentCredentials', c.credential.id).revision, goalIds: [] });
  emit('task.blocked', { route: 'owner', reason: 'Occurred during a scope gap' });
  f.command('agentCredential.updateScope', { credentialId: c.credential.id, expectedRevision: f.store.require('agentCredentials', c.credential.id).revision, goalIds: [f.goal.id] });
  await pump.tick(); assert.equal(received.length, prior + 1);
  f.command('agentCredential.revoke', { credentialId: c.credential.id });
  emit('task.blocked', { route: 'owner' }); await pump.tick(); assert.equal(received.length, prior + 1);
  await pump.close(); assert.equal(f.adapter.calls.length, 0);
});

for (const uncertain of [false, true]) test('cancelled work emits only the confirmed subscription facts, uncertain cleanup=' + uncertain, async t => {
  const f = await setup(t);
  const credential = f.issue(['events.read'], { goalIds: [f.goal.id] }).credential;
  f.command('eventSubscription.save', { goalId: f.goal.id, credentialId: credential.id, categories: ['cancelled', 'failure'],
    receiverUrl: 'http://127.0.0.1:12345/fixture' });
  const messages = [];
  const deliveries = new EventDeliveries(f.store, { transport: async (_url, init) => {
    messages.push(JSON.parse(init.body));
    return new Response(null, { status: 204 });
  } });
  f.adapter.delay = 30000;
  const start = f.adapter.start.bind(f.adapter);
  f.adapter.start = async input => {
    const activation = await start(input);
    if (uncertain) {
      const dispose = activation.dispose;
      activation.dispose = async () => { await dispose(); throw new Error('PRIVATE_CLEANUP_DETAILS'); };
    }
    return activation;
  };
  const work = f.task();
  await f.start();
  await until(() => f.adapter.calls.length === 1);
  f.command('goal.cancel', { id: f.goal.id, expectedRevision: f.store.require('goals', f.goal.id).revision, reason: 'PRIVATE_CANCEL_REASON' });
  await until(() => !f.engine.live.size && f.store.require('tasks', work.id).status === (uncertain ? 'reconciling' : 'cancelled'));
  if (uncertain) await f.engine.recover(work.id);
  for (let i = 0; i < 3; i++) await deliveries.tick();
  assert.deepEqual(messages.map(m => m.type), uncertain ? ['goal.cancelled', 'attempt.cleanup.failed'] : ['goal.cancelled']);
  if (uncertain) assert.equal(messages[1].taskId, work.id);
  assert.ok(!JSON.stringify(messages).includes('PRIVATE_'));
  await deliveries.close();
});
