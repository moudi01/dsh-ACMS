import { randomUUID, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { assert } from '../core/util.js';
import { setTimeout as delay } from 'node:timers/promises';
import { Company } from '../core/domain.js';
import { Engine } from '../runtime/engine.js';
import { WorkspaceManager } from '../runtime/workspaces.js';
import { createAgentApi } from '../host/agent-api.js';
import { EventDeliveries } from '../host/event-bridge.js';
import { StandaloneAdapter } from './adapter.js';
import { pollMs } from './protocol.js';

class VerifiedFileWorkspaces extends WorkspaceManager {
  async collect(task, attempt, declared, invoke) {
    const collected = await super.collect(task, attempt, declared, invoke);
    const receipt = this.company.store.require('standaloneJobs', attempt.id).receipt;
    const [file] = collected.artifacts;
    assert(file && collected.artifacts.length === 1 && file.bytes === receipt.bytes &&
      createHash('sha256').update(await readFile(file.blob)).digest('hex') === receipt.sha256,
      'ARTIFACT_CHANGED', 'Archived file does not match the registered node receipt.');
    return collected;
  }
}

export async function runHost(context, { signal, onReady } = {}) {
  const { store, config } = context, { dataDir } = config;
  const company = new Company(store), adapter = new StandaloneAdapter(context);
  const workspaces = new VerifiedFileWorkspaces(dataDir, company), engine = new Engine(company, adapter, workspaces, { intervalMs: 250 });
  const api = createAgentApi({ company, adapter, workspaces, engine, dataDir,
    memberGoalTemplate: projectId => projectId === context.installation.projectId ? context.installation.templateId : undefined }, { dataDir });
  const deliveries = new EventDeliveries(store);
  const sessionId = randomUUID();
  let started = false;
  try {
    await engine.start(); started = true;
    store.put('standaloneServices', { id: 'host', sessionId });
    const info = await api.start(); deliveries.start();
    onReady?.({ sessionId, ...info });
    const terminal = store.db.prepare(`SELECT a.id FROM entities a JOIN entities j ON j.id=a.id AND j.collection='standaloneJobs'
      WHERE a.collection='attempts' AND json_extract(a.body,'$.status')='reconciling'
      AND json_extract(j.body,'$.status') IN ('completed','stopped') AND COALESCE(json_extract(j.body,'$.wakeSession'),'')<>?`);
    while (!signal?.aborted && store.get('standaloneServices', 'host')?.stopRequested !== sessionId) {
      for (const { id } of terminal.all(sessionId)) {
        const attempt = store.require('attempts', id);
        if (engine.live.has(id) || !adapter.reconcile(attempt).cleanupConfirmed) continue;
        store.transaction(() => {
          engine.fenced();
          const task = store.require('tasks', attempt.taskId);
          store.put('standaloneJobs', { ...store.require('standaloneJobs', id), wakeSession: sessionId });
          if (!task.recoveryRequested) store.put('tasks', { ...task, recoveryRequested: true });
        });
        engine.kick();
      }
      await delay(pollMs);
    }
  } finally {
    try { await api.close(); await deliveries.close(); }
    finally {
      if (started) {
        try { await engine.stop(); }
        finally {
          if (store.get('standaloneServices', 'host')?.sessionId === sessionId)
            store.remove('standaloneServices', 'host');
        }
      }
    }
  }
}
