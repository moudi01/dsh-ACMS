import { normalizedReceiptUsage, normalizedReroutedTurn, validExecution } from './execution-receipt.js';
import { codexUsageEstimate } from './codex-usage-cost.js';

export function withAttemptUsage(attempt, fact) {
  if (attempt.meteredUsage || fact?.cleanupConfirmed !== true || !['completed', 'stopped'].includes(fact.status)) return attempt;
  const ref = attempt.execution;
  if (!validExecution(ref) || ref.attemptId !== attempt.id || ref.provider !== attempt.provider || ref.model !== attempt.model ||
    ref.contextKey !== attempt.contextKey || ref.generation !== attempt.taskGeneration || ref.kind !== attempt.kind) return attempt;
  if (fact.status === 'stopped' && fact.undispatchedRunKey === ref.runKey && !attempt.preflightOnly) return { ...attempt, preflightOnly: true };
  if (!Number.isFinite(Date.parse(fact.finishedAt))) return attempt;
  const reroutedTurn = normalizedReroutedTurn(ref, fact.reroutedTurn);
  const saved = reroutedTurn && !attempt.reroutedTurn ? { ...attempt, reroutedTurn } : attempt;
  const usage = normalizedReceiptUsage(ref, fact.meteredUsage);
  if (!usage) return saved;
  const estimate = saved.reroutedTurn ? null : codexUsageEstimate(ref, usage, fact.usageRate);
  return { ...saved, meteredUsage: { ...usage, ...(estimate ? { estimate } : {}), finishedAt: fact.finishedAt } };
}
