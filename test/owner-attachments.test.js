import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createRoutes } from '../src/host/http.js';
import { defaultSimulation } from '../src/adapters/simulated.js';
import { fixture, taskWaitDiagnostics, until } from './helpers.js';

function upload(name, bytes) {
  const content = Buffer.from(bytes);
  return { name, bytes: content.length, sha256: createHash('sha256').update(content).digest('hex'), base64: content.toString('base64') };
}
function goalArgs(f) {
  return { title: 'Submitted inputs', description: 'Read the scoped inputs', acceptance: 'Preserve raw bytes',
    plan: false, projectId: f.project.id, templateId: f.template.id };
}
const waitTask = (f, task, status) => until(() => f.store.require('tasks', task.id).status === status && !f.engine.live.size,
  undefined, taskWaitDiagnostics(f, task.id));

test('owner command accepts large attachments atomically and keeps the normal request limit', async t => {
  const f = await fixture(t);
  let kicks = 0;
  const route = createRoutes({ ...f, engine: { kick() { kicks++; } } }).find(r => r.path === '/api/acms/command');
  const call = async (name, args, requestId = randomUUID()) => {
    const response = await route.fetch(new Request('http://fixture/api/acms/command', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, args, requestId }) }));
    return response.json();
  };
  const binary = upload('图像.bin', Buffer.alloc(448 * 1024, 197)), text = upload('文本.txt', '供应方 Ω 🧪');
  const before = f.store.list('goals').length;
  const args = { ...goalArgs(f), attachments: [text, { ...binary, sha256: '0'.repeat(64) }] };
  assert.equal((await call('goal.create', args)).error.code, 'ATTACHMENT_CONTENT');
  assert.equal(f.store.list('goals').length, before);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM owner_attachment_blobs').get().n, 0);
  assert.equal((await call('policy.update', { padding: 'x'.repeat(300000) })).error.code, 'BODY_LIMIT');
  assert.equal(kicks, 0);
  args.attachments = [text, binary];
  const key = randomUUID(), goal = (await call('goal.create', args, key)).value;
  assert.equal((await call('goal.create', args, key)).value.id, goal.id);
  assert.equal(f.store.list('goals').length, before + 1);
  assert.deepEqual(goal.attachments.map(ref => [ref.name, ref.sha256, ref.sourceId]), [[text.name, text.sha256, goal.id], [binary.name, binary.sha256, goal.id]]);
  assert.ok(!JSON.stringify(f.company.snapshot()).includes(binary.base64));
  const task = f.task({ goalId: goal.id });
  const ws = await f.workspaces.prepare(task, {});
  for (const ref of ws.ownerAttachments) assert.equal(upload(ref.name, await readFile(path.join(ws.path, ref.workspacePath))).sha256, ref.sha256);
  const other = await f.workspaces.prepare(f.task(), {});
  assert.equal(other.ownerAttachments, undefined);
});

test('reply replaces only the task version, with accepted attempt history and independent review', async t => {
  const original = upload('参考.txt', '初版'), later = upload('参考.txt', '新版本 🌱');
  const seen = [];
  const f = await fixture(t, async input => {
    const contract = JSON.parse(input.prompt.split('CONTRACT:\n')[1]);
    const ref = contract.ownerAttachments?.[0];
    if (ref) {
      const bytes = await readFile(path.join(input.task.workspace.path, ref.workspacePath));
      seen.push({ taskId: input.task.id, sha: upload(ref.name, bytes).sha256, source: ref.source });
    }
    if (input.task.title === 'Worker' && seen.filter(r => r.taskId === input.task.id).length === 1)
      return { outcome: 'blocked', kind: 'human', reason: 'Owner input required', question: 'Supply revised reference?' };
    return defaultSimulation(input);
  });
  const goal = f.command('goal.create', { ...goalArgs(f), attachments: [original] });
  const worker = f.task({ goalId: goal.id, title: 'Worker' });
  const sibling = f.task({ goalId: goal.id, title: 'Sibling' });
  await f.start();
  await waitTask(f, worker, 'blocked');
  const question = f.store.list('interactions').find(i => i.taskId === worker.id && i.status === 'pending');
  const args = { id: question.id, expectedRevision: question.revision, answer: '使用更新的参考', attachments: [{ ...later, bytes: 1 }] };
  assert.throws(() => f.command('interaction.answer', args), { code: 'ATTACHMENT_CONTENT' });
  assert.equal(f.store.require('interactions', question.id).status, 'pending');
  assert.equal(f.store.require('tasks', worker.id).status, 'blocked');
  const answer = f.command('interaction.answer', { ...args, attachments: [later] });
  assert.equal(answer.attachments[0].sourceId, question.id);
  await waitTask(f, worker, 'succeeded');
  const receipts = f.store.list('attempts').filter(a => a.taskId === worker.id && a.ownerAttachments).map(a => a.ownerAttachments[0]);
  assert.deepEqual(receipts.map(ref => ref.sha256), [original.sha256, later.sha256]);
  const review = f.command('review.request', { id: worker.id });
  await waitTask(f, review, 'succeeded');
  assert.deepEqual(seen.find(row => row.taskId === review.id), { taskId: review.id, sha: later.sha256, source: 'reply' });
  await waitTask(f, sibling, 'succeeded');
  assert.deepEqual(seen.find(row => row.taskId === sibling.id), { taskId: sibling.id, sha: original.sha256, source: 'goal' });
  assert.ok(!f.store.list('artifacts').some(a => a.path.startsWith('.acms/')));
});
