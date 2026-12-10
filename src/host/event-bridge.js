import { randomUUID } from 'node:crypto';
import { assert, digest, now } from '../core/util.js';
import { goalAllowed, stableActor } from '../core/agent-identity.js';
import { submitGoal } from '../core/external-access.js';
import { inboundRule, assertSubscriptionAccess } from '../core/event-bridge.js';

export function acceptBridgeEvent(runtime, credential, body) {
  const { company } = runtime, { store } = company;
  const result = store.transaction(() => {
    assert(body.eventId.trim() === body.eventId && !/[\u0000-\u001f\u007f]/u.test(body.eventId),
      'INVALID_REQUEST', '事件标识必须为非空可见文本。');
    const rule = inboundRule(store, credential.id, body.ruleId, body.type);
    credential = store.require('agentCredentials', credential.id);
    const key = digest([rule.projectId, rule.eventType, body.eventId]);
    const fingerprint = digest([body.title, body.description]);
    const previous = store.get('eventReceipts', key);
    if (previous) {
      const goal = store.get('goals', previous.goalId);
      assert(goal && goal.status !== 'deleted' && goalAllowed(credential, goal), 'SCOPE_DENIED', '无权查看原事件创建的目标。');
      assert(previous.fingerprint === fingerprint, 'IDEMPOTENCY_CONFLICT', '同一来源事件标识的内容发生变化。');
      return { value: previous.result, replayed: true };
    }
    const actor = stableActor(credential);
    const value = submitGoal(company, { projectId: rule.projectId, templateId: rule.templateId, acceptance: rule.acceptance,
      title: body.title, description: body.description }, actor, { externalKey: body.eventId, transport: 'event-bridge',
      externalEvent: { ruleId: rule.id, ruleRevision: rule.revision, eventType: rule.eventType, eventId: body.eventId } });
    store.put('eventReceipts', { id: key, goalId: value.goalId, fingerprint, result: value });
    return { value, replayed: false };
  });
  if (!result.replayed) runtime.engine?.kick?.();
  return result;
}

function category(type, body) {
  if ((type === 'task.blocked' && body.route === 'owner') ||
    (['plan.approval.proposed', 'goal.cost_budget.awaiting_receipt'].includes(type) && body.requiresOwner === true) ||
    (['review.rework.gate', 'goal.timebox.warning'].includes(type) && body.interactionId) ||
    ['plan.approval.required', 'goal.delivery_approval.required'].includes(type)) return 'decision';
  if (type === 'goal.succeeded') return 'delivery';
  if (type === 'goal.cancelled') return 'cancelled';
  if ((type === 'attempt.failed' && body.retry === false && !body.interrupted) ||
    (type === 'attempt.recovery' && body.fact?.status === 'unknown' && body.enteredReconciliation !== false) ||
    (type === 'integration.reconciling' && body.enteredReconciliation !== false) ||
    (type === 'goal.status.changed' && body.status === 'failed') ||
    ['attempt.cleanup.failed', 'integration.failed', 'goal.github.check_failed', 'goal.cost_budget.breached'].includes(type)) return 'failure';
  return null;
}

function nextDelivery(store, sub, cursor) {
  // Indexed by goal and sequence. Skip irrelevant events with a durable cursor.
  const rows = store.db.prepare('SELECT seq,at,type,entity_id,body FROM events WHERE goal_id=? AND seq>? ORDER BY seq LIMIT 200').all(sub.goalId, cursor);
  for (const row of rows) {
    const data = JSON.parse(row.body), kind = category(row.type, data);
    if (kind && sub.categories.includes(kind)) {
      const event = { eventId: sub.goalId + ':' + row.seq, sequence: row.seq, goalId: sub.goalId, projectId: sub.projectId,
        category: kind, type: row.type, at: row.at, entityId: row.entity_id };
      if (kind === 'decision' && data.interactionId) event.interactionId = data.interactionId;
      if (row.type.startsWith('plan.approval.')) event.planId = data.planId;
      if (row.type.startsWith('goal.cost_budget.')) event.attemptId = data.attemptId;
      if (kind === 'delivery' || row.type === 'goal.delivery_approval.required') {
        event.contractVersion = data.contractVersion ?? null;
        event.deliveryHash = data.deliveryHash ?? null;
      }
      if (['attempt.failed', 'attempt.cleanup.failed', 'attempt.recovery'].includes(row.type)) event.taskId = data.taskId;
      if (row.type.startsWith('integration.')) event.integrationId = data.integrationId;
      if (row.type === 'goal.github.check_failed') {
        event.pullNumber = data.number;
        event.head = data.head;
      }
      return { event, cursor };
    }
    cursor = row.seq;
  }
  return { cursor };
}

export class EventDeliveries {
  constructor(store, { transport = fetch, timeoutMs = 5000, intervalMs = 1000, retryMs = 1000 } = {}) {
    this.store = store;
    this.transport = transport;
    this.timeoutMs = timeoutMs;
    this.intervalMs = intervalMs;
    this.retryMs = retryMs;
    this.active = new Map();
    this.closed = false;
    this.changed = event => {
      if (event.type !== 'eventSubscription.saved' && !event.type.startsWith('agentCredential.')) return;
      for (const [subId, controller] of this.active) {
        const state = store.get('eventDeliveryState', subId);
        if (state?.status !== 'sending') controller.abort();
      }
    };
  }
  start() {
    this.store.events.on('event', this.changed);
    this.timer = setInterval(() => this.tick().catch(() => {}), this.intervalMs);
    this.timer.unref();
  }
  tick() {
    if (this.closed) return Promise.resolve();
    this.cycle ??= this.runCycle().finally(() => { this.cycle = null; });
    return this.cycle;
  }
  async runCycle() {
    const subs = this.store.list('eventSubscriptions').filter(s => s.enabled);
    for (let i = 0; i < subs.length && !this.closed; i += 8) {
      await Promise.allSettled(subs.slice(i, i + 8).map(async sub => {
        const controller = new AbortController();
        this.active.set(sub.id, controller);
        try { await this.deliver(sub.id, controller); } finally { this.active.delete(sub.id); }
      }));
    }
  }
  claim(subId) {
    const store = this.store;
    return store.transaction(() => {
      const sub = store.require('eventSubscriptions', subId), state = store.require('eventDeliveryState', subId);
      if (!sub.enabled) return null;
      try { assertSubscriptionAccess(store, sub); }
      catch (error) {
        if (state.status !== 'denied') store.put('eventDeliveryState', {
          id: sub.id, cursor: store.cursor(), status: 'denied', error: error.code, lastDelivery: state.lastDelivery });
        return null;
      }
      if (state.status === 'denied') {
        store.put('eventDeliveryState', { id: sub.id, cursor: store.cursor(), status: 'ready', lastDelivery: state.lastDelivery });
        return null;
      }
      if ((state.nextAttemptAt ?? 0) > Date.now() || (state.claimUntil ?? 0) > Date.now()) return null;
      const { event, cursor } = nextDelivery(store, sub, state.cursor);
      if (!event) {
        if (state.cursor !== cursor || state.status !== 'ready') store.put('eventDeliveryState', { id: subId, cursor,
          status: 'ready', lastDelivery: state.lastDelivery });
        return null;
      }
      const claimId = randomUUID();
      const attempts = (state.eventId === event.eventId ? state.attempts ?? 0 : 0) + 1;
      store.put('eventDeliveryState', { id: subId, cursor, eventId: event.eventId, attempts, status: 'sending',
        claimId, claimUntil: Date.now() + this.timeoutMs + 1000, lastDelivery: state.lastDelivery });
      return { sub, event, claimId, attempts };
    });
  }
  async deliver(subId, controller) {
    const claim = this.claim(subId);
    if (!claim) return;
    const { sub, event, attempts, claimId } = claim;
    let error;
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      // The owner fixes the receiver; payloads and redirects cannot redirect deliveries.
      const response = await this.transport(sub.receiverUrl, { method: 'POST', redirect: 'manual', signal: controller.signal,
        headers: { 'content-type': 'application/json', 'idempotency-key': event.eventId }, body: JSON.stringify(event) });
      if (!response.ok) error = 'HTTP_' + response.status;
      await response.body?.cancel().catch(() => {});
    } catch { error = controller.signal.aborted ? 'INTERRUPTED' : 'NETWORK_ERROR'; }
    finally { clearTimeout(timeout); }
    this.store.transaction(() => {
      const state = this.store.get('eventDeliveryState', subId);
      if (state?.claimId !== claimId) return;
      if (error) {
        this.store.put('eventDeliveryState', { id: subId, cursor: state.cursor, status: 'retry', eventId: event.eventId,
          attempts, error, nextAttemptAt: Date.now() + Math.min(300000, this.retryMs * 2 ** Math.min(12, attempts - 1)),
          lastDelivery: state.lastDelivery });
      } else {
        this.store.put('eventDeliveryState', { id: subId, cursor: event.sequence, status: 'ready',
          lastDelivery: { eventId: event.eventId, category: event.category, at: now(), attempts } });
      }
    });
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    this.store.events.off('event', this.changed);
    for (const controller of this.active.values()) controller.abort();
    await this.cycle;
  }
}
