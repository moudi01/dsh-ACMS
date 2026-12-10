import { digest } from '../core/util.js';
import { assertContextFits } from '../core/context-budget.js';
import { readExecution, validExecution } from './execution-receipt.js';

const FORMAT = 'acms-task-prompt/1';

// Read only the previous execution from this retained local session. Legacy
// summaries, missing acknowledgments and uncertain process cleanup cannot attest delivery.
export function priorTaskPrompt(store, dataDir, summary, execution, candidate) {
  const previous = summary.executionIdentity;
  if (!validExecution(previous) || previous.threadKey !== execution.threadKey || previous.runKey === execution.runKey) return null;
  const attempt = store.get('attempts', previous.attemptId);
  const record = attempt?.taskPrompt;
  if (record?.format !== FORMAT || attempt.taskId !== candidate.state.taskId || attempt.goalId !== candidate.state.goalId ||
      !validExecution(attempt.execution) || attempt.execution.runKey !== previous.runKey ||
      record.runKey !== previous.runKey || record.threadId !== summary.threadId || record.turnId !== summary.turnId) return null;
  // Older unbudgeted prompts always sent their full input index. Budgeted
  // receipts must identify the exact supplemental index, including its absence.
  if (attempt.promptContext && (!Object.hasOwn(record.evidence ?? {}, 'additionalMaterials') ||
      (record.evidence.additionalMaterials?.sha256 ?? null) !== (attempt.promptContext.materials?.sha256 ?? null))) return null;
  const fact = readExecution(dataDir, attempt);
  return fact.cleanupConfirmed && !fact.undispatchedRunKey && !fact.reroutedTurn && !fact.meteredUsage?.modelRerouted ? record : null;
}

function retainedPrompts(turns, baseId) {
  if (!Array.isArray(turns)) return new Map();
  // Refresh the complete baseline periodically. Verification stays bounded even
  // when a long-lived thread returns its whole transcript.
  const recent = turns.slice(-64);
  const start = recent.findIndex(t => t?.id === baseId);
  const retained = new Map();
  if (start < 0) return retained;
  for (const turn of recent.slice(start)) {
    // v2's JSON schema defaults an omitted itemsView to full. Summary and
    // notLoaded explicitly omit items, including possible context compaction.
    if (!turn?.id || (turn.itemsView !== undefined && turn.itemsView !== 'full') ||
        !Array.isArray(turn.items) || retained.has(turn.id) || !['completed', 'interrupted', 'failed'].includes(turn.status) ||
        turn.items.some(item => item?.type === 'contextCompaction')) return new Map();
    const users = turn.items.filter(item => item?.type === 'userMessage');
    const content = users.length === 1 && users[0]?.content;
    const text = content?.length === 1 && content[0]?.type === 'text' && content[0].text;
    if (typeof text !== 'string') return new Map();
    retained.set(turn.id, digest(text));
  }
  return retained;
}

export function selectTaskPrompt(full, candidate, previous, execution, capabilities, handshake) {
  const { model, modelProvider, sandbox, approvalPolicy, cwd, resumed, turns, threadId } = handshake;
  const confirmed = handshake.durable && model === execution.model && typeof modelProvider === 'string' && modelProvider.length > 0 &&
    approvalPolicy === 'never' && sandbox?.type === 'workspaceWrite' && sandbox.networkAccess === false &&
    Array.isArray(sandbox.writableRoots) && sandbox.writableRoots.every(root => root === cwd) &&
    typeof cwd === 'string' && cwd === capabilities.cwd && !!capabilities.routeVersion && !!capabilities.entryVersion;
  const authority = confirmed ? digest([capabilities, model, modelProvider, sandbox, approvalPolicy, cwd,
    handshake.serviceTier, handshake.reasoningEffort]) : null;
  const reference = r => ({ runKey: r.runKey, turnId: r.turnId, sha256: r.sha256 });
  const baseline = previous?.mode === 'full' ? reference(previous) : previous?.baseline;
  const retained = resumed && handshake.threadStatus === 'idle' && baseline && previous.threadId === threadId && previous.fingerprint === candidate.fingerprint &&
    authority && previous.authority === authority && Array.isArray(turns) && turns.at(-1)?.id === previous.turnId ? retainedPrompts(turns, baseline.turnId) : new Map();
  // Detect an omitted or foreign intermediate turn as well as a changed base.
  let chain = null;
  for (const [id, sha256] of retained) chain = digest([chain, id, sha256]);
  let delta = !!chain && chain === previous.chain && retained.get(baseline.turnId) === baseline.sha256 && retained.get(previous.turnId) === previous.sha256;
  const known = new Map();
  if (delta) for (const proof of previous.ownerDeliveries ?? []) {
    if (retained.get(proof.turnId) === proof.sha256) known.set(proof.messageHash, proof);
  }
  const ownerConversation = candidate.ownerConversation.filter(m => !known.has(digest(m)));
  const text = delta ? `ACMS_ATTEMPT_ID=${execution.attemptId}\nContinue the accepted ACMS task contract in this thread. Read the current checkpoint and referenced materials before acting. Apply new owner messages and change notices under the original permissions. Return the same required JSON outcome.\nCONTINUATION:\n${JSON.stringify({ ...candidate.state, baseline, ownerConversation })}` : full;
  let selected = text;
  if (delta && candidate.contextBudget?.limitBytes && Buffer.byteLength(text) > candidate.contextBudget.limitBytes && Buffer.byteLength(full) <= candidate.contextBudget.limitBytes) {
    selected = full;
    delta = false;
    known.clear();
  }
  const bytes = Buffer.byteLength(selected);
  assertContextFits(bytes, candidate.contextBudget, delta ? 'delta' : 'full');
  const sha256 = digest(selected);
  return { text: selected, accepted(turnId) {
    return { format: FORMAT, mode: delta ? 'delta' : 'full', threadMode: resumed ? 'resumed' : 'new', runKey: execution.runKey, threadId, turnId, sha256,
      utf8Bytes: bytes, fingerprint: candidate.fingerprint, authority, chain: digest([delta ? chain : null, turnId, sha256]),
      ...(delta ? { baseline, previousRunKey: previous.runKey,
        referencedOwnerMessages: candidate.ownerConversation.length - ownerConversation.length } : {}),
      evidence: { ...candidate.state.evidence, additionalMaterials: candidate.state.evidence?.additionalMaterials ?? null },
      goalContractVersion: candidate.state.goalContractVersion,
      ownerDeliveries: candidate.ownerConversation.map(m => {
        const messageHash = digest(m);
        return known.get(messageHash) ?? { messageHash, turnId, sha256 };
      }) };
  } };
}
