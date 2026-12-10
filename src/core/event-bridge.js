import { assert, digest, id, now, text } from './util.js';
import { assertCredentialActive, goalAllowed } from './agent-identity.js';

export const bridgeCategories = ['decision', 'delivery', 'failure', 'cancelled'];

function allowedCredential(store, credentialId, projectId, command) {
  const credential = assertCredentialActive(store.get('agentCredentials', credentialId));
  assert(credential.scope.commands.includes(command), 'FORBIDDEN', '凭据缺少所需命令权限。');
  const project = store.get('projects', projectId);
  assert(credential.scope.projectIds.includes(projectId) && project && project.status !== 'deleted', 'SCOPE_DENIED', '项目超出凭据的当前范围。');
  return credential;
}

export function inboundRule(store, credentialId, ruleId, eventType) {
  const rule = store.get('eventRules', ruleId);
  assert(rule?.enabled && rule.credentialId === credentialId && rule.eventType === eventType,
    'SCOPE_DENIED', '入站事件没有匹配的有效规则。');
  allowedCredential(store, credentialId, rule.projectId, 'event.submit');
  return rule;
}

export function assertSubscriptionAccess(store, sub) {
  const credential = allowedCredential(store, sub.credentialId, sub.projectId, 'events.read');
  const goal = store.get('goals', sub.goalId);
  assert(goal && goal.projectId === sub.projectId && goal.status !== 'deleted' && goalAllowed(credential, goal),
    'SCOPE_DENIED', '订阅目标超出凭据的当前范围。');
}

function existing(store, collection, args) {
  if (!args.id) return null;
  const record = store.require(collection, args.id);
  assert(record.revision === args.expectedRevision, 'CONFLICT', '配置已更新，请刷新后重试。');
  return record;
}

export function saveEventRule(company, args, actor) {
  company.owner(actor);
  const store = company.store, previous = existing(store, 'eventRules', args);
  const config = { ...previous, ...args };
  const enabled = config.enabled ?? true;
  assert(typeof enabled === 'boolean', 'INVALID_INPUT', '规则启用状态无效。');
  const projectId = text(config.projectId, 'projectId', 200), credentialId = text(config.credentialId, 'credentialId', 200);
  const eventType = text(config.eventType, 'eventType', 120), templateId = text(config.templateId, 'templateId', 200);
  const acceptance = text(config.acceptance, 'acceptance', 20000);
  assert(/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(eventType), 'INVALID_INPUT', '事件类型须使用字母、数字、点、冒号、下划线或连字符。');
  if (previous) assert(previous.projectId === projectId && previous.eventType === eventType && previous.credentialId === credentialId,
    'INVALID_INPUT', '绑定新的来源、项目或类型请新建规则。');
  if (enabled || !previous) {
    allowedCredential(store, credentialId, projectId, 'event.submit');
    store.require('templates', templateId);
    assert(!store.list('eventRules').some(r => r.enabled && r.id !== previous?.id && r.projectId === projectId && r.eventType === eventType),
      'CONFLICT', '此项目已有同类型的有效规则。');
  }
  const rule = store.put('eventRules', { id: previous?.id ?? id('eventRule'), credentialId, projectId, eventType,
    templateId, acceptance, enabled }, previous?.revision);
  store.event('eventRule.saved', rule.id, { projectId, enabled }, actor);
  return rule;
}

function receiverAddress(value) {
  let url;
  try { url = new URL(value); } catch { assert(false, 'INVALID_INPUT', '接收地址不是有效的 URL。'); }
  assert((url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) &&
    !url.username && !url.password && !url.hash && !url.search, 'INVALID_INPUT', '接收地址须使用 HTTPS 或本机回环 HTTP；请勿在 URL 中加入凭据、查询或片段。');
  return url.href;
}

export function saveEventSubscription(company, args, actor) {
  company.owner(actor);
  const store = company.store, previous = existing(store, 'eventSubscriptions', args);
  const config = { ...previous, ...args };
  const goalId = text(config.goalId, 'goalId', 200), credentialId = text(config.credentialId, 'credentialId', 200);
  const goal = store.require('goals', goalId);
  const receiverUrl = receiverAddress(text(config.receiverUrl, 'receiverUrl', 2000));
  assert(Array.isArray(config.categories) && config.categories.length && config.categories.every(c => bridgeCategories.includes(c)),
    'INVALID_INPUT', '请选择支持的订阅事件类别。');
  const enabled = config.enabled ?? true;
  assert(typeof enabled === 'boolean', 'INVALID_INPUT', '订阅启用状态无效。');
  const categories = [...new Set(config.categories)].sort();
  const subscription = { id: previous?.id ?? id('subscription'), goalId, projectId: goal.projectId, credentialId, receiverUrl, categories, enabled };
  if (previous) assert(previous.goalId === goalId && previous.credentialId === credentialId && previous.receiverUrl === receiverUrl,
    'INVALID_INPUT', '变更目标、凭据或接收地址请创建新订阅。');
  if (enabled || !previous) assertSubscriptionAccess(store, subscription);
  if (enabled) assert(!store.list('eventSubscriptions').some(s => s.id !== previous?.id && s.enabled && s.goalId === goalId &&
    s.receiverUrl === receiverUrl && s.credentialId === credentialId), 'CONFLICT', '该接收地址已经订阅了此目标。');
  const saved = store.put('eventSubscriptions', subscription, previous?.revision);
  if (!previous || previous.enabled !== enabled || digest(previous.categories) !== digest(categories)) {
    store.put('eventDeliveryState', { id: saved.id, cursor: store.cursor(), status: enabled ? 'ready' : 'disabled',
      lastDelivery: store.get('eventDeliveryState', saved.id)?.lastDelivery ?? null });
  }
  store.event('eventSubscription.saved', saved.id, { goalId, enabled }, actor, { goalId });
  return saved;
}

// Credential changes and pending deliveries are fenced in the same transaction.
export function refreshCredentialSubscriptions(store, credentialId) {
  for (const sub of store.list('eventSubscriptions')) {
    if (!sub.enabled || sub.credentialId !== credentialId) continue;
    const state = store.require('eventDeliveryState', sub.id);
    let error;
    try { assertSubscriptionAccess(store, sub); } catch (e) { error = e.code; }
    if (error || state.status === 'denied') store.put('eventDeliveryState', { id: sub.id, cursor: store.cursor(),
      status: error ? 'denied' : 'ready', ...(error ? { error } : {}), lastDelivery: state.lastDelivery });
  }
}

export function bridgeState(store) {
  return store.readSnapshot(() => ({ rules: store.list('eventRules'), subscriptions: store.list('eventSubscriptions')
    .map(s => ({ ...s, delivery: store.get('eventDeliveryState', s.id) })), failures: store.list('eventBridgeFailures').reverse() }));
}

export function recordEventFailure(store, requestId, credentialId, code) {
  store.transaction(() => {
    store.put('eventBridgeFailures', { id: requestId, at: now(), credentialId: credentialId ?? null, code });
    for (const old of store.list('eventBridgeFailures').slice(0, -100)) store.remove('eventBridgeFailures', old.id);
  });
}
