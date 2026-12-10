import test from 'node:test';
import { captureGoalEvents } from './event-bridge-fixture.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, realpath, writeFile, unlink } from 'node:fs/promises';
import { fixture, gitProject, until } from './helpers.js';
import { simulateFixtureCleanup } from './fixture-trace.js';
import { GithubFixture } from './github-fixture.js';
import { GithubIntegration } from '../src/host/github.js';
import { createRoutes } from '../src/host/http.js';
import { Store } from '../src/core/store.js';
import { Company } from '../src/core/domain.js';
import { candidateMergeSelection } from '../src/core/candidate-confirmation.js';
import { dashboardSnapshot } from '../src/core/panel-dashboard.js';
import { exceptionReport } from '../src/core/exception-report.js';
import { Engine } from '../src/runtime/engine.js';
import { WorkspaceManager } from '../src/runtime/workspaces.js';

async function setup(t, options = {}) {
  const f = await fixture(t, async ({ task }) => {
    if (task.kind === 'plan') return { outcome: 'planned', tasks: [{ key: 'work', title: 'Deliver', description: 'Publish a file', acceptance: 'File passes checks', dependencies: [] }] };
    if (task.kind === 'review') return { outcome: 'reviewed', decision: 'approve', summary: 'Local verification passed' };
    await writeFile(path.join(task.workspace.path, 'delivery.bin'), Buffer.from([0,10,20,255]));
    await unlink(path.join(task.workspace.path, 'obsolete.txt'));
    return { outcome: 'completed', summary: 'Local fixture', artifacts: [{ path: 'delivery.bin' }] };
  });
  // Hosted Windows TEMP can have an 8.3 spelling. Use an equivalent casing
  // locally so every Windows run exercises a configured path unlike realpath.
  if (process.platform === 'win32') {
    const alias = path.join(f.root, 'DATA');
    assert.equal(await realpath(alias), await realpath(f.dataDir));
    assert.notEqual(alias, await realpath(alias));
    f.dataDir = alias;
    f.workspaces.dataDir = alias;
  }
  await writeFile(path.join(f.source, 'obsolete.txt'), 'remove');
  const base = (await gitProject(f, [{ id: 'verify', command: process.execPath, args: ['-e','process.exit(0)'] }])).trim();
  const project = f.command('project.save', { id: f.project.id, autoMerge: false, ...options.project });
  const remote = new GithubFixture(f.root, f.source);
  const config = { [project.id]: { repository: remote.repository, tokenFile: remote.tokenFile, ...options.config } };
  await writeFile(path.join(f.dataDir, 'github-projects.json'), JSON.stringify(config));
  const runtime = { ...f };
  const connect = () => {
    runtime.github = new GithubIntegration(runtime, undefined, remote.transport);
    return createRoutes(runtime).find(route => route.path === '/api/acms/github');
  };
  let route = connect();
  let bindingId;
  const act = async (action, input = {}) => {
    const response = await route.fetch(new Request('https://acms.fixture/api/acms/github', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectId: project.id, bindingId, action, ...input }) }));
    const result = await response.json();
    if (result.ok === false) throw Object.assign(new Error(result.error.message), { code: result.error.code });
    return result;
  };
  simulateFixtureCleanup(f.workspaces);
  await f.start();
  const bind = async () => {
    const binding = await act('bind', { expectedRevision: f.store.require('projects', project.id).revision, repository: remote.repository,
      state: 'open', label: 'acms', templateId: 'base' });
    bindingId = binding.id;
  };
  const issue = { number: 11, issueId: 111 };
  return { f, base, project, remote, runtime, bind, act, issue, config,
    async reconnect(company) {
      runtime.company = company;
      runtime.workspaces = new WorkspaceManager(f.dataDir, company);
      runtime.engine = new Engine(company, f.adapter, runtime.workspaces, { intervalMs: 20 });
      await runtime.engine.start();
      route = connect();
    } };
}

test('Github owner flow recovers one issue, comment and accepted PR and reconciles CI without scheduling more work', async t => {
  const { f, base, project, remote, runtime, bind, act, issue, reconnect } = await setup(t);
  await bind();
  assert.deepEqual((await act('list')).items.map(i => i.number), [11]);
  remote.loseComment = true;
  await assert.rejects(act('import', issue), { code: 'GITHUB_UNAVAILABLE' });
  const [{ goalId }] = f.store.list('githubIssues');
  assert.equal(f.store.require('goals', goalId).source.url, 'https://github.com/' + remote.repository + '/issues/11');
  assert.equal((await act('import', issue)).goalId, goalId);
  assert.equal(remote.comments.length, 1);
  assert.match(remote.comments[0].body, /Local ACMS goal/);
  assert.equal(f.store.list('goals').filter(g => g.source?.kind === 'github').length, 1);
  await assert.rejects(act('publish', { goalId, version: 'pending' }), { code: 'STALE_COMPOSITION' });
  const selected = await until(() => candidateMergeSelection(f.company, f.store.require('goals', goalId)), 60000,
    () => f.store.list('tasks').filter(t => t.goalId === goalId).map(t => [t.kind,t.status,t.blocker?.reason]));
  const input = { goalId, version: selected.version, deliveryHash: selected.deliveryHash };
  remote.losePull = true;
  await assert.rejects(act('publish', input), { code: 'GITHUB_UNAVAILABLE' });
  await runtime.github.close();
  await f.engine.stop();
  const disk = new Store(f.store.filename);
  try {
    await reconnect(new Company(disk));
    const result = await act('publish', input);
    const pr = remote.pulls[0], head = pr.head.sha;
    assert.equal(result.pull.head, head);
    assert.equal(remote.pulls.length, 1);
    assert.equal(remote.git(['rev-parse',head + '^']), base);
    assert.equal(remote.git(['rev-parse',head + '^{tree}']), selected.tree);
    assert.equal(remote.git(['rev-parse','refs/heads/main']), base);
    assert.equal(remote.git(['ls-tree','-r','--name-only',head]), 'README.md\ndelivery.bin');
    assert.match(pr.body, /Final review passed/);
    assert.ok(pr.body.includes(selected.version));
    assert.ok(remote.comments[0].body.includes('PR [#' + pr.number));
    pr.body = 'Maintainer notes\n' + pr.body.replace('Final review passed.', 'Outdated summary.');
    await act('publish', input);
    assert.match(pr.body, /^Maintainer notes/);
    assert.match(pr.body, /Final review passed/);
    const count = disk.list('tasks').length;
    const subscription = captureGoalEvents(runtime.company, disk.require('goals', goalId), ['failure']);
    remote.ci = 'FAILURE'; remote.review = 'CHANGES_REQUESTED';
    const failed = await act('refresh', { goalId });
    assert.deepEqual(failed.pull.status.failures, ['fixture-check']);
    assert.equal(failed.pull.status.review, 'CHANGES_REQUESTED');
    assert.ok(disk.require('goals',goalId).githubFailure.checksUrl.endsWith('/checks?sha=' + head));
    const pending = () => dashboardSnapshot(runtime.company, f.adapter, f.engine.live).pending.items.filter(i => i.kind === 'github');
    const alarms = (state = 'open') => exceptionReport(disk,new URLSearchParams({ goalId,state,type:'failure' })).rows
      .filter(r => r.history[0].pullNumber === pr.number);
    const firstFailure = alarms();
    assert.equal(firstFailure.length,1);
    assert.equal(pending().length, 1);
    const writes = remote.writes.length;
    await act('refresh', { goalId, ci: 'SUCCESS' });
    assert.equal(remote.writes.length, writes);
    remote.ci = 'PENDING';
    assert.equal((await act('refresh', { goalId })).pull.status.ci, 'FAILURE');
    remote.runId++;
    assert.equal((await act('refresh', { goalId })).pull.status.ci, 'PENDING');
    remote.runId--; remote.ci = 'FAILURE';
    assert.equal((await act('refresh', { goalId })).pull.status.ci, 'PENDING');
    remote.runId++;
    assert.equal((await act('refresh', { goalId })).pull.status.ci, 'FAILURE');
    await act('refresh', { goalId });
    const episodes = disk.pageScoped({ goalIds: [goalId], limit: 200 }).entries
      .filter(e => e.type === 'goal.github.check_failed').map(e => e.data.episode);
    assert.equal(episodes.length, 2);
    assert.equal(new Set(episodes).size, 2);
    await subscription.tick(); await subscription.tick(); await subscription.tick(); await subscription.close();
    assert.deepEqual(subscription.messages.map(message => [message.type, message.pullNumber, message.head]),
      episodes.map(() => ['goal.github.check_failed', pr.number, head]));
    assert.equal(new Set(subscription.messages.map(message => message.eventId)).size, 2);
    assert.ok(!JSON.stringify(subscription.messages).includes('fixture-check'));
    assert.equal(alarms().length,1);
    assert.notEqual(alarms()[0].id,firstFailure[0].id);
    remote.runId++; remote.ci = 'SUCCESS'; remote.review = 'APPROVED'; remote.state = 'MERGED';
    assert.equal((await act('refresh', { goalId })).pull.status.state, 'MERGED');
    remote.state = 'OPEN'; remote.updatedAt = '2026-11-01T00:00:00Z';
    assert.equal((await act('refresh', { goalId })).pull.status.state, 'MERGED');
    assert.equal(pending().length, 0);
    assert.equal(alarms().length,0);
    assert.equal(alarms('resolved').length,2);
    assert.ok(alarms('resolved').every(r => Number.isSafeInteger(r.history.at(-1).eventSeq)));
    assert.equal(disk.list('tasks').length, count);
    assert.equal(remote.comments.length, 1);
    assert.equal(remote.writes.filter(w => w.route === '/git/refs').length, 1);
    assert.equal(remote.writes.filter(w => w.route === '/pulls').length, 1);
    assert.equal(runtime.github.view(project.id).links[0].goalId, goalId);
    assert.equal(JSON.stringify(runtime.github.view(project.id)).includes(remote.tokenFile), false);
  } finally { await runtime.github.close(); await runtime.engine.stop(); disk.close(); }
});

test('Github import enforces scope and withdrawal across HTTP awaits, then preserves normal owner delivery approval', async t => {
  const { f, project, remote, runtime, bind, act, issue, config } = await setup(t, { project: { deliveryApproval: true }, config: { panelUrl: 'https://acms.example/owner' } });
  await bind();
  remote.issues[0].labels = [];
  await assert.rejects(act('import', issue), { code: 'GITHUB_SCOPE' });
  remote.issues[0].labels = [{ name: 'acms' }];
  remote.allowPush = false;
  await assert.rejects(act('import', issue), { code: 'GITHUB_PERMISSION' });
  remote.allowPush = true;
  let release, started;
  const reached = new Promise(r => { started = r; });
  const gate = new Promise(r => { release = r; });
  remote.hook = async ({ route }) => { if (route === '/issues/11') { started(); await gate; } };
  const delayed = act('import', issue);
  await reached;
  await act('unbind');
  release(); await assert.rejects(delayed);
  assert.equal(f.store.list('githubIssues').length, 0);
  assert.equal(remote.writes.length, 0);
  remote.hook = null;
  await bind();
  const { goalId } = await act('import', issue);
  assert.ok(remote.comments[0].body.includes('https://acms.example/owner?acmsGoal=' + goalId));
  const selected = await until(() => candidateMergeSelection(f.company, f.store.require('goals', goalId)), 60000);
  await assert.rejects(act('publish', { goalId, ...selected }), { code: 'DELIVERY_APPROVAL_REQUIRED' });
  assert.equal(remote.pulls.length, 0);
  const preview = createRoutes(runtime).find(route => route.path.endsWith('/composition/merge-preview'));
  const response = await preview.fetch(new Request('https://acms.fixture/api/acms/composition/merge-preview', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ goalId, version: selected.version, deliveryHash: selected.deliveryHash, basisRef: 'refs/heads/main' }),
  }));
  const decision = await response.json();
  assert.equal(response.status, 200, JSON.stringify(decision));
  f.command('goal.candidate_merge.approve', { id: goalId, previewId: decision.id, version: selected.version, deliveryHash: selected.deliveryHash,
    basisHead: decision.basisHead, basisRef: decision.basisRef, targetRef: decision.targetRef,
    approvalFingerprint: decision.approvalFingerprint, reason: 'Verified the exact local delivery' });
  await until(() => f.store.require('goals', goalId).candidateMerge?.status === 'applied', 60000);
  assert.equal((await act('publish', { goalId, ...selected })).pull.version, selected.version);
  remote.denied = '/issues/11';
  await assert.rejects(act('refresh', { goalId }), { code: 'GITHUB_HTTP' });
  remote.denied = null;
  config[project.id].tokenFile = path.join(f.source,'README.md');
  await writeFile(path.join(f.dataDir,'github-projects.json'), JSON.stringify(config));
  await assert.rejects(act('refresh', { goalId }), { code: 'GITHUB_CREDENTIAL' });
  assert.equal((await readFile(path.join(f.source,'README.md'), 'utf8')).includes('ACMS'), true);
  assert.equal(runtime.github.view(project.id).links.length, 1);
});
