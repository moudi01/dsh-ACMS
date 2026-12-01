import { validGoalCostMicros } from '../core/goal-cost-budget.js';
import { boundedText, modelCostRateUnit, readLocalRateFile } from './model-cost-rates.js';

const filename = 'codex-usage-rates.json';
const validTier = value => value === null || boundedText(value, 80);

function utcInstant(value) {
  const instant = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(instant)) return NaN;
  const iso = new Date(instant).toISOString();
  return value === iso || value === iso.replace('.000Z', 'Z') ? instant : NaN;
}

function validPrices(rate) {
  return validGoalCostMicros(rate.uncachedInputMicros) && validGoalCostMicros(rate.cachedInputMicros) && validGoalCostMicros(rate.outputMicros);
}

// Called at turn/start, after thread/start or thread/resume identified the serving route.
export function captureCodexUsageRate(dataDir, ref, route) {
  if (!route || ref.runtime !== 'codex-app-server' || !ref.provider.startsWith('paired:') || ['probe', 'chat'].includes(ref.kind) ||
      !boundedText(route.threadId, 256) || route.model !== ref.model || !boundedText(route.modelProvider, 200) || !validTier(route.serviceTier)) return null;
  const file = readLocalRateFile(dataDir, filename);
  const sheet = file.value;
  const at = Date.now();
  if (sheet?.schema !== 'acms-codex-usage-rates/1' || sheet.unit !== modelCostRateUnit || !boundedText(sheet.source, 120) ||
      !boundedText(sheet.version, 80) || !(utcInstant(sheet.effectiveFrom) <= at && at < utcInstant(sheet.expiresAt)) ||
      !Array.isArray(sheet.routes) || sheet.routes.length > 128) return null;
  const matches = sheet.routes.filter(row => row?.provider === ref.provider && row.model === route.model &&
    row.modelProvider === route.modelProvider && row.serviceTier === route.serviceTier);
  if (matches.length !== 1 || !validPrices(matches[0])) return null;
  const { uncachedInputMicros, cachedInputMicros, outputMicros } = matches[0];
  return { runKey: ref.runKey, threadId: route.threadId, provider: ref.provider, model: route.model, modelProvider: route.modelProvider,
    serviceTier: route.serviceTier, source: sheet.source, version: sheet.version, fingerprint: file.fingerprint, unit: sheet.unit,
    effectiveFrom: sheet.effectiveFrom, expiresAt: sheet.expiresAt, capturedAt: new Date(at).toISOString(),
    uncachedInputMicros, cachedInputMicros, outputMicros };
}

export function codexUsageEstimate(ref, usage, rate) {
  const captured = utcInstant(rate?.capturedAt);
  const started = utcInstant(rate?.requestStartedAt), submitted = utcInstant(rate?.requestSubmittedAt);
  if (!rate || usage.modelRerouted || rate.runKey !== ref.runKey || rate.provider !== ref.provider || rate.model !== ref.model ||
      rate.threadId !== usage.threadId || rate.model !== usage.servedModel || rate.modelProvider !== usage.modelProvider ||
      !boundedText(rate.modelProvider, 200) || !validTier(rate.serviceTier) ||
      !boundedText(rate.source, 120) || !boundedText(rate.version, 80) || typeof rate.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(rate.fingerprint) ||
      rate.unit !== modelCostRateUnit || !(utcInstant(rate.effectiveFrom) <= captured && captured <= started &&
      started <= submitted && submitted < utcInstant(rate.expiresAt)) || !validPrices(rate)) return null;
  const { inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens, reasoningOutputTokens, totalTokens } = usage.counts;
  if ([inputTokens, cachedInputTokens, outputTokens].some(value => value === null) || cachedInputTokens > inputTokens ||
      cacheWriteInputTokens > inputTokens - cachedInputTokens || reasoningOutputTokens > outputTokens ||
      BigInt(inputTokens) + BigInt(outputTokens) !== BigInt(totalTokens)) return null;
  // The tariff prices cache writes as uncached input and reasoning as part of output.
  // One microdollar per million tokens is exactly one picodollar per token.
  const amount = BigInt(inputTokens - cachedInputTokens) * BigInt(rate.uncachedInputMicros) +
    BigInt(cachedInputTokens) * BigInt(rate.cachedInputMicros) + BigInt(outputTokens) * BigInt(rate.outputMicros);
  const { provider, model, modelProvider, serviceTier, source, version, fingerprint, unit, effectiveFrom, expiresAt, capturedAt,
    uncachedInputMicros, cachedInputMicros, outputMicros } = rate;
  return { currency: 'USD', amountPicoUsd: amount.toString(), rate: { provider, model, modelProvider, serviceTier,
    source, version, fingerprint, unit, effectiveFrom, expiresAt, capturedAt, requestStartedAt: rate.requestStartedAt,
    requestSubmittedAt: rate.requestSubmittedAt, uncachedInputMicros, cachedInputMicros, outputMicros } };
}
