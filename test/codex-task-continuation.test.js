import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DshAdapter } from '../src/adapters/dsh.js';
import { PairedRuntimes } from '../src/adapters/paired.js';
import { Store } from '../src/core/store.js';
import { Company } from '../src/core/domain.js';
import { digest } from '../src/core/util.js';
import { createRoutes } from '../src/host/http.js';
import { Conversations } from '../src/runtime/conversations.js';
import { Engine } from '../src/runtime/engine.js';
import { WorkspaceManager } from '../src/runtime/workspaces.js';
import { selectTaskPrompt } from '../src/runtime/codex-task-prompt.js';
import { prepareTaskPrompt, promptFor } from '../src/runtime/prompt.js';
import { ThreadStore } from '../packages/codex-runtime/lib/store.js';
import { fixture, taskWaitDiagnostics, until } from './helpers.js';

const peer = fileURLToPath(new URL('./fixtures/task-continuation-runtime.mjs', import.meta.url));
const oldMessage = '按所有者约定保存中文原文。', newMessage = '新指令：使用 result.md 并保留 UTF-8。';
const acceptance = '将确认的交接文件写入工作区。';
const adapterFor = (company, dataDir) => new DshAdapter({ get: () => null, subagents: { providers: new Map() } }, company, dataDir,
  { paired: new PairedRuntimes(company, dataDir) });
const readLog = async file => (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));

async function deliverInputDocuments({ task }) {
  const artifacts = ['one.md', 'two.md', 'three.md', 'four.md'].map(name => ({ path: name, title: name }));
  for (const item of artifacts) await writeFile(path.join(task.workspace.path, item.path), item.title);
  return { outcome: 'completed', artifacts, summary: 'Four prerequisite documents.' };
}

for (const behavior of ['runner', 'no-history', 'retained', 'missing', 'edited-contract', 'capability-change', 'legacy-receipt',
  'changed-material', 'late-material', 'summary-view', 'active-completed', 'active-empty', 'active-after-resume',
  'history-cycle', 'compaction-only', 'active-unfinished', 'foreign-cycle', 'budget-delta', 'budget-full',
  'references-retained', 'references-inline', 'pre-budget-receipt', 'unconfirmed-budget-receipt']) {
  test(`worker resumes after an owner material gate and host restart: ${behavior}`, { skip: process.platform !== 'win32' }, async t => {
    const references = behavior.startsWith('references-');
    const f = await fixture(t, references ? deliverInputDocuments : undefined);
    const log = path.join(f.root, 'actual-requests.jsonl');
    const runner = behavior === 'runner';
    const model = { id: 'paired:continuation-fixture', name: 'Fixed protocol peer', model: 'fixture-model',
      persistent: !runner, command: process.execPath, args: [peer, runner ? 'runner' : 'app-server', log, behavior === 'budget-full' ? 'no-history' : behavior],
      reasoningEffort: 'high', ...(!runner ? { runtime: 'codex-app-server' } : {}) };
    f.store.transaction(() => f.store.put('externalModels', model));
    const prerequisite = references && f.task({ title: 'Deliver four input documents' });
    const task = f.task({ description: ('固定的长合同：保存原始依据、经核实的版本和对应验收记录。\n').repeat(60), acceptance,
      dependencies: prerequisite ? [prerequisite.id] : [] });
    if (references) {
      f.command('task.pause', { id: task.id });
      f.command('policy.update', { patch: { contextBudgetsByProvider: [{ provider: model.id, limitKiB: 0, retention: 'references' }] } });
      await f.start();
      await until(() => f.store.require('tasks', prerequisite.id).status === 'succeeded' && !f.engine.live.size);
    }
    f.store.transaction(() => {
      for (let i = 0; i < 40; i++) f.store.put('attempts', { id: 'historical-' + i, taskId: task.id,
        taskGeneration: task.generation, goalContractVersion: task.goalContractVersion, status: 'completed',
        summary: ('已核对第 ' + i + ' 份历史输入。').repeat(15) });
    });
    f.engine.adapter = adapterFor(f.company, f.dataDir);
    const chat = new Conversations(f.company, f.engine, f.engine.adapter, f.dataDir);
    const { id: conversationId } = chat.open({ agentId: task.agentId, taskId: task.id });
    chat.send({ conversationId, requestId: 'prior-message', text: oldMessage, mode: 'queue' });
    if (references) f.command('task.resume', { id: task.id });
    else await f.start();
    const diagnostics = () => ({ ...taskWaitDiagnostics(f, task.id)(), error: f.engine.lastError,
      summary: f.store.list('attempts').filter(a => a.execution).at(-1)?.summary });
    await until(() => !f.engine.live.size && f.store.list('interactions').find(i => i.taskId === task.id && i.kind === 'human'), 45000, diagnostics);
    const first = (await readLog(log)).filter(r => r.text);
    assert.equal(first.length, 1);
    assert.ok(first[0].text.includes(oldMessage));
    assert.ok(first[0].text.includes(acceptance));
    const question = f.store.list('interactions').find(i => i.taskId === task.id && i.kind === 'human');
    f.command('task.pause', { id: task.id });
    const latestOwnerMessage = chat.send({ conversationId, requestId: 'new-message', text: newMessage, mode: 'queue' });
    f.command('interaction.answer', { id: question.id, answer: '使用 result.md' });
    assert.equal(f.store.require('tasks', task.id).status, 'paused');
    await f.engine.tick();
    assert.equal((await readLog(log)).filter(r => r.text).length, 1);
    await f.engine.stop();
    if (references) {
      const contract = JSON.parse(first[0].text.split('CONTRACT:\n')[1]);
      assert.equal(contract.inputArtifacts.length, 2);
      const file = path.join(contract.workspace, contract.additionalMaterials.path);
      const raw = await readFile(file, 'utf8');
      assert.equal(digest(raw), contract.additionalMaterials.sha256);
      assert.equal(JSON.parse(raw).sections.inputArtifacts.length, 4);
      if (behavior === 'references-inline') {
        await writeFile(file, 'outdated evidence from the prior dispatch');
        f.command('policy.update', { patch: { contextBudgetsByProvider: [] } });
      }
    }
    if (behavior.startsWith('budget-')) f.command('policy.update', { patch: { contextBudgetsByProvider: [{ provider: model.id, limitKiB: 4 }] } });
    let changeNotice;
    if (behavior === 'late-material' || behavior.startsWith('active-')) {
      const sibling = f.task({ agentId: task.agentId });
      f.command('task.pause', { id: sibling.id });
      f.command('task.edit', { id: sibling.id, patch: { title: '同一职责内待传达的所有者修改' } });
      changeNotice = f.store.list('notifications').find(n => n.agentId === task.agentId && n.status === 'pending');
      assert.ok(changeNotice);
    }
    if (behavior === 'edited-contract') f.command('task.edit', { id: task.id, patch: { acceptance: acceptance + '新增所有者验收条款。' } });
    if (behavior === 'capability-change') f.store.transaction(() => f.store.put('externalModels', { ...model, reasoningEffort: 'medium' }));
    if (behavior === 'legacy-receipt') f.store.transaction(() => {
      const first = f.store.list('attempts').find(a => a.execution);
      const { taskPrompt, ...legacy } = first; f.store.put('attempts', legacy);
    });
    if (behavior === 'pre-budget-receipt' || behavior === 'unconfirmed-budget-receipt') f.store.transaction(() => {
      const saved = f.store.list('attempts').find(a => a.execution);
      const { additionalMaterials, ...evidence } = saved.taskPrompt.evidence;
      const { promptContext, ...legacy } = saved;
      const taskPrompt = { ...saved.taskPrompt, evidence };
      if (behavior === 'pre-budget-receipt') {
        // Recreate the original contract fingerprint independently of today's renderer.
        const [prefix, json] = first[0].text.split('\nCONTRACT:\n');
        const instructions = prefix.slice(prefix.indexOf('\n') + 1);
        const { attemptId, previousFeedback, userAnswer, changeNotifications, ownerConversation, collaboration, ...fixed } = JSON.parse(json);
        const { revision, handoff, ...rules } = collaboration;
        const policy = f.company.policy(), project = f.store.require('projects', task.projectId);
        taskPrompt.fingerprint = digest([instructions, fixed, rules, task.projectId, task.generation,
          task.requirements, f.store.require('agents', task.agentId).revision, policy.allowedProjectRoots, policy.maxArtifactBytes,
          project.repoRoot, project.mode, project.preparation, project.checks, evidence.notesSha256]);
      }
      f.store.put('attempts', { ...legacy, ...(behavior === 'unconfirmed-budget-receipt' ? { promptContext } : {}), taskPrompt });
    });
    f.command('task.resume', { id: task.id });

    const store = new Store(path.join(f.dataDir, 'company.db')), company = new Company(store);
    const adapter = adapterFor(company, f.dataDir), workspaces = new WorkspaceManager(f.dataDir, company);
    const engine = new Engine(company, adapter, workspaces, { intervalMs: 20 });
    new Conversations(company, engine, adapter, f.dataDir);
    let changedAtPublication = false;
    if (behavior === 'late-material') {
      const publish = ThreadStore.prototype.publish;
      t.mock.method(ThreadStore.prototype, 'publish', async function (...args) {
        await publish.apply(this, args);
        if (this.summary.resumed && this.summary.status === 'starting' && !changedAtPublication) {
          changedAtPublication = true;
          await writeFile(path.join(this.summary.cwd, '.acms', 'context.json'), 'change during thread index publication');
        }
      });
    }
    try {
      await engine.start();
      if (behavior.startsWith('active-')) {
        await until(() => store.require('tasks', task.id).status === 'blocked' && !engine.live.size, 45000, diagnostics);
        await engine.tick();
        assert.deepEqual((await readLog(log)).map(row => row.method), ['thread/start', 'turn/start', 'thread/resume']);
        const withheld = store.list('attempts').filter(a => a.taskId === task.id && a.execution).at(-1);
        assert.equal(withheld.preflightOnly, true);
        assert.equal(withheld.taskPrompt, undefined);
        assert.equal(store.require('conversationMessages', latestOwnerMessage.id).status, 'queued');
        assert.equal(store.require('notifications', changeNotice.id).status, 'pending');
        const hold = store.list('interactions').find(i => i.taskId === task.id && i.status === 'pending');
        assert.match(hold.question, /fixture-thread-a/);
        return;
      }
      if (behavior === 'budget-full') {
        await until(() => store.require('tasks', task.id).blocker?.kind === 'context-budget' && !engine.live.size, 45000, diagnostics);
        const held = store.list('attempts').filter(a => a.execution).at(-1);
        assert.equal(held.promptContext.limitBytes, 4096);
        assert.ok(held.promptContext.preparedBytes > held.promptContext.limitBytes);
        assert.equal(held.promptContext.submittedBytes, undefined);
        assert.equal(store.require('conversationMessages', latestOwnerMessage.id).status, 'queued');
        assert.equal((await readLog(log)).filter(row => row.method === 'turn/start').length, 1);
        return;
      }
      await until(() => store.require('tasks', task.id).status === 'succeeded' && !engine.live.size, 45000, diagnostics);
      const logRows = await readLog(log), sent = logRows.filter(r => r.text);
      assert.equal(sent.length, 2);
      const [one, two] = sent;
      const executions = store.list('attempts').filter(a => a.taskId === task.id && a.execution);
      const unsubmitted = executions.filter(a => a.preflightOnly);
      const materialChanged = behavior === 'changed-material' || behavior === 'late-material';
      assert.equal(changedAtPublication, behavior === 'late-material');
      assert.equal(unsubmitted.length, materialChanged ? 1 : 0);
      for (const a of unsubmitted) {
        assert.equal(a.taskPrompt, undefined);
        assert.equal(a.meteredUsage, undefined);
      }
      const attempts = executions.filter(a => !a.preflightOnly);
      assert.equal(attempts.length, 2);
      assert.equal(attempts[0].execution.contextKey === attempts[1].execution.contextKey, behavior !== 'edited-contract');
      assert.ok(two.text.includes(newMessage)); assert.ok(two.text.includes('使用 result.md'));
      const bytes = sent.map(row => Buffer.byteLength(row.text, 'utf8'));
      const changes = store.require('tasks', task.id).reworks ?? 0;
      assert.equal(changes, 0);
      if (runner) {
        assert.ok(two.text.includes(oldMessage)); assert.ok(two.text.includes(acceptance));
        assert.ok(attempts.every(a => !a.taskPrompt));
      } else {
        assert.deepEqual(sent.map(row => row.effort), ['high', behavior === 'capability-change' ? 'medium' : 'high']);
        assert.equal(attempts[1].taskPrompt.utf8Bytes, bytes[1]);
        assert.equal(attempts[1].workHandoff.promptUtf8Bytes, bytes[1]);
        assert.equal(attempts[1].taskPrompt.sha256, digest(two.text));
        assert.equal(attempts[1].taskPrompt.evidence.indexSha256, two.indexSha256);
        assert.equal(store.require('conversationMessages', latestOwnerMessage.id).attemptId, attempts[1].id);
        if (changeNotice) assert.equal(store.require('notifications', changeNotice.id).attemptId, attempts[1].id);
        if (behavior !== 'legacy-receipt') {
          assert.equal(attempts[0].taskPrompt.mode, 'full');
          assert.equal(attempts[0].taskPrompt.utf8Bytes, bytes[0]);
          assert.equal(attempts[0].taskPrompt.sha256, digest(one.text));
        }
        const retained = ['retained', 'foreign-cycle', 'budget-delta', 'references-retained', 'pre-budget-receipt'].includes(behavior);
        if (behavior === 'references-inline') {
          const contract = JSON.parse(two.text.split('CONTRACT:\n')[1]);
          assert.equal(contract.additionalMaterials, undefined);
          assert.deepEqual(contract.inputArtifacts.map(item => item.title).sort(), ['four.md', 'one.md', 'three.md', 'two.md']);
        }
        if (behavior === 'budget-delta') {
          assert.ok(attempts[1].promptContext.preparedBytes > 4096);
          assert.equal(attempts[1].promptContext.submittedBytes, bytes[1]);
          assert.ok(bytes[1] <= 4096);
          assert.equal(attempts[1].taskPrompt.threadMode, 'resumed');
        }
        assert.equal(attempts[1].taskPrompt.mode, retained ? 'delta' : 'full');
        const openings = ['thread/start', behavior === 'edited-contract' ? 'thread/start' : 'thread/resume'];
        if (behavior === 'missing') openings.push('thread/start');
        if (materialChanged) openings.push('thread/resume');
        assert.deepEqual(logRows.filter(r => !r.text).map(r => r.method), openings);
        if (retained) {
          const delta = JSON.parse(two.text.split('\nCONTINUATION:\n')[1]);
          assert.equal(delta.baseline.sha256, digest(one.text)); assert.equal(delta.taskId, task.id);
          assert.equal(two.text.includes(oldMessage) || two.text.includes(acceptance), false);
          assert.ok(bytes[1] < bytes[0] / 2);
          const workspace = store.require('tasks', task.id).workspace.path;
          if (behavior === 'references-retained') {
            const reference = delta.evidence.additionalMaterials;
            assert.equal(reference.sha256, attempts[0].taskPrompt.evidence.additionalMaterials.sha256);
            assert.equal(digest(await readFile(path.join(workspace, reference.path), 'utf8')), reference.sha256);
          }
          const history = await readFile(path.join(workspace, delta.evidence.history.path), 'utf8');
          assert.equal(digest(history), delta.evidence.history.sha256); assert.ok(history.includes(acceptance));
          assert.ok(history.includes('historical-39'));
          assert.ok(!history.includes(oldMessage) && !history.includes(newMessage));
        } else {
          assert.ok(two.text.includes(oldMessage)); assert.ok(two.text.includes(acceptance));
          assert.equal(attempts[1].taskPrompt.baseline, undefined);
          assert.ok(attempts[1].taskPrompt.ownerDeliveries.every(proof => proof.turnId === two.turnId && proof.sha256 === digest(two.text)));
          assert.equal(two.threadId === one.threadId, !['missing', 'edited-contract'].includes(behavior));
          if (behavior === 'edited-contract') assert.ok(two.text.includes('新增所有者验收条款。'));
        }
      }
      const api = createRoutes({ ...f, store, company, engine, adapter, workspaces });
      const historyPath = '/api/acms/task-attempts';
      const history = await (await api.find(r => r.path === historyPath).fetch(new Request('http://127.0.0.1' + historyPath + '?taskId=' + task.id))).json();
      assert.deepEqual(history.attempts.find(a => a.id === attempts[1].id).taskPrompt, attempts[1].taskPrompt);
      const usagePath = '/api/acms/usage', url = new Request('http://127.0.0.1' + usagePath + '?taskId=' + task.id);
      const usage = await (await api.find(r => r.path === usagePath).fetch(url)).json();
      const rows = usage.attempts.filter(a => attempts.some(b => b.id === a.id));
      assert.equal(rows.length, 2);
      assert.deepEqual(rows.map(r => r.state), runner ? ['unknown', 'unknown'] : ['reported', 'reported']);
      if (!runner) for (const row of rows) assert.deepEqual(row.usage.counts, { inputTokens: 100, cachedInputTokens: 20,
        outputTokens: 10, reasoningOutputTokens: 2, totalTokens: 110, cacheWriteInputTokens: null });
      t.diagnostic(JSON.stringify({ behavior, utf8Bytes: bytes, dispatches: sent.length, reworks: changes,
        reported: rows.filter(row => row.state === 'reported').length }));
    } finally { await engine.stop(); store.close(); }
  });
}

test('each omitted owner message remains bound to its confirmed turn across successive continuations', () => {
  const model = 'selected', full = 'current full contract', first = { id: 'a', text: oldMessage }, second = { id: 'b', text: newMessage };
  const candidate = { fingerprint: digest('contract/v1'), state: { attemptId: 'a', evidence: {}, goalContractVersion: 1 }, ownerConversation: [first] };
  const caps = { cwd: 'workspace', entryVersion: 'entry1', routeVersion: 'route1' };
  const handshake = { model, modelProvider: 'channel', threadId: 'thread', durable: true, threadStatus: 'idle', cwd: caps.cwd, approvalPolicy: 'never',
    sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false }, resumed: false, turns: [] };
  const execution = i => ({ model, runKey: 'run-' + i, attemptId: 'attempt-' + i });
  const turn = (id, text) => ({ id, status: 'completed', items: [{ type: 'userMessage', content: [{ type: 'text', text }] }] });
  const fullProof = selectTaskPrompt(full, candidate, null, execution(1), caps, handshake).accepted('t1');
  const t1 = turn('t1', full);
  const updated = { ...candidate, ownerConversation: [first, second] };
  const select = (previous, turns, overrides = {}, data = updated) => selectTaskPrompt(full, data, previous,
    execution(turns.length + 1), caps, { ...handshake, resumed: true, turns, ...overrides });
  const next = select(fullProof, [t1]);
  assert.ok(!next.text.includes(oldMessage) && next.text.includes(newMessage));
  const t2 = turn('t2', next.text), nextProof = next.accepted('t2');
  const third = select(nextProof, [t1, t2]);
  assert.ok(!third.text.includes(oldMessage) && !third.text.includes(newMessage));
  const t3 = turn('t3', third.text), thirdProof = third.accepted('t3');
  assert.equal(select(thirdProof, [t1, t2, t3]).accepted('t4').mode, 'delta');
  const corrupt = structuredClone(t1); corrupt.items.push({ type: 'contextCompaction' });
  for (const result of [
    select(thirdProof, [t1, t3]), select(thirdProof, [t1, turn('extra', 'other prompt'), t2, t3]),
    select(nextProof, [corrupt, t2]), select(nextProof, [turn('t1', 'different bytes'), t2]),
    select(nextProof, [{ ...t1, items: [] }, t2]), select(nextProof, [t1, t2], { resumed: false }),
    select(nextProof, [t1, t2], { threadId: 'foreign' }), select(nextProof, [t1, t2], { modelProvider: 'new-channel' }),
    select(nextProof, [t1, t2], { threadStatus: undefined }), select(nextProof, [{ ...t1, itemsView: 'notLoaded' }, t2]),
    select(thirdProof, [t1, { ...t2, itemsView: 'summary' }, t3]),
    select(nextProof, [t1, t2], { approvalPolicy: 'on-request' }), select(nextProof, [t1, t2], { model: 'new-model' }),
    select(nextProof, [t1, t2], { sandbox: { ...handshake.sandbox, writableRoots: ['foreign'] } }),
    select(nextProof, [t1, t2], {}, { ...updated, fingerprint: digest('new-grants') }),
  ]) assert.equal(result.text, full);
});

test('review and non-worker prompts retain their independent contract without task continuation metadata', async t => {
  const f = await fixture(t), task = f.task();
  const workspace = await f.workspaces.prepare(task, {});
  const agent = f.store.require('agents', task.agentId);
  const manager = f.store.list('agents').find(a => a.role === 'manager');
  const attempt = { id: 'prompt-attempt', agentId: agent.id, grants: agent.grants };
  for (const [kind, actor] of [['review', agent], ['coordination', manager], ['work', manager]]) {
    const source = { ...task, kind, workspace }, identity = { ...attempt, agentId: actor.id, grants: actor.grants };
    assert.deepEqual(prepareTaskPrompt(f.company, source, identity, { allowContinuation: true }),
      { text: promptFor(f.company, source, identity) });
  }
});
