import test from 'node:test';
import { memberFixture } from './member-fixture.js';
import { captureGoalEvents } from './event-bridge-fixture.js';
import { reminderFor } from '../src/host/reminder-events.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Company } from '../src/core/domain.js';
import { Store } from '../src/core/store.js';
import { createRoutes } from '../src/host/http.js';
import { createAgentApi } from '../src/host/agent-api.js';
import { Engine } from '../src/runtime/engine.js';
import { cleanupError } from '../src/runtime/owned-process.js';
import { acquireBareDeliveryFence, bareFenceRef, releaseBareDeliveryFence } from '../src/runtime/bare-delivery-target.js';
import { inside, run, WorkspaceManager } from '../src/runtime/workspaces.js';
import { applyBackup, planBackup } from '../scripts/backup.mjs';
import { restoreBackup } from '../scripts/restore-backup.mjs';
import { buildHost } from '../scripts/host-bundle.mjs';
import { fixture, gitProject, hostedWindows, taskWaitDiagnostics, until } from './helpers.js';
import { fixtureCommandLabel, tracedRun, traceFixtureWorkspace } from './fixture-trace.js';
import { SYSTEM } from '../src/core/util.js';

const basisRef = 'refs/heads/delivery';
const binary = Buffer.from([0, 8, 255, 128]);
const receipt = (file, fields) => fs.writeFile(file, JSON.stringify({ confirmed: true, ...fields }));
const sourceStatus = cwd => git(cwd, 'status', '--porcelain', '--', '.', ':(exclude).acms');
async function absent(cwd, ref) {
  const result = await run('git', ['rev-parse', '--verify', '--quiet', ref], cwd);
  assert.equal(result.code, 1, `Expected ${ref} to be absent`);
}

async function git(cwd, ...args) {
  const output = await run('git', args, cwd);
  assert.equal(output.code, 0, output.stderr);
  return output.stdout.trim();
}

function ownerRoutes(runtime, registered = createRoutes(runtime)) {
  const handlers = new Map(registered.map(route => [route.path, route]));
  const post = (route, body) => handlers.get(`/api/acms/${route}`).fetch(new Request(`http://127.0.0.1/api/acms/${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }));
  return {
    preview: input => post('composition/merge-preview', input),
    archive: input => post('composition/archive', input),
    command: (name, args) => post('command', { name, args, requestId: randomUUID() }),
    saveProject: args => post('command', { name: 'project.save', args, requestId: randomUUID() }),
    decision: (action, args, requestId = randomUUID()) => post('command', { name: `goal.candidate_merge.${action}`, args, requestId }),
  };
}

async function success(response) {
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body.value ?? body;
}

async function failure(response, code, status = 409) {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  assert.equal(body.error.code, code, body.error.message);
  return body.error;
}

async function setup(t, { review, autoMerge = false, deliveryApproval = false, templateApproval = false, linked = false, nested = false } = {}) {
  let revisionFeedback;
  const f = await fixture(t, async input => {
    const cwd = input.task.workspace.path;
    if (input.task.kind === 'review') {
      if (!autoMerge) assert.deepEqual(await fs.readFile(path.join(cwd, 'raw.bin')), binary);
      review.entered.resolve();
      await review.release.promise;
      return { outcome: 'reviewed', decision: 'approve', summary: 'Reviewed exact binary candidate' };
    }
    if (deliveryApproval) await fs.rm(path.join(cwd, 'obsolete.txt'), { force: true });
    else await fs.unlink(path.join(cwd, 'obsolete.txt'));
    if (input.task.generation > 1) revisionFeedback = input.prompt;
    await fs.writeFile(path.join(cwd, 'README.md'), input.task.generation > 1 ? '# Revised and checked\n' : '# Checked update\n');
    await fs.writeFile(path.join(cwd, 'raw.bin'), binary);
    if (nested) {
      await fs.mkdir(path.join(cwd, 'assets'), { recursive: true });
      await fs.writeFile(path.join(cwd, 'assets', 'candidate.txt'), 'checked candidate');
    }
    return { outcome: 'completed', artifacts: [{ path: 'raw.bin' }] };
  });
  await fs.writeFile(path.join(f.source, 'obsolete.txt'), 'baseline file');
  const checks = [{ id: 'binary-check', command: process.execPath, args: ['-e', `const fs=require('node:fs');
    if (fs.existsSync('obsolete.txt') || !fs.readFileSync('raw.bin').equals(Buffer.from([0,8,255,128]))) process.exit(4);`] }];
  const base = (await gitProject(f, checks)).trim();
  await git(f.source, 'branch', 'delivery');
  const source = linked ? path.join(f.root, 'linked-project') : f.source;
  if (linked) await git(f.source, 'worktree', 'add', source, 'delivery');
  const project = linked ? f.command('project.save', { name: 'Linked delivery project', repoRoot: source, mode: 'git', checks, autoMerge, deliveryApproval })
    : f.command('project.save', { id: f.project.id, autoMerge, ...(deliveryApproval ? { deliveryApproval } : {}) });
  const templateId = review ? 'base' : f.template.id;
  if (templateApproval) f.command('workflow.publish', { id: templateId, deliveryApproval: true });
  const goal = f.command('goal.create', { projectId: project.id, templateId, plan: false,
    title: 'Owner acceptance', description: 'Assemble verified Git changes', acceptance: 'Merge the exact accepted source tree',
    ...(autoMerge || deliveryApproval ? {} : { deliveryMode: 'git-composite' }) });
  const task = f.task({ goalId: goal.id });
  const trace = traceFixtureWorkspace(f.workspaces);

  let beforeApply, afterGuard, afterApply;
  let applyCalls = 0;
  f.workspaces.runIntegrationCommand = f.workspaces.runDeliveryCheck = (command, args, cwd, options) =>
    trace.observe(fixtureCommandLabel(command, args), async span => {
      const apply = args.includes('update-ref') && args.includes('--stdin');
      if (apply) {
        span.stage = 'before-apply';
        await beforeApply?.();
      }
      span.stage = 'guard';
      try { options.beforeStart?.(command); }
      catch (error) {
        span.stage = 'no-start-receipt';
        await receipt(options.cleanupReceipt, { exitCode: 1, notStarted: true });
        span.cleanupConfirmed = true;
        throw error;
      }
      if (apply) {
        span.stage = 'after-guard';
        await afterGuard?.();
        applyCalls++;
      }
      const result = await tracedRun(span, command, args, cwd, options);
      if (apply) {
        span.stage = 'after-apply';
        await afterApply?.(result, options.cleanupReceipt);
      }
      if (options.cleanupReceipt) {
        span.stage = 'cleanup-receipt';
        await receipt(options.cleanupReceipt, { exitCode: result.code ?? 1 });
        span.cleanupConfirmed = true;
      }
      return { ...result, cleanupConfirmed: true };
    });
  const current = () => f.store.require('goals', goal.id);
  const snapshot = () => f.company.snapshot().goals.find(row => row.id === goal.id);
  const diagnostics = () => {
    const goalState = current(), request = goalState.candidateMerge, reviewState = snapshot().reviewSummary;
    return { ...taskWaitDiagnostics(f, task.id)(), goalStatus: goalState.status,
      review: reviewState && { status: reviewState.status, passed: reviewState.passed },
      candidateMerge: request && { status: request.status, recoveryRequested: !!request.recoveryRequested,
        stopRequested: !!request.stopRequested },
      integrations: f.store.list('integrations').filter(record => record.goalId === goal.id).slice(-8).map(record => ({
        phase: record.phase, commandPending: !!record.commandId, inspectionPending: !!record.inspectionCommandId,
      })),
      trace: trace.read() };
  };
  const checkWork = () => {
    const failed = f.store.list('integrations').some(record => record.goalId === goal.id && !record.candidateMergeId && ['failed', 'blocked'].includes(record.phase));
    const attempted = f.store.list('attempts').some(record => record.goalId === goal.id && record.status === 'failed');
    if (failed || attempted) assert.fail(JSON.stringify(diagnostics()));
  };
  const ready = (timeout = 75000) => until(() => {
    checkWork();
    return current().status === 'succeeded' && snapshot().finalComposition;
  }, timeout, diagnostics);
  const routes = ownerRoutes(f);
  const preview = (selectedBasis = basisRef, targetMode) => routes.preview({ goalId: goal.id, version: current().composition?.version,
    deliveryHash: f.company.deliveryHash(goal.id), basisRef: selectedBasis, targetMode });
  const confirmArgs = request => ({ id: goal.id, previewId: request.id, version: request.selection.version,
    deliveryHash: request.selection.deliveryHash, basisHead: request.basisHead, basisRef: request.basisRef, targetRef: request.targetRef,
    ...(['bare', 'checkout'].includes(request.targetMode) ? { targetMode: request.targetMode, targetRoot: request.targetRoot } : {}) });
  const waitMerge = status => until(() => {
    const request = current().candidateMerge;
    if (request?.status === status) return request;
    if (request?.status === 'failed' || request?.status === 'cancelled') assert.fail(JSON.stringify(diagnostics()));
  }, 75000, diagnostics);
  return { f, project, goal, task, base, source, current, snapshot, diagnostics, checkWork, routes, preview, confirmArgs, ready, waitMerge,
    revisionFeedback: () => revisionFeedback,
    applyCalls: () => applyCalls, beforeApply: hook => { beforeApply = hook; }, afterGuard: hook => { afterGuard = hook; }, afterApply: hook => { afterApply = hook; } };
}

async function createBare(f, name = 'receiver.git') {
  const target = path.join(f.root, name);
  await git(f.root, 'init', '--bare', '-b', 'main', target);
  await git(f.source, 'push', '--', target, 'HEAD:refs/heads/main', 'HEAD:refs/heads/delivery');
  return fs.realpath(target);
}

async function setupBare(t, options) {
  const s = await setup(t, options);
  const target = await createBare(s.f);
  const approved = await success(await s.routes.saveProject({ id: s.f.project.id, deliveryRepoRoot: target }));
  assert.equal(approved.deliveryRepository.targetRoot, target);
  assert(approved.deliveryRepository.targetIdentity);
  return { ...s, target, approved, previewBare: () => s.preview(basisRef, 'bare') };
}

async function absentFences(target) {
  assert(!(await fs.readdir(target)).some(name => /ACMS_FENCE|^(?:worktrees|index\.lock)$/.test(name)));
}

const approvalArgs = (scenario, request, reason) => ({ ...scenario.confirmArgs(request), approvalFingerprint: request.approvalFingerprint, reason });

test('owner updates the checked-out branch, index and files from the reviewed candidate once', async t => {
  const review = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  const s = await setup(t, { review, deliveryApproval: true, linked: true, nested: true });
  const { f, source, base, routes } = s;
  await f.start();
  try {
    let reviewing = false;
    review.entered.promise.then(() => { reviewing = true; });
    await until(() => { s.checkWork(); return reviewing; }, 75000, s.diagnostics);
    await failure(await s.preview(basisRef, 'checkout'), 'CANDIDATE_NOT_READY');
    assert.equal(await git(source, 'rev-parse', 'HEAD'), base);
  } finally { review.release.resolve(); }
  await s.ready();
  const preview = () => s.preview(basisRef, 'checkout');
  await failure(await s.preview('refs/heads/main', 'checkout'), 'TARGET_CHANGED');
  const refused = await success(await preview());
  await success(await routes.decision('reject', approvalArgs(s, refused, 'Keep original checkout')));
  assert.equal(await git(source, 'rev-parse', 'HEAD'), base);
  assert.equal(await fs.readFile(path.join(source, 'obsolete.txt'), 'utf8'), 'baseline file');
  const chosen = await success(await preview());
  const approve = approvalArgs(s, chosen, 'Apply exact checked-out delivery');
  await failure(await routes.decision('approve', { ...approve, targetMode: 'bare' }), 'STALE_CANDIDATE_CONFIRMATION');
  await fs.writeFile(path.join(source, 'local.txt'), 'owner notes');
  await fs.mkdir(path.join(source, 'assets'));
  await fs.writeFile(path.join(source, 'assets', 'notes.txt'), 'owner sibling');
  await success(await routes.decision('approve', approve));
  const result = (await s.waitMerge('applied')).result;
  assert(result.checkoutVerified);
  assert.equal(await git(source, 'rev-parse', 'HEAD'), result.integratedCommit);
  assert.equal(await git(source, 'write-tree'), chosen.selection.tree);
  assert.deepEqual(await fs.readFile(path.join(source, 'raw.bin')), binary);
  await assert.rejects(fs.stat(path.join(source, 'obsolete.txt')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(source, 'local.txt'), 'utf8'), 'owner notes');
  assert.equal(await fs.readFile(path.join(source, 'assets', 'notes.txt'), 'utf8'), 'owner sibling');
  assert.equal(await fs.readFile(path.join(source, 'assets', 'candidate.txt'), 'utf8'), 'checked candidate');
  assert.equal(await git(f.source, 'rev-parse', 'HEAD'), base);
  await success(await routes.decision('approve', approve));
  assert.equal(s.applyCalls(), 1);
  const same = await success(await preview());
  await success(await routes.decision('approve', approvalArgs(s, same, 'Already applied')));
  assert.equal((await s.waitMerge('applied')).result.proof, 'target-tree');
  assert.equal(s.applyCalls(), 1);
});

test('checked-out delivery preserves staged, hidden and ignored owner changes', async t => {
  const s = await setup(t);
  const { f, source, base, routes } = s;
  await f.start();
  await s.ready();
  const preview = () => s.preview('refs/heads/main', 'checkout');
  const chosen = await success(await preview());
  await fs.writeFile(path.join(source, 'README.md'), 'owner edit');
  await git(source, 'add', '--', 'README.md');
  await failure(await routes.decision('confirm', s.confirmArgs(chosen)), 'TARGET_CHANGED');
  assert.equal(await git(source, 'show', ':README.md'), 'owner edit');
  await git(source, 'restore', '--staged', '--', 'README.md');
  await git(source, 'update-index', '--assume-unchanged', 'README.md');
  await failure(await preview(), 'TARGET_CHANGED');
  assert.equal(await fs.readFile(path.join(source, 'README.md'), 'utf8'), 'owner edit');
  await git(source, 'update-index', '--no-assume-unchanged', 'README.md');
  await git(source, 'restore', '--', 'README.md');
  await fs.appendFile(path.join(source, '.git/info/exclude'), '\nraw.bin\n');
  s.afterGuard(() => fs.writeFile(path.join(source, 'raw.bin'), 'ignored local content'));
  await success(await routes.decision('confirm', s.confirmArgs(chosen)));
  await s.waitMerge('reconciling');
  assert.equal(await git(source, 'rev-parse', 'HEAD'), base);
  assert.equal(await git(source, 'diff', '--cached', '--name-only'), '');
  assert.equal(await fs.readFile(path.join(source, 'raw.bin'), 'utf8'), 'ignored local content');
  assert.equal(await fs.readFile(path.join(source, 'obsolete.txt'), 'utf8'), 'baseline file');
  await fs.rename(path.join(source, 'raw.bin'), path.join(source, 'owner-saved.bin'));
  await success(await routes.decision('reconcile', { id: s.goal.id, previewId: chosen.id }));
  await until(() => s.current().candidateMerge.status === 'failed', 75000, s.diagnostics);
});

test('a checked-out delivery rechecks partial checkout and owner edits after restart without replaying the write', async t => {
  const s = await setup(t);
  const { f, source, base, routes } = s;
  await f.start();
  await s.ready();
  const chosen = await success(await s.preview('refs/heads/main', 'checkout'));
  let cleanupFile;
  s.afterGuard(async () => {
    const record = f.store.list('integrations').find(row => row.candidateMergeId === chosen.id);
    // Reproduce the durable on-disk state between Git's prepared checkout and ref commit.
    await git(source, 'read-tree', '-u', '-m', base, record.integratedCommit);
    cleanupFile = path.join(f.dataDir, 'integration-receipts', record.commandId + '.json');
    throw cleanupError('fixture interrupted before ref commit');
  });
  await success(await routes.decision('confirm', s.confirmArgs(chosen)));
  await s.waitMerge('reconciling');
  await f.engine.stop();
  await receipt(cleanupFile, { exitCode: 1 });
  await f.engine.start();
  await until(() => s.current().candidateMerge.reason?.includes('索引与工作文件'), 75000, s.diagnostics);
  assert.equal(await git(source, 'rev-parse', 'HEAD'), base);
  assert.equal(await git(source, 'write-tree'), chosen.selection.tree);
  await fs.writeFile(path.join(source, 'README.md'), 'owner edit during recovery');
  await success(await routes.decision('reconcile', { id: s.goal.id, previewId: chosen.id }));
  await until(() => !s.current().candidateMerge.recoveryRequested, 75000, s.diagnostics);
  assert.equal(await fs.readFile(path.join(source, 'README.md'), 'utf8'), 'owner edit during recovery');
  assert.equal(s.current().candidateMerge.status, 'reconciling');
  await fs.rename(path.join(source, 'README.md'), path.join(source, 'owner-saved.txt'));
  await git(source, 'restore', '--source=HEAD', '--staged', '--worktree', '--', 'README.md', 'raw.bin', 'obsolete.txt');
  // The old index may still be intact while the first newly added file has
  // been written. It must be accounted for even when Git ignores it.
  await fs.appendFile(path.join(source, '.git/info/exclude'), '\nraw.bin\n');
  await fs.writeFile(path.join(source, 'raw.bin'), binary);
  await success(await routes.decision('reconcile', { id: s.goal.id, previewId: chosen.id }));
  await until(() => !s.current().candidateMerge.recoveryRequested, 75000, s.diagnostics);
  assert.equal(s.current().candidateMerge.status, 'reconciling');
  assert.deepEqual(await fs.readFile(path.join(source, 'raw.bin')), binary);
  await fs.writeFile(path.join(source, 'owner-commit.txt'), 'later independent commit');
  await git(source, 'add', '--', 'owner-commit.txt');
  await git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-m', 'Later owner work');
  const later = await git(source, 'rev-parse', 'HEAD');
  await success(await routes.decision('reconcile', { id: s.goal.id, previewId: chosen.id }));
  await until(() => !s.current().candidateMerge.recoveryRequested, 75000, s.diagnostics);
  assert.equal(s.current().candidateMerge.status, 'reconciling');
  assert.deepEqual(await fs.readFile(path.join(source, 'raw.bin')), binary);
  await fs.rename(path.join(source, 'raw.bin'), path.join(source, 'owner-saved.bin'));
  await success(await routes.decision('reconcile', { id: s.goal.id, previewId: chosen.id }));
  await until(() => s.current().candidateMerge.status === 'failed', 75000, s.diagnostics);
  assert.equal(await fs.readFile(path.join(source, 'owner-saved.txt'), 'utf8'), 'owner edit during recovery');
  assert.equal(await git(source, 'rev-parse', 'HEAD'), later);
  assert.equal(s.applyCalls(), 0);
});

test('a late checkout to another branch at the same HEAD cannot redirect the approved delivery', async t => {
  const s = await setup(t);
  const { f, source, base, routes } = s;
  await f.start();
  await s.ready();
  const chosen = await success(await s.preview('refs/heads/main', 'checkout'));
  s.afterGuard(() => git(source, 'switch', 'delivery'));
  await success(await routes.decision('confirm', s.confirmArgs(chosen)));
  await s.waitMerge('reconciling');
  assert.equal(await git(source, 'symbolic-ref', 'HEAD'), basisRef);
  assert.equal(await git(source, 'rev-parse', 'main'), base);
  assert.equal(await git(source, 'rev-parse', 'delivery'), base);
  assert.equal(await git(source, 'write-tree'), chosen.basisTree);
  await assert.rejects(fs.stat(path.join(source, 'raw.bin')), { code: 'ENOENT' });
  await git(source, 'switch', 'main');
  await success(await routes.decision('reconcile', { id: s.goal.id, previewId: chosen.id }));
  await until(() => s.current().candidateMerge.status === 'failed', 75000, s.diagnostics);
  assert.equal(s.applyCalls(), 1);
});

async function checkpointReader(t, { f, goal }) {
  const { token } = f.command('agentCredential.create', { name: 'Delivery monitor', projectIds: [goal.projectId],
    goalIds: [goal.id], commands: ['status.read', 'events.read'] });
  const api = createAgentApi(f);
  await api.start();
  t.after(() => api.close());
  return async version => {
    const response = await fetch(api.baseUrl + '/checkpoint' + (version ? '?ifVersion=' + version : ''),
      { headers: { authorization: 'Bearer ' + token } });
    assert.equal(response.status, 200);
    return (await response.json()).value;
  };
}

test('a project approver previews and applies the exact checked candidate through the member portal', async t => {
  const s = await setup(t, { deliveryApproval: true });
  const { f, goal, project } = s;
  const portal = await memberFixture(t, f);
  const grants = [{ projectId: project.id, permissions: ['approve'] }];
  const member = await portal.join(grants);
  await f.start();
  await s.ready();
  const selected = (await portal.api(member.session, null, { projectId: project.id })).goals.find(g => g.id === goal.id).candidate;
  const preview = await portal.api(member.session, { action: 'preview', goalId: goal.id, version: selected.version,
    deliveryHash: selected.deliveryHash, basisRef });
  const { status, summary, checks, ...subject } = preview;
  assert.equal(status, 'previewed');
  assert(checks.length > 0);
  assert(summary.total > 0);
  await absent(f.source, preview.targetRef);
  const write = { action: 'command', name: 'goal.candidate_merge.approve', requestId: randomUUID(),
    args: { id: goal.id, ...subject, reason: '已核对本次候选和目标分支' } };
  await portal.api(member.session, write);
  await s.waitMerge('applied');
  assert.equal(await git(f.source, 'rev-parse', preview.targetRef + '^{tree}'), selected.tree);
  const audit = f.store.require('deliveryApprovals', preview.previewId);
  assert.deepEqual(audit.by, {kind:'member',id:member.member.id});
  assert.equal(audit.fingerprint, preview.approvalFingerprint);
});

test('required delivery approval audits the exact new branch and survives restart without writing early', async t => {
  const s = await setup(t, { deliveryApproval: true });
  const { f, base, routes, preview } = s;
  const checkpoint = await checkpointReader(t, s);
  assert.deepEqual(s.goal.deliveryApproval, { project: true, template: false });
  assert.equal(s.goal.deliveryMode, 'git-composite');
  assert.equal(s.goal.planApproval, undefined);
  const subscription = captureGoalEvents(f.company, s.goal, ['decision', 'delivery']);
  await f.start();
  await s.ready();
  const completed = f.store.db.prepare("SELECT type,goal_id,body FROM events WHERE goal_id=? AND type='goal.succeeded' ORDER BY seq DESC LIMIT 1").get(s.goal.id);
  const decision = reminderFor(f.company, completed, category => category === 'decisions');
  assert.deepEqual(decision.target, { goalId: s.goal.id });
  const [required, ...duplicates] = f.store.db.prepare("SELECT type,goal_id,body FROM events WHERE goal_id=? AND type='goal.delivery_approval.required'").all(s.goal.id);
  assert.equal(duplicates.length, 0);
  assert.equal(decision.key, reminderFor(f.company, required, () => true).key);
  await subscription.tick(); await subscription.tick(); await subscription.close();
  assert.deepEqual(subscription.messages.map(({ type, category }) => [type, category]),
    [['goal.succeeded', 'delivery'], ['goal.delivery_approval.required', 'decision']]);
  assert.equal(subscription.messages[1].deliveryHash, f.store.require('goals', s.goal.id).completedDeliveryHash);
  assert.equal(await git(f.source, 'rev-parse', 'HEAD'), base);
  const rejected = await success(await preview());
  assert.equal(rejected.selection.reviewId, null);
  await failure(await routes.decision('confirm', s.confirmArgs(rejected)), 'DELIVERY_APPROVAL_REQUIRED');
  await failure(await routes.decision('approve', approvalArgs(s, rejected, '')), 'INVALID_INPUT', 400);
  await success(await routes.decision('reject', approvalArgs(s, rejected, 'Use a different delivery branch')));
  await absent(f.source, rejected.targetRef);

  const pending = await success(await preview());
  assert.notEqual(pending.id, rejected.id);
  assert(pending.targetIdentity && pending.targetGitPaths);
  const accepted = approvalArgs(s, pending, 'Reviewed the candidate tree and target');
  await failure(await routes.decision('approve', { ...accepted, approvalFingerprint: rejected.approvalFingerprint }), 'STALE_CANDIDATE_CONFIRMATION');
  assert.throws(() => f.command('goal.candidate_merge.approve', accepted, SYSTEM), { code: 'OWNER_REQUIRED' });
  await success(await routes.command('company.pause', {}));
  const approvalRequestId = randomUUID();
  const [firstReceipt, concurrent] = await Promise.all([routes.decision('approve', accepted, approvalRequestId),
    routes.decision('approve', accepted)].map(async response => success(await response)));
  assert.equal(firstReceipt.status, 'queued');
  assert.deepEqual(concurrent, firstReceipt);
  await absent(f.source, pending.targetRef);
  await f.engine.stop();
  await f.engine.start();
  assert.equal(s.current().candidateMerge.status, 'queued');
  await absent(f.source, pending.targetRef);
  await success(await routes.command('company.resume', {}));
  const applied = await s.waitMerge('applied');
  assert.equal(await git(f.source, 'rev-parse', `${applied.targetRef}^{tree}`), pending.selection.tree);
  assert.equal(await git(f.source, 'rev-parse', 'HEAD'), base);
  const laterPreview = await success(await preview());
  assert.notEqual(laterPreview.id, pending.id);
  const delivery = (await checkpoint()).snapshot.delivery;
  assert.equal(delivery.hash, pending.selection.deliveryHash);
  assert.equal(delivery.candidate.matchesRecordedVerification, true);
  assert.equal(delivery.publication.id, laterPreview.id);
  assert.equal(delivery.publication.status, 'previewed');
  assert.equal(delivery.publication.appliedCommit, null);
  assert.equal(delivery.recentPublications[0].candidateMergeId, pending.id);
  assert.equal(delivery.recentPublications[0].appliedCommit, applied.result.integratedCommit);
  assert.deepEqual(await success(await routes.decision('approve', accepted, approvalRequestId)), firstReceipt);
  await failure(await routes.decision('approve', { ...accepted, targetRef: laterPreview.targetRef }, approvalRequestId), 'IDEMPOTENCY_CONFLICT');
  await failure(await routes.decision('approve', { ...accepted, targetRef: laterPreview.targetRef }), 'STALE_CANDIDATE_CONFIRMATION');
  assert.throws(() => f.command('goal.candidate_merge.approve', accepted, SYSTEM), { code: 'OWNER_REQUIRED' });
  assert.equal(s.current().candidateMerge.id, laterPreview.id);
  assert.equal(s.current().candidateMerge.status, 'previewed');
  await absent(f.source, laterPreview.targetRef);
  assert.equal(s.applyCalls(), 1);
  const [prior, approval] = f.store.list('deliveryApprovals');
  assert.deepEqual([prior.action, prior.reason], ['reject', 'Use a different delivery branch']);
  assert.deepEqual([approval.action, approval.fingerprint, approval.reason, approval.by.kind], ['approve', pending.approvalFingerprint, accepted.reason, 'owner']);
  assert.deepEqual(approval.subject.selection, pending.selection);
  assert.equal(approval.subject.targetIdentity, pending.targetIdentity);
  assert.equal(approval.subject.authorization, pending.policy);
  assert.equal(approval.subject.basisHead, base);
  const decisions = f.store.pageScoped({ goalIds: [s.goal.id], after: 0, limit: 200 }).entries.filter(event => event.type === 'goal.delivery_approval.decided');
  assert.equal(decisions.length, 2);
  assert.equal(decisions.at(-1).decision.reason, accepted.reason);
});

test('required delivery approval supports an authorized linked Git worktree and its common repository', async t => {
  const s = await setup(t, { deliveryApproval: true, linked: true });
  await s.f.start();
  await s.ready();
  const pending = await success(await s.preview());
  assert.notEqual(pending.targetGitPaths.gitDir, pending.targetGitPaths.commonDir);
  await success(await s.routes.decision('approve', approvalArgs(s, pending, 'Reviewed the linked project target')));
  await s.waitMerge('applied');
  assert.equal(await git(s.f.source, 'rev-parse', `${pending.targetRef}^{tree}`), pending.selection.tree);
  assert.equal(await git(s.source, 'rev-parse', 'HEAD'), s.base);
  assert.equal(await git(s.f.source, 'rev-parse', 'HEAD'), s.base);
  assert.equal(await sourceStatus(s.source), '');
});

test('required delivery approval refuses a replaced linked Git marker after the final application guard', async t => {
  const s = await setup(t, { deliveryApproval: true, linked: true });
  await s.f.start();
  await s.ready();
  const pending = await success(await s.preview());
  const marker = path.join(s.source, '.git');
  const held = path.join(s.source, '.git-original-marker');
  const bytes = await fs.readFile(marker);
  s.afterGuard(async () => {
    await fs.rename(marker, held);
    await fs.writeFile(marker, bytes, { flag: 'wx' });
  });
  s.afterApply(async result => {
    try {
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /Git 目录身份已变化/);
      await absent(s.source, pending.targetRef);
    } finally { await fs.rename(held, marker); }
  });
  await success(await s.routes.decision('approve', approvalArgs(s, pending, 'Approved only the original Git identity')));
  assert.match((await s.waitMerge('failed')).reason, /Git 目录身份已变化/);
  await absent(s.f.source, pending.targetRef);
  assert.equal(await git(s.source, 'rev-parse', 'HEAD'), s.base);
  assert.deepEqual(await fs.readFile(marker), bytes);
});

test('required delivery approval for a bare branch waits for AI review and rejects a changed HEAD or authorization', async t => {
  const review = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  const s = await setupBare(t, { review, deliveryApproval: true });
  const checkpoint = await checkpointReader(t, s);
  const originalRefs = await git(s.target, 'show-ref');
  try {
    await s.f.start();
    let entered = false;
    review.entered.promise.then(() => { entered = true; });
    await until(() => { s.checkWork(); return entered; }, 75000, s.diagnostics);
    const delivery = (await checkpoint()).snapshot.delivery;
    assert.equal(delivery.finalReview.passed, null);
    assert.equal(delivery.finalReview.matchesCurrentDelivery, true);
    await failure(await s.previewBare(), 'CANDIDATE_NOT_READY');
    assert.equal(await git(s.target, 'show-ref'), originalRefs);
    assert.equal(s.f.store.list('deliveryApprovals').length, 0);
  } finally { review.release.resolve(); }
  const reviewed = await s.ready();
  const old = await success(await s.previewBare());
  assert.equal(old.selection.reviewId, reviewed.reviewId);
  const differentHead = await git(s.target, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit-tree', old.basisTree, '-p', s.base, '-m', 'Advance delivery HEAD');
  await git(s.target, 'update-ref', basisRef, differentHead, s.base);
  await failure(await s.routes.decision('approve', approvalArgs(s, old, 'Approve previous HEAD')), 'TARGET_CHANGED');
  const revokedTarget = await success(await s.previewBare());
  const beforeRevocation = await checkpoint();
  assert.equal(beforeRevocation.snapshot.delivery.finalReview.id, reviewed.reviewId);
  assert.equal(beforeRevocation.snapshot.delivery.finalReview.passed, true);
  assert.equal(beforeRevocation.snapshot.delivery.publication.matchesCurrentProjectPolicy, true);
  await success(await s.routes.saveProject({ id: s.project.id, deliveryRepoRoot: null }));
  const afterRevocation = await checkpoint(beforeRevocation.version);
  assert.equal(afterRevocation.unchanged, false);
  assert.equal(afterRevocation.snapshot.delivery.publication.matchesCurrentProjectPolicy, false);
  assert.doesNotMatch(JSON.stringify(afterRevocation), /targetRoot|targetGitPaths|repoRoot|cleanupReceipt/);
  await failure(await s.routes.decision('approve', approvalArgs(s, revokedTarget, 'Approve revoked repository')), 'STALE_CANDIDATE_CONFIRMATION');
  await success(await s.routes.saveProject({ id: s.project.id, deliveryRepoRoot: s.target }));
  const current = await success(await s.previewBare());
  await success(await s.routes.decision('approve', approvalArgs(s, current, 'Approve current verified HEAD')));
  assert.equal(s.f.store.list('deliveryApprovals').length, 1);
  const merged = await s.waitMerge('applied');
  assert.equal(await git(s.target, 'rev-parse', `${basisRef}^`), differentHead);
  assert.equal(await git(s.target, 'rev-parse', `${basisRef}^{tree}`), merged.selection.tree);
  assert.equal(await git(s.f.source, 'rev-parse', 'HEAD'), s.base);
});

test('required delivery approval returns a candidate across targets and rechecks, then permits an owner-authorized revision', async t => {
  const s = await setupBare(t, { deliveryApproval: true });
  const { f } = s;
  await f.start();
  await s.ready();
  const old = await success(await s.preview());
  const reason = 'Update the README before release';
  const returned = await success(await s.routes.decision('revise', approvalArgs(s, old, reason)));
  assert.equal(returned.status, 'returned');
  assert.equal(f.adapter.calls.filter(call => call.task.kind === 'work').length, 1);
  await absent(f.source, old.targetRef);
  await failure(await s.routes.decision('approve', approvalArgs(s, old, 'Bypass the revision')), 'CONFLICT');
  await failure(await s.previewBare(), 'DELIVERY_REVISION_REQUIRED');
  await success(await s.routes.command('goal.composition.recheck', { id: s.goal.id }));
  assert.equal((await s.ready()).version, old.selection.version);
  await failure(await s.preview(), 'DELIVERY_REVISION_REQUIRED');
  await failure(await s.previewBare(), 'DELIVERY_REVISION_REQUIRED');
  const worker = await success(await s.routes.command('agent.save', { name: 'Reviser', role: 'worker', provider: 'simulation' }));
  await success(await s.routes.command('task.edit', { id: s.task.id, patch: { description: 'Update the documentation', agentId: worker.id } }));
  assert.notEqual((await s.ready()).version, old.selection.version);
  assert.match(JSON.stringify(s.revisionFeedback()), new RegExp(reason));
  const revised = await success(await s.previewBare());
  await success(await s.routes.decision('approve', approvalArgs(s, revised, 'Verified the revised README')));
  await s.waitMerge('applied');
  assert.equal(await git(s.target, 'show', `${basisRef}:README.md`), '# Revised and checked');
  assert.equal(f.store.get('deliveryApprovals', old.id).reason, reason);
});

test('delivery approval is independently snapshotted from a project or published template', async t => {
  const s = await setup(t);
  const { f, routes } = s;
  assert.equal(s.goal.deliveryApproval, undefined);
  const template = await success(await routes.command('workflow.publish', { id: f.template.id, deliveryApproval: true }));
  const args = { projectId: s.project.id, title: 'Template approves delivery', description: 'Compile checked inputs', acceptance: 'Pass project tests', templateId: template.id };
  const gated = await success(await routes.command('goal.create', args));
  assert.deepEqual(gated.deliveryApproval, { project: false, template: true });
  assert.equal(gated.planApproval, undefined);
  assert.equal((await success(await routes.saveProject({ id: s.project.id, autoMerge: true }))).autoMerge, true);
  await failure(await routes.saveProject({ id: s.project.id, checks: [] }), 'DELIVERY_APPROVAL_PROJECT');
  const copyRoot = path.join(f.root, 'copy-project');
  await fs.mkdir(copyRoot);
  const copy = await success(await routes.saveProject({ name: 'Copy project', repoRoot: copyRoot, mode: 'copy' }));
  await failure(await routes.saveProject({ id: copy.id, deliveryApproval: true }), 'DELIVERY_APPROVAL_PROJECT');
  await failure(await routes.command('goal.create', { ...args, projectId: copy.id }), 'DELIVERY_APPROVAL_PROJECT');
  assert.equal(f.store.require('goals', s.goal.id).deliveryApproval, undefined);
  await success(await routes.command('workflow.publish', { id: template.id, deliveryApproval: false, planApproval: true }));
  const planOnly = await success(await routes.command('goal.create', args));
  assert.equal(planOnly.deliveryApproval, undefined);
  assert.equal(planOnly.planApproval.template, true);
  assert.deepEqual(f.store.require('goals', gated.id).deliveryApproval, gated.deliveryApproval);
});

test('an automatic Git project holds only gated goals for approval and retains existing goal decisions', async t => {
  const s = await setup(t, { autoMerge: true, templateApproval: true });
  const { f, routes, base } = s;
  assert.deepEqual(s.goal.deliveryApproval, { project: false, template: true });
  assert.equal(f.goal.deliveryApproval, undefined);
  await f.start();
  const selected = await s.ready();
  assert.equal(await git(f.source, 'rev-parse', 'HEAD'), base);
  assert.equal(f.store.require('tasks', s.task.id).integration.status, 'available');
  await failure(await routes.saveProject({ id: s.project.id, checks: [] }), 'DELIVERY_APPROVAL_PROJECT');
  const archive = await success(await routes.archive({ goalId: s.goal.id, version: selected.version, deliveryHash: selected.deliveryHash }));
  assert.equal(archive.version, selected.version);
  assert(archive.archiveSha256);
  const preview = await success(await s.preview());
  await success(await routes.saveProject({ id: s.project.id, deliveryApproval: true, planApproval: true }));
  const args = { projectId: s.project.id, templateId: f.template.id, title: 'Both gates', description: 'Build a sample', acceptance: 'Pass checks' };
  const combined = await success(await routes.command('goal.create', args));
  assert.deepEqual(combined.deliveryApproval, { project: true, template: true });
  assert.equal(combined.planApproval.project, true);
  await success(await routes.command('goal.pause', { id: combined.id }));
  await success(await routes.command('workflow.publish', { id: f.template.id, deliveryApproval: false }));
  assert.deepEqual(s.current().deliveryApproval, s.goal.deliveryApproval);
  assert.deepEqual(f.store.require('goals', combined.id).deliveryApproval, combined.deliveryApproval);
  const directTask = f.task({ goalId: f.goal.id });
  f.engine.kick();
  await until(() => f.store.require('tasks', directTask.id).status === 'succeeded', 75000, taskWaitDiagnostics(f, directTask.id));
  const directHead = await git(f.source, 'rev-parse', 'HEAD');
  assert.notEqual(directHead, base);
  assert.equal(f.store.require('tasks', directTask.id).integration.integratedCommit, directHead);
  assert.equal(s.current().candidateMerge.status, 'previewed');
  await absent(f.source, preview.targetRef);
  await success(await routes.saveProject({ id: s.project.id, deliveryApproval: false, planApproval: false }));
  const ordinary = await success(await routes.command('goal.create', { ...args, plan: false }));
  assert.equal(ordinary.deliveryMode, undefined);
  assert.equal(ordinary.deliveryApproval, undefined);
  await failure(await routes.decision('confirm', s.confirmArgs(preview)), 'DELIVERY_APPROVAL_REQUIRED');
  await success(await routes.saveProject({ id: s.project.id, autoMerge: false }));
  await success(await routes.decision('approve', approvalArgs(s, preview, 'Verified the gated candidate')));
  const applied = await s.waitMerge('applied');
  assert.equal(await git(f.source, 'rev-parse', preview.targetRef), applied.result.integratedCommit);
  assert.equal(await git(f.source, 'rev-parse', preview.targetRef + '^{tree}'), preview.selection.tree);
  assert.equal(await git(f.source, 'rev-parse', 'HEAD'), directHead);
  assert.equal(s.applyCalls(), 1);
});

test('owner approves and advances only the selected branch in an isolated bare delivery repository', async t => {
  const review = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  const s = await setupBare(t, { review });
  const { f, base, routes, target, previewBare, confirmArgs } = s;
  const originalRefs = await git(target, 'show-ref');
  try {
    await f.start();
    let reviewing = false;
    review.entered.promise.then(() => { reviewing = true; });
    await until(() => { s.checkWork(); return reviewing; }, 75000, s.diagnostics);
    await failure(await previewBare(), 'CANDIDATE_NOT_READY');
    assert.equal(await git(target, 'show-ref'), originalRefs);
  } finally { review.release.resolve(); }
  const accepted = await s.ready();
  const sourceHook = path.join(f.source, '.git', 'hooks', 'reference-transaction');
  const hookContents = '#!/bin/sh\nexit 1\n';
  await fs.writeFile(sourceHook, hookContents, { mode: 0o700 });
  const originalIndex = await fs.readFile(path.join(f.source, '.git', 'index'));
  const originalFiles = await fs.readFile(path.join(f.source, 'README.md'));
  const rejected = await success(await previewBare());
  assert.equal(rejected.basisHead, base);
  assert.equal(rejected.targetRoot, target);
  assert.equal(rejected.targetRef, basisRef);
  assert.equal(rejected.selection.reviewId, accepted.reviewId);
  assert.equal(rejected.summary.total, 3);
  await success(await routes.decision('reject', { id: s.goal.id, previewId: rejected.id }));
  assert.equal(await git(target, 'show-ref'), originalRefs);
  await absentFences(target);

  const chosen = await success(await previewBare());
  await failure(await routes.decision('confirm', { ...confirmArgs(chosen), targetRoot: f.source }), 'STALE_CANDIDATE_CONFIRMATION');
  s.afterGuard(async () => {
    const current = f.store.list('integrations').find(row => row.candidateMergeId === chosen.id);
    assert.equal(current.bareFence, true);
    const proof = bareFenceRef(current.id);
    assert.equal(await git(target, 'rev-parse', proof), current.integratedCommit);
    assert.doesNotMatch(await git(f.source, 'ls-remote', target), new RegExp(proof));
    await git(target, 'pack-refs', '--all');
    assert.equal(await git(target, 'rev-parse', proof), current.integratedCommit);
    const linked = await run('git', ['worktree', 'add', '--no-checkout', path.join(f.root, 'linked'), 'delivery'], target);
    assert.notEqual(linked.code, 0);
    assert.match(linked.stderr, /worktrees/);
    const alternate = path.join(f.root, 'manual-index');
    await fs.mkdir(alternate);
    const check = await run('git', ['--git-dir=' + target, '--work-tree=' + alternate, 'checkout', 'delivery'], alternate);
    assert.notEqual(check.code, 0);
    assert.match(check.stderr, /index\.lock/);
    assert.deepEqual(await fs.readdir(alternate), []);
  });
  const args = confirmArgs(chosen);
  await success(await routes.decision('confirm', args));
  const applied = await s.waitMerge('applied');
  const head = await git(target, 'rev-parse', basisRef);
  assert.equal(head, applied.result.integratedCommit);
  assert.equal(await git(target, 'rev-parse', basisRef + '^{tree}'), chosen.selection.tree);
  assert.equal(await git(target, 'rev-list', '--parents', '-n', '1', head), `${head} ${base}`);
  assert.equal(await git(target, 'rev-parse', 'refs/heads/main'), base);
  assert.equal(await git(f.source, 'rev-parse', 'HEAD'), base);
  assert.equal(await git(f.source, 'rev-parse', basisRef), base);
  assert.deepEqual(await fs.readFile(path.join(f.source, '.git', 'index')), originalIndex);
  assert.deepEqual(await fs.readFile(path.join(f.source, 'README.md')), originalFiles);
  assert.equal(await fs.readFile(sourceHook, 'utf8'), hookContents);
  await absentFences(target);
  assert.equal((await success(await routes.decision('confirm', args))).result.integratedCommit, head);
  const repeated = await success(await previewBare());
  await success(await routes.decision('confirm', confirmArgs(repeated)));
  assert.equal((await s.waitMerge('applied')).result.proof, 'target-tree');
  assert.equal(await git(target, 'rev-parse', basisRef), head);
  assert.equal(s.applyCalls(), 1);
});

test('owner cannot update a bare target after a concurrent ref write, stale approval or existing worktree', async t => {
  const s = await setupBare(t);
  const { f, base, routes, target, previewBare, confirmArgs } = s;
  await f.start();
  await s.ready();
  const linked = path.join(f.root, 'before-confirm');
  await git(target, 'worktree', 'add', '--no-checkout', linked, 'delivery');
  await failure(await previewBare(), 'BARE_TARGET_BUSY');
  assert(inside(await fs.realpath(f.root), await fs.realpath(linked)));
  await git(target, 'worktree', 'remove', '--force', linked);
  const chosen = await success(await previewBare());
  const different = await git(target, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost',
    'commit-tree', chosen.basisTree, '-p', base, '-m', 'Concurrent ref update');
  s.afterGuard(() => git(target, 'update-ref', basisRef, different, base));
  await success(await routes.decision('confirm', confirmArgs(chosen)));
  assert.match((await s.waitMerge('failed')).reason, /cannot lock ref|expected/);
  assert.equal(await git(target, 'rev-parse', basisRef), different);
  assert.equal(await git(target, 'rev-parse', 'refs/heads/main'), base);
  await absentFences(target);

  const next = await success(await previewBare());
  await git(target, 'update-ref', basisRef, base, different);
  await failure(await routes.decision('confirm', confirmArgs(next)), 'TARGET_CHANGED');
  const replaced = await createBare(f, 'other-approved.git');
  await success(await routes.saveProject({ id: f.project.id, deliveryRepoRoot: replaced }));
  await failure(await routes.decision('confirm', confirmArgs(next)), 'STALE_CANDIDATE_CONFIRMATION');
  assert.equal(await git(replaced, 'rev-parse', basisRef), base);
});

test('the native bare transaction rejects a same-tip replacement repository after its last process guard', async t => {
  const s = await setupBare(t);
  const { f, base, routes, target, previewBare, confirmArgs } = s;
  const replacement = await createBare(f, 'similar.git');
  const held = path.join(await fs.realpath(f.root), 'held-original.git');
  assert(inside(await fs.realpath(f.root), target) && inside(await fs.realpath(f.root), replacement));
  await f.start();
  await s.ready();
  const chosen = await success(await previewBare());
  s.afterGuard(async () => {
    const current = f.store.list('integrations').find(row => row.candidateMergeId === chosen.id);
    await git(replacement, 'fetch', '--no-write-fetch-head', '--', target, current.integratedCommit);
    assert.equal(await git(replacement, 'cat-file', '-t', current.integratedCommit), 'commit');
    await fs.rename(target, held);
    await fs.rename(replacement, target);
  });
  s.afterApply(async result => {
    try {
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /ACMS_FENCE/);
      assert.equal(await git(target, 'rev-parse', basisRef), base);
    } finally {
      await fs.rename(target, replacement);
      await fs.rename(held, target);
    }
  });
  await success(await routes.decision('confirm', confirmArgs(chosen)));
  await s.waitMerge('failed');
  assert.equal(await git(target, 'rev-parse', basisRef), base);
  assert.equal(await git(replacement, 'rev-parse', basisRef), base);
  await absentFences(target);
});

test('the locked bare transaction refuses a target made symbolic at the same OID', async t => {
  const s = await setupBare(t);
  const { f, base, routes, target, previewBare, confirmArgs } = s;
  await f.start();
  await s.ready();
  const chosen = await success(await previewBare());
  s.afterGuard(() => git(target, 'symbolic-ref', basisRef, 'refs/heads/main'));
  await success(await routes.decision('confirm', confirmArgs(chosen)));
  assert.match((await s.waitMerge('failed')).reason, /no longer a direct branch/);
  assert.equal(await git(target, 'symbolic-ref', basisRef), 'refs/heads/main');
  assert.equal(await git(target, 'rev-parse', basisRef), base);
  assert.equal(await git(target, 'rev-parse', 'refs/heads/main'), base);
  await absentFences(target);
});

test('a bare repository with an existing branch policy retains its hook and rejects owner preview', async t => {
  const s = await setupBare(t);
  const { f, base, routes, target, previewBare } = s;
  const customHooks = path.join(f.root, 'protected-hooks');
  await fs.mkdir(customHooks);
  await git(target, 'config', 'core.hooksPath', customHooks);
  const hook = path.join(customHooks, 'reference-transaction');
  const hookBody = '#!/bin/sh\nexit 1\n';
  await fs.writeFile(hook, hookBody, { mode: 0o700 });
  await failure(await routes.saveProject({ id: f.project.id, deliveryRepoRoot: target }), 'BARE_TARGET_REQUIRED', 400);
  await f.start();
  await s.ready();
  await failure(await previewBare(), 'BARE_TARGET_REQUIRED', 400);
  assert.equal(await fs.readFile(hook, 'utf8'), hookBody);
  assert.equal(await git(target, 'rev-parse', basisRef), base);
  await absentFences(target);
});

test('a bare repository policy installed after the final process guard rejects the locked write', async t => {
  const s = await setupBare(t);
  const { f, base, routes, target, previewBare, confirmArgs } = s;
  const customHooks = path.join(f.root, 'late-branch-policy');
  await fs.mkdir(customHooks);
  const hook = path.join(customHooks, 'reference-transaction');
  const content = '#!/bin/sh\ncase "$1" in prepared) exit 1;; esac\n';
  await fs.writeFile(hook, content, { mode: 0o700 });
  await f.start();
  await s.ready();
  const chosen = await success(await previewBare());
  const other = await git(target, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost',
    'commit-tree', chosen.basisTree, '-p', base, '-m', 'Test native policy');
  s.afterGuard(async () => {
    await git(target, 'config', 'core.hooksPath', customHooks);
    const attempt = await run('git', ['update-ref', basisRef, other, base], target);
    assert.notEqual(attempt.code, 0);
    assert.match(attempt.stderr, /ref updates aborted|hook/);
  });
  await success(await routes.decision('confirm', confirmArgs(chosen)));
  assert.match((await s.waitMerge('failed')).reason, /配置了引用或推送策略/);
  assert.equal(await git(target, 'rev-parse', basisRef), base);
  assert.equal(await git(target, 'config', '--get', 'core.hooksPath'), customHooks);
  assert.equal(await fs.readFile(hook, 'utf8'), content);
  await absentFences(target);

  await git(target, 'config', '--unset', 'core.hooksPath');
  const next = await success(await previewBare());
  s.afterGuard(() => git(target, 'config', 'receive.hideRefs', basisRef));
  await success(await routes.decision('confirm', confirmArgs(next)));
  assert.match((await s.waitMerge('failed')).reason, /配置了引用或推送策略/);
  assert.equal(await git(target, 'rev-parse', basisRef), base);
  assert.equal(await git(target, 'config', '--get', 'receive.hideRefs'), basisRef);
  await absentFences(target);
});

test('bare Git fences survive uncertain cleanup and release only after restart reconciles the applied ref', async t => {
  const s = await setupBare(t);
  const { f, base, target, routes, previewBare, confirmArgs } = s;
  await f.start();
  await s.ready();
  const chosen = await success(await previewBare());
  let receiptPath;
  s.afterApply((result, filename) => {
    assert.equal(result.code, 0, result.stderr);
    receiptPath = filename;
    throw cleanupError('bare Git command cleanup receipt delayed');
  });
  await success(await routes.decision('confirm', confirmArgs(chosen)));
  await s.waitMerge('reconciling');
  const advanced = await git(target, 'rev-parse', basisRef);
  assert.notEqual(advanced, base);
  assert.equal(await fs.readFile(path.join(target, 'index.lock'), 'utf8'), advanced + '\n');
  await f.engine.stop();
  await f.engine.start();
  assert.equal(s.current().candidateMerge.status, 'reconciling');
  assert.equal(await fs.readFile(path.join(target, 'worktrees'), 'utf8'), advanced + '\n');
  await receipt(receiptPath, { exitCode: 0 });
  assert.equal((await s.waitMerge('applied')).result.integratedCommit, advanced);
  await absentFences(target);
  assert.equal(await git(f.source, 'rev-parse', 'HEAD'), base);
  assert.equal(s.applyCalls(), 1);
});

test('bare fence recovery before marker publication preserves foreign Git metadata', async t => {
  const { f, target, base, approved } = await setupBare(t);
  const record = { ...approved.deliveryRepository, integratedCommit: base, id: 'integration_' + randomUUID() };
  const stage = path.join(target, `.${bareFenceRef(record.id)}.pending`);
  await fs.writeFile(stage, '');
  const otherIndexLock = path.join(target, 'index.lock');
  await fs.writeFile(otherIndexLock, 'other Git process\n');
  releaseBareDeliveryFence(record);
  await assert.rejects(fs.stat(stage), { code: 'ENOENT' });
  assert.throws(() => acquireBareDeliveryFence(record), { code: 'BARE_TARGET_BUSY' });
  releaseBareDeliveryFence(record);
  assert.deepEqual((await fs.readdir(target)).filter(name => /ACMS_FENCE|worktrees|index\.lock/.test(name)), ['index.lock']);
  assert.equal(await fs.readFile(otherIndexLock, 'utf8'), 'other Git process\n');
  assert.equal(await git(target, 'rev-parse', basisRef), base);
  assert.equal(await git(f.source, 'rev-parse', 'HEAD'), base);
});

test('the isolated deployed host loads its versioned policy hook and confirms a bare branch', { skip: process.platform !== 'win32' }, async t => {
  const s = await setupBare(t);
  const { f, base, target, confirmArgs } = s;
  await f.start();
  const selection = await s.ready();
  await f.engine.stop();

  const outDir = path.join(f.root, 'host-dist');
  const root = fileURLToPath(new URL('../', import.meta.url));
  const built = await buildHost({ root, outDir });
  const helperBytes = await fs.readFile(built.bareTransactionHook);
  const helper = `bare-transaction-hook-${createHash('sha256').update(helperBytes).digest('hex')}.mjs`;
  assert.equal(path.basename(built.bareTransactionHook), helper);
  assert.deepEqual((await fs.readdir(outDir)).sort(), [built.filename, built.resource, built.archiveWorker, built.bareTransactionHook]
    .map(filename => path.basename(filename)).sort());
  const installed = path.join(await fs.realpath(f.root), 'installed-host');
  assert(inside(await fs.realpath(f.root), await fs.realpath(outDir)));
  await fs.rename(outDir, installed);

  // The DSH plugin's declared external SDK packages normally resolve from the
  // installation. Only redirect those packages to this test's installed SDK.
  // The helper starts in a separate Node process with no test resolver.
  const sdk = registerHooks({ resolve(specifier, context, next) {
    return next(specifier, specifier.startsWith('@deepseek-ai/') ? { ...context, parentURL: import.meta.url } : context);
  } });
  let apply;
  try { ({ apply } = await import(pathToFileURL(path.join(installed, path.basename(built.filename))).href)); }
  finally { sdk.deregister(); }
  const routes = [];
  let dispose;
  const ctx = { effect: fn => { dispose = fn(); }, connection: { fetch: { register: route => routes.push(route) } },
    tools: { register() {} }, subagents: { providers: new Map() }, subprocess: { spawn() { assert.fail('unexpected external executor'); } } };
  try {
    await apply(ctx, { dataDir: f.dataDir });
    const published = ownerRoutes(null, routes);
    const chosen = await success(await published.preview({ goalId: s.goal.id, targetMode: 'bare', basisRef,
      version: selection.version, deliveryHash: selection.deliveryHash }));
    await success(await published.decision('confirm', confirmArgs(chosen)));
    const applied = await s.waitMerge('applied');
    assert.equal(await git(target, 'rev-parse', basisRef), applied.result.integratedCommit);
    assert.equal(await git(target, 'rev-parse', basisRef + '^{tree}'), chosen.selection.tree);
    assert.equal(await git(f.source, 'rev-parse', 'HEAD'), base);
    await absentFences(target);
  } finally { await dispose?.(); }
});

test('owner waits for required review, previews a new branch from the chosen basis and confirms the exact Git tree once', async t => {
  const review = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  const s = await setup(t, { review });
  const { f, base, routes, preview, confirmArgs } = s;
  await git(f.source, 'branch', 'other');
  const originalStatus = await sourceStatus(f.source);
  try {
    await f.start();
    let reviewRunning = false;
    review.entered.promise.then(() => { reviewRunning = true; });
    await until(() => { s.checkWork(); return reviewRunning; }, 75000, s.diagnostics);
    assert.equal(await git(f.source, 'rev-parse', 'HEAD'), base);
    await failure(await preview(), 'CANDIDATE_NOT_READY');

    const readSnapshot = f.company.snapshot.bind(f.company);
    let reads = 0;
    f.company.snapshot = () => { reads++; return readSnapshot(); };
    try {
      // The verified contribution exists while final review is deliberately held.
      // Probing readiness must stay false and snapshot only once for the timeout.
      await assert.rejects(s.ready(60), error => {
        assert.match(error.message, /Condition not reached within test deadline/);
        const diagnostics = JSON.parse(error.message.split('\nState ').at(-1));
        assert.equal(diagnostics.review.status, 'running');
        assert(diagnostics.trace.recent.some(entry => entry.operation.startsWith('git:') &&
          entry.exitCode === 0 && Number.isSafeInteger(entry.commandMs)));
        assert(!error.message.includes(JSON.stringify(f.root).slice(1, -1)));
        return true;
      });
      assert.equal(reads, 1);
    } finally { f.company.snapshot = readSnapshot; }
  } finally { review.release.resolve(); }
  const selected = await s.ready();
  assert(selected.reviewId);
  const originalIndex = await fs.readFile(path.join(f.source, '.git', 'index'));
  const checkedOut = await success(await preview('refs/heads/main'));
  assert.equal(checkedOut.basisRef, 'refs/heads/main');
  const otherWorktree = path.join(f.root, 'existing-worktree');
  await git(f.source, 'worktree', 'add', otherWorktree, 'other');
  assert.equal((await success(await preview('refs/heads/other'))).basisRef, 'refs/heads/other');
  const originalWorktrees = await git(f.source, 'worktree', 'list', '--porcelain');
  const rejected = await success(await preview());
  assert.match(rejected.targetRef, /^refs\/heads\/acms-deliveries\/[0-9a-f-]{36}$/);
  assert.equal(rejected.basisRef, basisRef);
  assert.equal(rejected.basisHead, base);
  assert.deepEqual(rejected.summary.items, [{ change: 'M', path: 'README.md' }, { change: 'D', path: 'obsolete.txt' }, { change: 'A', path: 'raw.bin' }]);
  assert.deepEqual(rejected.checks.map(check => [check.id, check.inputHash, check.code]),
    [['binary-check', s.current().composition.checks[0].inputHash, 0]]);
  assert.equal(rejected.selection.reviewId, selected.reviewId);
  assert.equal((await success(await routes.decision('reject', { id: s.goal.id, previewId: rejected.id }))).status, 'rejected');
  await failure(await routes.decision('confirm', confirmArgs(rejected)), 'STALE_CANDIDATE_CONFIRMATION');
  await absent(f.source, rejected.targetRef);
  assert.equal(await git(f.source, 'rev-parse', 'HEAD'), base);
  assert.equal(await git(f.source, 'worktree', 'list', '--porcelain'), originalWorktrees);
  assert.deepEqual(await fs.readFile(path.join(f.source, '.git', 'index')), originalIndex);
  assert.equal(await sourceStatus(f.source), originalStatus);
  await assert.rejects(fs.stat(path.join(f.source, '.git', 'FETCH_HEAD')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(f.source, 'raw.bin')), { code: 'ENOENT' });

  const chosen = await success(await preview());
  const args = confirmArgs(chosen);
  const credential = f.command('agentCredential.create', { name: 'Read scoped', projectIds: [f.project.id], goalIds: [s.goal.id], commands: ['status.read'] });
  const agent = createAgentApi(f);
  await agent.start();
  try {
    const headers = { authorization: 'Bearer ' + credential.token, 'content-type': 'application/json' };
    assert.equal((await fetch(agent.baseUrl + '/goals/' + s.goal.id, { headers })).status, 200);
    assert.equal((await fetch(new URL('/api/acms/command', agent.baseUrl), {
      method: 'POST', headers, body: JSON.stringify({ name: 'goal.candidate_merge.confirm', args, requestId: randomUUID() }),
    })).status, 404);
  } finally { await agent.close(); }
  await failure(await routes.decision('confirm', { ...args, targetRef: 'refs/heads/other' }), 'STALE_CANDIDATE_CONFIRMATION');
  const confirmationId = randomUUID();
  let applyTrace;
  s.afterGuard(() => {
    applyTrace = s.diagnostics().trace.inFlight.find(entry => entry.operation === 'git:update-ref');
  });
  assert.equal((await success(await routes.decision('confirm', args, confirmationId))).status, 'queued');
  const applied = await s.waitMerge('applied');
  assert.equal(applyTrace?.stage, 'after-guard');
  assert.equal(applyTrace.exitCode, undefined);
  assert(Number.isSafeInteger(applyTrace.elapsedMs));
  assert.equal(await git(f.source, 'rev-parse', chosen.targetRef + '^{tree}'), chosen.selection.tree);
  const head = await git(f.source, 'rev-parse', chosen.targetRef);
  assert.equal(applied.result.integratedCommit, head);
  assert.equal(await git(f.source, 'rev-list', '--parents', '-n', '1', head), `${head} ${base}`);
  assert.equal(await git(f.source, 'rev-parse', 'other'), base);
  assert.equal(await git(f.source, 'rev-parse', basisRef), base);
  assert.equal(await git(f.source, 'rev-parse', 'HEAD'), base);
  assert.equal(await git(f.source, 'worktree', 'list', '--porcelain'), originalWorktrees);
  assert.deepEqual(await fs.readFile(path.join(f.source, '.git', 'index')), originalIndex);
  await assert.rejects(fs.stat(path.join(f.source, 'raw.bin')), { code: 'ENOENT' });
  const verification = path.join(f.root, 'verified');
  await git(f.source, 'worktree', 'add', '--detach', verification, head);
  assert.deepEqual(await fs.readFile(path.join(verification, 'raw.bin')), binary);
  await assert.rejects(fs.stat(path.join(verification, 'obsolete.txt')), { code: 'ENOENT' });
  assert.equal(await sourceStatus(f.source), originalStatus);
  await success(await routes.decision('confirm', args, confirmationId));
  assert.equal((await success(await routes.decision('confirm', args))).result.integratedCommit, head);
  assert.equal(s.applyCalls(), 1);
  const audit = f.store.page(0, 1000).entries.filter(event => event.type === 'goal.candidate_merge.applied');
  assert.equal(audit.length, 1);
  assert.equal(audit[0].entityId, s.goal.id);
});

test('changed basis HEAD, project checks and divergent basis tree all invalidate approval', async t => {
  const s = await setup(t);
  const { f, base, routes, preview, confirmArgs } = s;
  await f.start();
  await s.ready();
  const chosen = await success(await preview());
  await git(f.source, 'switch', 'delivery');
  await git(f.source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '--allow-empty', '-m', 'Advance HEAD only');
  await git(f.source, 'switch', 'main');
  await failure(await routes.decision('confirm', confirmArgs(chosen)), 'TARGET_CHANGED');
  const newer = await success(await preview());
  assert.notEqual(newer.basisHead, base);
  await git(f.source, 'switch', 'delivery');
  await fs.writeFile(path.join(f.source, 'local.txt'), 'owner work');
  await git(f.source, 'add', 'local.txt');
  await git(f.source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-m', 'Change source tree');
  const changed = await git(f.source, 'rev-parse', 'HEAD');
  await git(f.source, 'switch', 'main');
  await failure(await preview(), 'TARGET_BASE_CHANGED');
  f.command('project.save', { id: f.project.id, checks: [{ id: 'different', command: process.execPath, args: ['-e', '0'] }] });
  await failure(await routes.decision('confirm', confirmArgs(newer)), 'STALE_CANDIDATE_CONFIRMATION');
  assert.equal(await git(f.source, 'rev-parse', basisRef), changed);
  assert.equal(await git(f.source, 'rev-parse', 'HEAD'), base);
  assert.equal(await sourceStatus(f.source), '');
  assert.equal(await git(f.source, 'show', 'delivery:local.txt'), 'owner work');
  assert.equal(s.applyCalls(), 0);
  await absent(f.source, chosen.targetRef);
  await absent(f.source, newer.targetRef);
});

test('withdrawal before the final Git launch leaves the branch unchanged', async t => {
  const s = await setup(t);
  const { f, base, routes, preview, confirmArgs } = s;
  await f.start();
  await s.ready();
  const chosen = await success(await preview());
  s.beforeApply(async () => {
    const saved = await success(await routes.decision('withdraw', { id: s.goal.id, previewId: chosen.id }));
    assert.equal(saved.stopRequested, true);
  });
  await success(await routes.decision('confirm', confirmArgs(chosen)));
  await s.waitMerge('cancelled');
  assert.equal(await git(f.source, 'rev-parse', basisRef), base);
  await absent(f.source, chosen.targetRef);
  assert.equal(await sourceStatus(f.source), '');
  assert.equal(s.applyCalls(), 0);
  assert.equal(f.store.list('integrations').find(record => record.candidateMergeId === chosen.id).phase, 'stopped');
});

test('a checkout after the final guard does not redirect the new ref or change the source index', async t => {
  const s = await setup(t);
  const { f, base, routes, preview, confirmArgs } = s;
  await f.start();
  await s.ready();
  const chosen = await success(await preview());
  let userIndex;
  s.afterGuard(async () => {
    await git(f.source, 'switch', 'delivery');
    userIndex = await fs.readFile(path.join(f.source, '.git', 'index'));
  });
  await success(await routes.decision('confirm', confirmArgs(chosen)));
  await s.waitMerge('applied');
  assert.equal(await git(f.source, 'rev-parse', 'main'), base);
  assert.equal(await git(f.source, 'rev-parse', basisRef), base);
  assert.equal(await git(f.source, 'symbolic-ref', 'HEAD'), basisRef);
  assert.equal(await git(f.source, 'rev-parse', chosen.targetRef + '^{tree}'), chosen.selection.tree);
  assert.deepEqual(await fs.readFile(path.join(f.source, '.git', 'index')), userIndex);
  assert.equal(s.applyCalls(), 1);
});

test('the ref transaction refuses a changed basis after its last guard and creates no branch', async t => {
  const s = await setup(t);
  const { f, base, routes, preview, confirmArgs } = s;
  await f.start();
  await s.ready();
  const first = await success(await preview());
  const index = await fs.readFile(path.join(f.source, '.git', 'index'));
  const newHead = await git(f.source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit-tree', first.basisTree, '-p', base, '-m', 'Concurrent basis update');
  s.afterGuard(() => git(f.source, 'update-ref', basisRef, newHead, base));
  await success(await routes.decision('confirm', confirmArgs(first)));
  assert.match((await s.waitMerge('failed')).reason, /cannot lock ref|expected/);
  assert.equal(await git(f.source, 'rev-parse', basisRef), newHead);
  assert.equal(await git(f.source, 'rev-parse', 'main'), base);
  assert.deepEqual(await fs.readFile(path.join(f.source, '.git', 'index')), index);
  await absent(f.source, first.targetRef);
  const second = await success(await preview());
  await f.engine.stop();
  f.command('goal.edit', { id: s.goal.id, patch: { acceptance: 'The candidate must meet the revised contract' } });
  await failure(await routes.decision('confirm', confirmArgs(second)), 'STALE_CANDIDATE_CONFIRMATION');
  assert.equal(await git(f.source, 'rev-parse', 'main'), base);
});

test('the ref transaction refuses a concurrently created target and leaves its commit alone', async t => {
  const s = await setup(t);
  const { f, base, routes, preview, confirmArgs } = s;
  await f.start();
  await s.ready();
  const chosen = await success(await preview());
  s.afterGuard(() => git(f.source, 'update-ref', chosen.targetRef, base));
  await success(await routes.decision('confirm', confirmArgs(chosen)));
  assert.match((await s.waitMerge('failed')).reason, /cannot lock ref|already exists/);
  assert.equal(await git(f.source, 'rev-parse', chosen.targetRef), base);
  assert.equal(await git(f.source, 'rev-parse', basisRef), base);
});

test('an unborn user checkout for the preview name blocks confirmation', async t => {
  const s = await setup(t);
  const { f, base, routes, preview, confirmArgs } = s;
  await f.start();
  await s.ready();
  const chosen = await success(await preview());
  const otherWorktree = path.join(f.root, 'unborn-user-worktree');
  await git(f.source, 'worktree', 'add', '--detach', otherWorktree, base);
  await git(otherWorktree, 'switch', '--orphan', chosen.targetRef.slice('refs/heads/'.length));
  await absent(f.source, chosen.targetRef);
  await failure(await routes.decision('confirm', confirmArgs(chosen)), 'TARGET_BRANCH_EXISTS');
  assert.equal(await git(otherWorktree, 'symbolic-ref', 'HEAD'), chosen.targetRef);
  assert.equal(s.applyCalls(), 0);
});

test('the source checkout keeps hidden, staged and ignored files byte for byte', async t => {
  const s = await setup(t);
  const { f, base, routes, preview, confirmArgs } = s;
  await f.start();
  await s.ready();
  const readme = path.join(f.source, 'README.md');
  await git(f.source, 'sparse-checkout', 'set', '--no-cone', '/README.md', '/obsolete.txt');
  await git(f.source, 'update-index', '--assume-unchanged', '--', 'README.md');
  await fs.writeFile(readme, 'invisible local draft');
  const obsolete = path.join(f.source, 'obsolete.txt');
  await fs.writeFile(obsolete, 'staged local draft');
  await git(f.source, 'add', '--sparse', '--', 'obsolete.txt');
  const localFile = path.join(f.source, 'raw.bin');
  await fs.appendFile(path.join(f.source, '.git', 'info', 'exclude'), '\n/raw.bin\n');
  const localBytes = Buffer.from([0, 7, 138, 255]);
  await fs.writeFile(localFile, localBytes);
  const index = await fs.readFile(path.join(f.source, '.git', 'index'));
  const chosen = await success(await preview());
  await success(await routes.decision('confirm', confirmArgs(chosen)));
  await s.waitMerge('applied');
  assert.equal(s.applyCalls(), 1);
  assert.equal(await git(f.source, 'rev-parse', 'HEAD'), base);
  assert.deepEqual(await fs.readFile(path.join(f.source, '.git', 'index')), index);
  assert.deepEqual(await fs.readFile(localFile), localBytes);
  assert.equal(await fs.readFile(readme, 'utf8'), 'invisible local draft');
  assert.equal(await fs.readFile(obsolete, 'utf8'), 'staged local draft');
  assert.equal(await git(f.source, 'rev-parse', chosen.targetRef + '^{tree}'), chosen.selection.tree);
});

test('an applied Git result stays held through restart until cleanup is verified, then settles once', async t => {
  const s = await setup(t);
  const { f, routes, preview, confirmArgs } = s;
  await f.start();
  await s.ready();
  const chosen = await success(await preview());
  let cleanupFile;
  s.afterApply((result, filename) => {
    assert.equal(result.code, 0, result.stderr);
    cleanupFile = filename;
    throw cleanupError('fixture delayed final Git cleanup');
  });
  const args = confirmArgs(chosen);
  await success(await routes.decision('confirm', args));
  await s.waitMerge('reconciling');
  const appliedHead = await git(f.source, 'rev-parse', chosen.targetRef);
  assert.notEqual(appliedHead, chosen.basisHead);
  await f.engine.stop();
  await f.engine.start();
  assert.equal(s.current().candidateMerge.status, 'reconciling');
  await success(await routes.decision('reconcile', { id: s.goal.id, previewId: chosen.id }));
  await until(() => !s.current().candidateMerge.recoveryRequested, 75000, s.diagnostics);
  assert.equal(s.current().candidateMerge.status, 'reconciling');
  assert.equal(s.applyCalls(), 1);
  await receipt(cleanupFile, { exitCode: 0 });
  const applied = await s.waitMerge('applied');
  assert.equal(applied.result.integratedCommit, appliedHead);
  assert.equal((await success(await routes.decision('confirm', args))).result.integratedCommit, appliedHead);
  assert.equal(await git(f.source, 'rev-parse', chosen.targetRef), appliedHead);
  assert.equal(await git(f.source, 'rev-parse', 'HEAD'), s.base);
  assert.equal(s.applyCalls(), 1);
});

test('an unstarted transaction resumes the same confirmation after restart and creates one ref', async t => {
  const s = await setup(t);
  const { f, base, routes, preview, confirmArgs } = s;
  await f.start();
  await s.ready();
  const chosen = await success(await preview());
  s.afterGuard(() => { throw cleanupError('fixture interrupted before ref update'); });
  await success(await routes.decision('confirm', confirmArgs(chosen)));
  await s.waitMerge('reconciling');
  const first = f.store.list('integrations').find(row => row.candidateMergeId === chosen.id);
  assert.equal(await git(f.source, 'rev-parse', basisRef), base);
  await absent(f.source, chosen.targetRef);
  assert.equal(await git(f.source, 'cat-file', '-t', first.integratedCommit), 'commit');
  await f.engine.stop();
  await receipt(path.join(f.dataDir, 'integration-receipts', first.commandId + '.json'), { exitCode: 1, notStarted: true });
  s.afterGuard(null);
  await f.engine.start();
  const applied = await s.waitMerge('applied');
  assert.equal(applied.id, chosen.id);
  assert.equal(applied.result.integratedCommit, first.integratedCommit);
  assert.equal(s.applyCalls(), 1);
  assert.equal(f.store.require('integrations', first.id).phase, 'stopped');
  assert.equal(await git(f.source, 'rev-parse', chosen.targetRef), first.integratedCommit);
});

test('a pending branch creation survives backup without the reclaimed author workspace', async t => {
  const s = await setup(t);
  const { f, base, routes, preview, confirmArgs } = s;
  await f.start();
  await s.ready(hostedWindows ? 120000 : undefined);
  const chosen = await success(await preview());
  let cleanupFile;
  s.afterApply((result, filename) => {
    assert.equal(result.code, 0, result.stderr);
    cleanupFile = filename;
    throw cleanupError('fixture retains branch transaction at backup');
  });
  await success(await routes.decision('confirm', confirmArgs(chosen)));
  await s.waitMerge('reconciling');
  await f.engine.stop();
  const pending = f.store.list('integrations').find(row => row.candidateMergeId === chosen.id);
  await receipt(cleanupFile, { exitCode: 0 });
  const author = f.store.require('tasks', s.task.id).workspace.path;
  assert(inside(path.join(await fs.realpath(f.dataDir), 'workspaces'), await fs.realpath(author)) && path.basename(author) === s.task.id);
  await git(f.source, 'worktree', 'remove', '--force', author);
  const backup = path.join(f.root, 'backup'), target = path.join(f.root, 'restored');
  await applyBackup(await planBackup({ dataDir: f.dataDir, out: backup }));
  const restored = await restoreBackup({ backup, target });
  assert.equal(restored.startable, true, JSON.stringify(restored.worktrees));
  const store = new Store(path.join(target, 'company.db'));
  const company = new Company(store);
  const engine = new Engine(company, f.adapter, new WorkspaceManager(target, company), { intervalMs: 20 });
  try {
    await engine.start();
    const request = store.require('goals', s.goal.id).candidateMerge;
    assert.equal(request.status, 'applied', JSON.stringify(request));
    assert.equal(request.result.integratedCommit, pending.integratedCommit);
    assert.equal(await git(f.source, 'rev-parse', 'HEAD'), base);
    assert.equal(await git(f.source, 'rev-parse', chosen.targetRef), pending.integratedCommit);
    assert.equal(s.applyCalls(), 1);
  } finally { await engine.stop(); store.close(); }
});

test('existing automatic merge applies task output before the template final review', async t => {
  const review = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  const s = await setup(t, { autoMerge: true, review });
  const checkpoint = await checkpointReader(t, s);
  let published;
  try {
    await s.f.start();
    let reviewRunning = false;
    review.entered.promise.then(() => { reviewRunning = true; });
    await until(() => { s.checkWork(); return reviewRunning; }, 75000, s.diagnostics);
    const appliedHead = await git(s.f.source, 'rev-parse', 'HEAD');
    assert.notEqual(appliedHead, s.base);
    assert.deepEqual(await fs.readFile(path.join(s.f.source, 'raw.bin')), binary);
    assert.notEqual(s.snapshot().reviewSummary.passed, true);
    assert.equal(s.current().candidateMerge, undefined);
    const delivery = (await checkpoint()).snapshot.delivery;
    assert.equal(delivery.publication, null);
    assert.equal(delivery.recentAutomaticMerges[0].appliedCommit, appliedHead);
    assert.equal(delivery.recentAutomaticMerges[0].taskId, s.task.id);
    assert.equal(delivery.finalReview.passed, null);
    assert.equal(delivery.recentAutomaticMerges.length, 1);
    published = delivery.recentAutomaticMerges[0];
  } finally { review.release.resolve(); }
  await until(() => s.current().status === 'succeeded', 75000, s.diagnostics);
  await success(await s.routes.command('company.pause', { afterCurrent: true }));
  const edited = await success(await s.routes.command('task.edit', { id: s.task.id, patch: { description: 'Deliver a new revision' } }));
  assert.equal(edited.status, 'ready');
  assert.deepEqual((await checkpoint()).snapshot.delivery.recentAutomaticMerges, [published]);
  await s.f.engine.stop();
  await s.f.engine.start();
  assert.equal(s.f.store.require('tasks', edited.id).status, 'ready');
  assert.deepEqual((await checkpoint()).snapshot.delivery.recentAutomaticMerges, [published]);
  assert.equal(await git(s.f.source, 'rev-parse', 'HEAD'), published.appliedCommit);
});
