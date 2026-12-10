import { createHash, randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { assert, isBusyError } from '../core/util.js';
import { capability } from './config.js';
import { authorized, finishJob, jobs, pollMs, registrations } from './protocol.js';

async function hashInput(context, job, check) {
  const { config, store } = context;
  const workspace = path.join(config.dataDir, 'workspaces', job.contract.taskId);
  const file = path.join(workspace, config.inputFile);
  const canonicalRoot = await fs.realpath(config.dataDir);
  const expected = path.join(canonicalRoot, 'workspaces', job.contract.taskId, config.inputFile);
  if (path.relative(expected, await fs.realpath(file)) !== '' ||
      !(await fs.lstat(path.dirname(workspace))).isDirectory() || !(await fs.lstat(workspace)).isDirectory()) {
    throw new Error('Input must be an ordinary workspace file.');
  }
  const info = await fs.lstat(file);
  const limit = Math.min(16 * 1024 * 1024, store.require('policy', 'company').maxArtifactBytes);
  assert(info.isFile() && info.nlink === 1 && info.size <= limit, 'INPUT', 'Invalid standalone input.');
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = await handle.stat();
    assert(before.ino === info.ino && before.dev === info.dev && before.isFile(), 'INPUT', 'File changed before reading.');
    const hash = createHash('sha256'), buffer = Buffer.alloc(64 * 1024);
    let bytes = 0;
    for (;;) {
      check();
      const { bytesRead } = await handle.read(buffer);
      if (!bytesRead) break;
      bytes += bytesRead;
      assert(bytes <= limit, 'INPUT', 'Input exceeds maximum size.');
      hash.update(buffer.subarray(0, bytesRead));
    }
    const after = await handle.stat();
    assert(bytes === before.size && after.size === bytes && after.ctimeMs === before.ctimeMs, 'INPUT', 'Input changed while reading.');
    return { sha256: hash.digest('hex'), bytes };
  } finally {
    try { await handle.close(); }
    catch (cause) {
      throw Object.assign(new Error('File cleanup could not be confirmed; the node must stop.', { cause }), { code: 'NODE_CLEANUP_UNKNOWN' });
    }
  }
}

export async function runNode(context, { signal, onReady } = {}) {
  const { config, store } = context, sessionId = randomUUID();
  // Exclusively held throughout all work, including pending reads and terminal publication.
  // Only this trusted process reads files. It never launches a child or delegates operations.
  const guard = new DatabaseSync(path.join(config.dataDir, 'standalone-node-lock.sqlite'));
  try {
    try { guard.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE'); }
    catch (error) {
      if (isBusyError(error)) throw new Error('The registered node already holds its execution lock.');
      throw error;
    }
    let heartbeat = 0;
    const stopping = () => signal?.aborted || store.get('standaloneServices', 'node')?.stopRequested === sessionId;
    const beat = () => {
      if (Date.now() < heartbeat) return;
      heartbeat = Date.now() + 500;
      store.put(registrations, { id: config.nodeId, sessionId, capabilities: [capability], seenAt: Date.now() });
    };
    store.transaction(() => {
      store.put('standaloneServices', { id: 'node', sessionId });
      beat();
      // Having acquired the same OS-backed lock proves the preceding node can do no more work.
      // Terminal rows are never replayed; an interrupted read owned no external side effects.
      for (const old of store.list(jobs).filter(job => job.status === 'running' && job.contract.nodeId === config.nodeId)) {
        finishJob(context, old, 'stopped');
      }
    });
    onReady?.();
    while (!stopping()) {
      beat();
      const job = store.transaction(() => {
        const row = store.db.prepare("SELECT id FROM entities WHERE collection='standaloneJobs' AND json_extract(body,'$.status')='queued' ORDER BY rowid LIMIT 1").get();
        if (!row) return null;
        const queued = store.require(jobs, row.id);
        if (!authorized(context, queued)) { finishJob(context, queued, 'stopped'); return null; }
        return store.put(jobs, { ...queued, status: 'running', sessionId }, queued.revision);
      });
      if (!job) { await delay(pollMs); continue; }
      let stopped = false, details = {};
      const check = () => {
        beat();
        const current = store.require(jobs, job.id);
        if (stopping() || current.cancelRequested || !authorized(context, current)) {
          stopped = true; throw new Error('Stop requested.');
        }
      };
      try {
        check();
        if (job.contract.execution.kind === 'work') details = await hashInput(context, job, check);
      } catch (error) {
        // Leave the claimed row intact: only a subsequent exclusive node session can prove this one stopped.
        if (error.code === 'NODE_CLEANUP_UNKNOWN') throw error;
        if (!stopped) details = { inputUnavailable: true };
      }
      store.transaction(() => {
        const current = store.require(jobs, job.id);
        assert(current.status === 'running' && current.sessionId === sessionId && current.key === job.key, 'IDENTITY', 'Node ownership changed.');
        const cancelled = stopped || stopping() || current.cancelRequested || !authorized(context, current);
        finishJob(context, current, cancelled ? 'stopped' : 'completed', cancelled ? {} : details);
      });
    }
  } finally {
    try {
      if (store.get('standaloneServices', 'node')?.sessionId === sessionId) {
        store.transaction(() => {
          store.remove('standaloneServices', 'node');
          store.put(registrations, { ...store.require(registrations, config.nodeId), seenAt: 0 });
        });
      }
    } finally { guard.close(); }
  }
}
