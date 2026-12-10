import path from 'node:path';
import { digest, now } from '../core/util.js';
import { executionIdentity, validExecution, unknownExecution } from '../runtime/execution-receipt.js';
import { capability } from './config.js';

export const jobs = 'standaloneJobs';
export const registrations = 'standaloneNodes';
export const providerName = config => 'standalone:' + config.nodeId;
export const pollMs = 100;
export const offlineMs = 2500;

export function supports(context, task) {
  const { store, installation, config } = context;
  const goal = store.get('goals', task.goalId), project = store.get('projects', task.projectId);
  return goal?.projectId === installation.projectId && task.projectId === installation.projectId &&
    goal.templateId === installation.templateId && goal.templateSnapshot?.version === 1 && project?.mode === 'copy' &&
    project.repoRoot === config.projectRoot && !project.preparation && !project.checks?.length &&
    ['plan', 'work'].includes(task.kind) && !task.checkIds?.length &&
    (task.kind === 'plan' || task.origin?.kind === 'manager-plan' && task.origin.planKey === 'sha256') &&
    task.workspace?.mode === 'copy' && path.resolve(task.workspace.path) === path.join(config.dataDir, 'workspaces', task.id);
}

export function identity(context, attempt) {
  const execution = executionIdentity({ id: providerName(context.config), model: capability, runtime: 'runner' }, {
    mode: 'task', attemptId: attempt.id, contextKey: attempt.contextKey, generation: attempt.taskGeneration, kind: attempt.kind });
  const contract = { installationId: context.installation.instanceId, nodeId: context.config.nodeId, projectId: context.installation.projectId,
    goalId: attempt.goalId, taskId: attempt.taskId, contractVersion: attempt.goalContractVersion, execution };
  return { contract, key: digest(contract) };
}

export function matches(context, job, attempt) {
  if (!attempt || !job || !validExecution(attempt.execution)) return false;
  const ref = attempt.execution;
  if (ref.attemptId !== attempt.id || ref.contextKey !== attempt.contextKey || ref.generation !== attempt.taskGeneration || ref.kind !== attempt.kind) return false;
  const expected = identity(context, attempt);
  return expected.key === job.key && expected.key === attempt.nodeJobKey && digest(job.contract) === expected.key &&
    digest(attempt.execution) === digest(expected.contract.execution) &&
    attempt.provider === expected.contract.execution.provider && attempt.model === capability;
}

export function authorized(context, job) {
  const { store } = context, { contract } = job;
  const attempt = store.get('attempts', contract.execution.attemptId), task = store.get('tasks', contract.taskId);
  const goal = task && store.get('goals', task.goalId);
  return matches(context, job, attempt) && task && supports(context, task) && task.activeAttemptId === attempt.id &&
    task.generation === attempt.taskGeneration && (goal.contractVersion ?? 1) === attempt.goalContractVersion &&
    ['running', 'reconciling'].includes(task.status) && !task.stopRequested && !task.contractObsolete &&
    !['cancelled', 'archived', 'deleted'].includes(goal.status) &&
    (!goal.executionControl || goal.executionControl.mode === 'after-current') &&
    (!store.require('policy', 'company').paused || store.require('policy', 'company').pauseMode === 'after-current');
}

export function finishJob(context, job, status, details = {}) {
  const receipt = { runKey: job.key, sessionId: job.sessionId ?? null, nodeId: context.config.nodeId,
    status, cleanupConfirmed: true, finishedAt: now(), ...details };
  return context.store.put(jobs, { ...job, status, receipt }, job.revision);
}

export function factFor(context, attempt) {
  const job = context.store.get(jobs, attempt.id);
  if (!job && !attempt.execution && !attempt.nodeJobKey && !attempt.childId && !attempt.hostCheck) {
    // A grant and the attempt identity commit in one SQLite transaction. Before that a node cannot receive work.
    return { status: 'stopped', cleanupConfirmed: true, reason: 'No node assignment was committed.' };
  }
  if (!matches(context, job, attempt)) return unknownExecution('Standalone assignment or execution identity is missing or mismatched.');
  const receipt = job.receipt;
  if (!receipt || receipt.runKey !== job.key || receipt.sessionId !== job.sessionId || receipt.nodeId !== context.config.nodeId ||
      receipt.status !== job.status || !receipt.cleanupConfirmed || !Number.isFinite(Date.parse(receipt.finishedAt))) {
    return unknownExecution('The registered node has not confirmed termination for this exact execution.');
  }
  if (receipt.status === 'stopped') return { status: 'stopped', cleanupConfirmed: true, reason: 'Verified standalone stop receipt.' };
  if (receipt.status !== 'completed' || !job.sessionId) return unknownExecution('Invalid standalone terminal status.');
  let result;
  const file = context.config.inputFile;
  if (receipt.inputUnavailable) result = { outcome: 'blocked', kind: 'human', reason: 'The registered input could not be safely read.',
    question: 'Restore the regular file ' + file + ' in dataDir/workspaces/' + attempt.taskId + ', then answer this interaction to retry the same task.' };
  else if (attempt.kind === 'plan') result = { outcome: 'planned', summary: 'Verify the configured file in an isolated workspace.', tasks: [
    { key: 'sha256', title: 'Compute SHA-256 of ' + file, description: 'Hash the authorized project file and deliver its exact bytes.',
      acceptance: 'File and computed SHA-256 match.', dependencies: [] }] };
  else if (attempt.kind === 'work' && /^[a-f0-9]{64}$/.test(receipt.sha256) && Number.isSafeInteger(receipt.bytes) && receipt.bytes >= 0) {
    result = { outcome: 'completed', summary: file + ' SHA-256 ' + receipt.sha256,
      artifacts: [{ path: file, title: file }] };
  } else return unknownExecution('Incomplete standalone result.');
  return { status: 'completed', cleanupConfirmed: true, finishedAt: receipt.finishedAt, result, reason: 'Verified standalone terminal receipt.' };
}
