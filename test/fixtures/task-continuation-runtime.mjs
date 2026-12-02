// A local JSON-RPC/one-shot protocol peer. The log records the exact paid-request
// boundary in the simulation. It never opens a network connection.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import readline from 'node:readline';

const [protocol, log, behavior] = process.argv.slice(2);
const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const record = row => appendFileSync(log, JSON.stringify(row) + '\n');
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const notes = (method, params) => send({ jsonrpc: '2.0', method, params });
const usage = n => ({ inputTokens: 100 * n, cachedInputTokens: 20 * n, outputTokens: 10 * n,
  reasoningOutputTokens: 2 * n, totalTokens: 110 * n });
function outcome(first, cwd) {
  if (first) return { outcome: 'blocked', kind: 'human', reason: '请确认最终交接文件的名称。',
    question: '使用哪个文件名？', reversibleDefault: '已检查既有材料，等待所有者指定文件名。' };
  writeFileSync(path.join(cwd, 'result.md'), '固定协议夹具的已验证交付。\n');
  return { outcome: 'completed', summary: '已生成指定的交付文件。', artifacts: [{ path: 'result.md' }] };
}
if (protocol === 'runner') {
  let raw = ''; for await (const b of process.stdin) raw += b;
  const req = JSON.parse(raw);
  if (req.taskContinuation || req.continuation) throw new Error('Internal continuation exposed to runner');
  const first = !calls().length;
  record({ method: 'runner', text: req.prompt });
  send({ protocol: req.protocol, requestId: req.requestId, executed: true, model: req.model,
    reasoningEffort: req.reasoningEffort, output: outcome(first, req.cwd) });
} else {
  let threadId = 'fixture-thread-a', cwd;
  readline.createInterface({ input: process.stdin }).on('line', line => {
    const req = JSON.parse(line), p = req.params;
    const reply = result => send({ jsonrpc: '2.0', id: req.id, result });
    if (req.method === 'initialize') reply({});
    if (['thread/start', 'thread/resume'].includes(req.method)) {
      const history = calls().filter(row => row.method === 'turn/start');
      cwd = p.cwd;
      if (req.method === 'thread/resume' && behavior === 'changed-material' && !calls().some(row => row.method === 'thread/resume')) {
        writeFileSync(path.join(cwd, '.acms', 'context.json'), 'altered before model input');
      }
      record({ method: req.method, threadId: p.threadId ?? null });
      if (req.method === 'thread/resume' && behavior === 'missing') {
        send({ jsonrpc: '2.0', id: req.id, error: { code: -32600, message: 'no rollout found for thread id ' + p.threadId } });
        return;
      }
      if (req.method === 'thread/start' && history.length) threadId = 'fixture-thread-b';
      const turns = ['no-history', 'active-empty'].includes(behavior) ? [] : history.filter(row => row.threadId === threadId)
        .map(row => ({ id: row.turnId, status: 'completed', itemsView: behavior === 'summary-view' ? 'summary' : 'full',
          items: [{ type: 'userMessage', content: [{ type: 'text', text: row.text, text_elements: [] }] }] }));
      const active = { type: 'active', activeFlags: ['waitingOnUserInput'] };
      const status = req.method === 'thread/resume' && ['active-empty', 'active-completed'].includes(behavior) ? active : { type: 'idle' };
      const last = history.at(-1);
      if (req.method === 'thread/resume' && last) notes('thread/tokenUsage/updated', {
        threadId, turnId: last.turnId, tokenUsage: { total: usage(history.length), last: usage(1) } });
      reply({ model: p.model, modelProvider: 'fixture-channel', cwd, sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
        approvalPolicy: 'never', reasoningEffort: 'high', serviceTier: null, thread: { id: threadId, ephemeral: false, status, turns } });
      if (req.method === 'thread/resume' && behavior === 'active-after-resume') notes('thread/status/changed', { threadId, status: active });
      if (req.method === 'thread/resume' && behavior === 'compaction-only') {
        notes('item/completed', { threadId, turnId: last.turnId, item: { type: 'contextCompaction', id: 'late-compaction' } });
        notes('thread/status/changed', { threadId, status: { type: 'idle' } });
      }
      if (req.method === 'thread/resume' && ['history-cycle', 'active-unfinished', 'foreign-cycle'].includes(behavior)) {
        const target = behavior === 'foreign-cycle' ? 'unrelated-thread' : threadId;
        const turn = { id: 'intervening-turn', status: 'inProgress' };
        if (behavior !== 'active-unfinished') notes('thread/status/changed', { threadId: target, status: active });
        notes('turn/started', { threadId: target, turn });
        if (behavior !== 'active-unfinished') {
          notes('item/completed', { threadId: target, turnId: turn.id, item: { type: 'contextCompaction', id: 'compaction' } });
          notes('turn/completed', { threadId: target, turn: { ...turn, status: 'completed' } });
          notes('thread/status/changed', { threadId: target, status: { type: 'idle' } });
        }
      }
    }
    if (req.method === 'turn/start') {
      const history = calls().filter(row => row.method === 'turn/start'), turnId = 'turn-' + (history.length + 1);
      const n = history.filter(row => row.threadId === threadId).length + 1;
      record({ method: req.method, threadId, turnId, text: p.input[0].text, effort: p.effort,
        indexSha256: createHash('sha256').update(readFileSync(path.join(cwd, '.acms', 'context.json'))).digest('hex') });
      reply({ turn: { id: turnId } });
      notes('turn/started', { threadId, turn: { id: turnId, status: 'inProgress' } });
      notes('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { total: usage(n), last: usage(1) } });
      notes('item/completed', { threadId, turnId, item: { id: 'result-' + turnId, type: 'agentMessage', phase: 'final_answer',
        text: JSON.stringify(outcome(!history.length, cwd)) } });
      notes('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
    }
    if (req.method === 'turn/interrupt') reply({});
  });
}
