import { setTimeout as delay } from 'node:timers/promises';
import { assert } from '../core/util.js';
import { cleanupError } from '../runtime/owned-process.js';
import { capability } from './config.js';
import { factFor, finishJob, identity, jobs, offlineMs, pollMs, providerName, registrations, supports } from './protocol.js';

export class StandaloneAdapter {
  constructor(context) { this.context = context; }
  providers() {
    const { config, store } = this.context;
    const node = store.get(registrations, config.nodeId);
    return [{ name: providerName(config), model: capability, persistent: false,
      capabilities: { operations: node?.capabilities ?? [] }, available: !!node && Date.now() - node.seenAt < offlineMs }];
  }
  reconcile(attempt) { return factFor(this.context, attempt); }
  start(input) {
    const { store, config } = this.context, { attempt, task, signal } = input;
    if (!supports(this.context, task)) return { provider: providerName(config), model: capability,
      result: Promise.resolve({ outcome: 'blocked', kind: 'human', reason: 'This goal is outside the registered file-hash workflow.',
        question: 'Use the configured project and published SHA-256 template.' }), dispose: async () => {} };
    const { key, contract } = identity(this.context, attempt);
    store.transaction(() => {
      input.assertCurrent(); signal.throwIfAborted();
      assert(!store.get(jobs, attempt.id), 'DUPLICATE_EXECUTION', 'Reconcile the existing node assignment.');
      store.put('attempts', { ...store.require('attempts', attempt.id), provider: providerName(config), model: capability,
        execution: contract.execution, nodeJobKey: key });
      store.put(jobs, { id: attempt.id, key, contract, status: 'queued', sessionId: null });
    });
    const result = this.waitForResult(input);
    return { provider: providerName(config), model: capability, childId: key, accepted: false, result,
      dispose: async () => {
        const fact = this.reconcile(store.require('attempts', attempt.id));
        if (fact.cleanupConfirmed !== true) throw cleanupError('The node has not supplied a matching cleanup receipt.');
        return fact;
      } };
  }
  async waitForResult({ attempt, signal, onAccepted }) {
    const { store, config } = this.context;
    let accepted = false, stopDeadline = null;
    for (;;) {
      const job = store.require(jobs, attempt.id);
      if (job.sessionId && !accepted) { onAccepted(); accepted = true; }
      if (['completed', 'stopped'].includes(job.status)) {
        const fact = this.reconcile(store.require('attempts', attempt.id));
        if (!fact.cleanupConfirmed) throw cleanupError(fact.reason);
        if (fact.status === 'completed') return fact.result;
        throw signal.reason ?? new Error(fact.reason);
      }
      if (signal.aborted && !stopDeadline) {
        stopDeadline = Date.now() + offlineMs;
        store.transaction(() => {
          const current = store.require(jobs, attempt.id);
          if (current.status === 'queued') finishJob(this.context, current, 'stopped');
          else if (current.status === 'running') store.put(jobs, { ...current, cancelRequested: true });
        });
        continue;
      }
      const node = store.get(registrations, config.nodeId);
      if ((stopDeadline && Date.now() >= stopDeadline) || (job.status === 'running' && (!node || Date.now() - node.seenAt > offlineMs))) {
        throw cleanupError('The execution node is offline or has not acknowledged cancellation.');
      }
      await delay(pollMs);
    }
  }
}
