import { goalCostBudgetView, goalCostCurrency, goalCostRoute, validGoalCostMicros } from './goal-cost-budget.js';
import { contractVersion, matchesGoalContract } from './goal-contract.js';
import { modelPolicyFingerprint } from './model-selection.js';
import { assert, digest } from './util.js';

const basis = value => typeof value === 'string' && value.trim() && value.length <= 1000 ? value.trim() : null;

export function costPlanBalance(budget) {
  if (!budget) return null;
  const { currency, limitMicros, settledMicros, reportedAttempts, reservedMicros, reservedAttempts,
    awaitingReceiptAttempts, availableMicros, breach } = goalCostBudgetView(budget);
  return { currency, limitMicros, settledMicros, reportedAttempts, reservedMicros, reservedAttempts,
    ...(budget.bestEffort ? { bestEffort: { estimateMicros: budget.bestEffort.estimateMicros },
      bestEffortAttempt: budget.bestEffortAttempt ? { id: budget.bestEffortAttempt.id, reservedMicros: budget.bestEffortAttempt.reservedMicros } : null,
      ownerSettledMicros: budget.ownerSettledMicros ?? '0', ownerSettledAttempts: budget.ownerSettledAttempts ?? 0 } : {}),
    awaitingReceiptAttempts, availableMicros, breach: !!breach };
}

export function costPlanIntent(ordered, output) {
  const nodes = ordered.map(node => ({ key: node.key,
    importance: ['required', 'optional'].includes(node.importance) ? node.importance : null, modelBasis: basis(node.modelBasis) }));
  return { nodes, acceptanceBasis: basis(output.costPlan?.acceptanceBasis), reworkBasis: basis(output.costPlan?.reworkBasis) };
}

function costContext(company, goal, tasks) {
  const project = company.store.require('projects', goal.projectId);
  const review = { finalReview: goal.templateSnapshot?.finalReview === true, checks: project.checks ?? [] };
  const assignments = tasks.map(task => task.assignee ? company.store.get('agents', task.assignee) : null);
  const { allowedProviders, allowedModels } = company.policy();
  const policy = { allowedProviders, allowedModels };
  const preferences = company.store.get('modelPreferences', 'model');
  const version = digest({ review, assignments: assignments.map(agent => agent && [agent.id, agent.revision]),
    policy: modelPolicyFingerprint(policy), preferences: preferences?.revision ?? null });
  return { review, assignments, policy, preferences, version };
}

function normalizeEstimate(value, withRoute = false) {
  if (!validGoalCostMicros(value?.micros) || !basis(value.basis)) return null;
  const route = withRoute ? goalCostRoute({ status: 'selected', chosen: value.route }) : null;
  if (withRoute && (!route || route.provider.length > 200 || route.model.length > 4096 ||
    (route.llmProvider?.length ?? 0) > 200 || (route.reasoningEffort?.length ?? 0) > 80)) return null;
  return { micros: value.micros, basis: basis(value.basis), ...(route ? { route } : {}) };
}

function normalizeQuote(quote, executorId, keys) {
  if (typeof executorId !== 'string' || !executorId || executorId.length > 200 ||
      typeof quote?.quoteId !== 'string' || !quote.quoteId || quote.quoteId.length > 200 ||
      quote.currency !== goalCostCurrency || !Array.isArray(quote.tasks) || quote.tasks.length !== keys.length) return null;
  const raw = new Map(quote.tasks.map(task => [task?.key, task]));
  if (raw.size !== keys.length) return null;
  const tasks = keys.map(key => ({ key, estimate: normalizeEstimate(raw.get(key), true) }));
  const acceptance = normalizeEstimate(quote.acceptance), rework = normalizeEstimate(quote.rework);
  if (!acceptance || !rework || tasks.some(row => !row.estimate)) return null;
  return { executorId, quoteId: quote.quoteId, currency: quote.currency, tasks, acceptance, rework };
}

function readPlanEstimate(executor, goal, task, tasks, intent, context) {
  // Use the same scope and policy inputs before and after restart. Workflow
  // status, timestamps and available balance do not describe the priced work.
  // estimatePlan is a synchronous local pricing read and cannot launch work.
  const input = {
    goal: { id: goal.id, projectId: goal.projectId, contractVersion: goal.contractVersion ?? 1,
      description: goal.description, acceptance: goal.acceptance },
    task: { id: task.id, generation: task.generation, kind: task.kind },
    tasks, intent, ...context,
  };
  try {
    return normalizeQuote(executor?.estimatePlan?.(input), executor?.id, tasks.map(node => node.key));
  } catch {
    return null; // Unavailable or invalid host estimate leaves the plan held.
  }
}

function ownerPlanEstimate(budget, tasks, context) {
  if (!budget?.bestEffort) return null;
  const micros = budget.bestEffort.estimateMicros;
  const basis = '所有者填写的单次模型费用估算';
  return { source: 'owner', executorId: 'owner-estimate', quoteId: digest({ micros, currency: budget.currency }), currency: budget.currency,
    tasks: tasks.map(task => ({ key: task.key, estimate: { micros, basis, route: null } })),
    acceptance: { micros: context.review.finalReview ? micros : '0', basis: context.review.finalReview ? '一次最终审查' : '模板无需模型终审' },
    rework: { micros, basis: '预留一次模型返工' } };
}

function matchesPlanQuote(company, plan, goal, task, executor, context) {
  const cost = plan.costPlan;
  if (!cost?.estimate) return false;
  const current = cost.estimate.source === 'owner'
    ? ownerPlanEstimate(company.store.get('goalCostBudgets', goal.id), plan.proposalTasks, context)
    : readPlanEstimate(executor, goal, task, plan.proposalTasks, cost.intent, context);
  return !!current && digest(current) === cost.estimateFingerprint;
}

export function isCostPlanEstimateCurrent(company, goal, plan, task, executor) {
  const context = costContext(company, goal, plan.proposalTasks);
  return context.version === plan.costPlan.contextVersion && matchesPlanQuote(company, plan, goal, task, executor, context);
}

export function approvedCostPlan(store, goal) {
  const id = goal.planApproval?.approvedPlanId;
  const plan = id && store.get('plans', id);
  return plan?.goalId === goal.id && plan.approvalStatus === 'approved' && plan.acceptedAt && plan.costPlan?.estimate ? plan : null;
}

export function currentCostPlanTask(store, goal, plan) {
  if (plan.taskId !== goal.planApproval.taskId || plan.goalContractVersion !== contractVersion(goal) ||
      goal.contractChange?.status === 'pending') return null;
  const task = store.get('tasks', plan.taskId);
  const project = store.get('projects', goal.projectId);
  return task?.goalId === goal.id && task.kind === 'plan' && task.generation === plan.generation &&
    task.status === 'succeeded' && matchesGoalContract(goal, task) && project && project.status !== 'deleted' ? task : null;
}

export function matchesCostPlanWork(task, node, goal, plan) {
  return task?.kind === 'work' && task.generation === 1 && task.parentId === plan.taskId &&
    task.origin?.kind === 'manager-plan' && task.origin.planKey === node.key && task.origin.planTaskId === plan.taskId &&
    task.agentId === node.assigneeAgentId && task.dependencies.length === node.dependencies.length &&
    node.dependencies.every((id, index) => task.dependencies[index] === id) &&
    !task.contractObsolete && matchesGoalContract(goal, task) && !goal.supersededTaskIds?.includes(task.id);
}

export function retainsCostPlanAssignment(store, task, node) {
  const agent = store.get('agents', task.agentId);
  // Materialization creates a default worker at revision 1. Explicit
  // assignees are versioned by the original pricing context instead.
  return agent?.status === 'available' && (node.assignment !== 'scheduler-default' || agent.revision === 1);
}

// Existing priced goals with no implemented plan can enter the gate after an
// upgrade. Keep older approvals and goals with already executed work intact.
export function installPendingCostPlans(store) {
  const goals = store.list('goalCostBudgets').map(budget => store.get('goals', budget.id)).filter(goal =>
    goal && !['succeeded', 'cancelled', 'archived', 'deleted'].includes(goal.status) &&
    !goal.planApproval?.costPlanning && !goal.planApproval?.approvedPlanId);
  if (!goals.length) return;
  store.transaction(() => {
    const tasks = store.list('tasks');
    const implementedGoals = new Set(store.list('attempts').filter(row =>
      !row.preflightOnly && ['work', 'repair'].includes(row.kind)).map(row => row.goalId));
    const acceptedPlans = new Set(store.list('plans').filter(plan => plan.acceptedAt).map(plan => plan.taskId));
    const pricedAttempts = store.list('goalCostAttempts');
    for (const listed of goals) {
      const goal = store.require('goals', listed.id);
      if (goal.revision !== listed.revision || implementedGoals.has(goal.id)) continue;
      const roots = tasks.filter(task => task.goalId === goal.id && task.kind === 'plan' && !task.parentId &&
        (!goal.planApproval?.taskId || goal.planApproval.taskId === task.id));
      if (roots.length !== 1 || acceptedPlans.has(roots[0].id) ||
          ['succeeded', 'cancelled', 'archived', 'deleted'].includes(roots[0].status) ||
          pricedAttempts.some(row => row.goalId === goal.id && row.taskId !== roots[0].id)) continue;
      store.put('goals', { ...goal, planApproval: { ...goal.planApproval, taskId: roots[0].id, costPlanning: true } });
    }
  });
}

export function costPlanHasUnscopedWork(store, goalId) {
  return store.list('tasks').some(task => task.goalId === goalId && ['work', 'repair'].includes(task.kind) &&
    !['cancelled', 'deleted', 'archived'].includes(task.status));
}

export function assessCostPlan(engine, goal, task, proposalTasks, intent) {
  const { company, store, adapter } = engine;
  const submitted = costPlanBalance(store.require('goalCostBudgets', goal.id));
  const context = costContext(company, goal, proposalTasks);
  const byKey = new Map(intent.nodes.map(node => [node.key, node]));
  const requiredKeys = intent.nodes.filter(node => node.importance === 'required').map(node => node.key);
  const base = { intent, submitted, contextVersion: context.version, requiredKeys,
    estimate: null, estimateFingerprint: null, minimumMicros: null, fullMicros: null, selectedKeys: [], selectedMicros: null };
  if (!requiredKeys.length || intent.nodes.some(node => !node.importance || !node.modelBasis) || !intent.acceptanceBasis || !intent.reworkBasis) {
    return { ...base, status: 'incomplete', reason: '请退回规划，补充必做和可选分类、选模依据、验收及返工预留依据。' };
  }
  if (proposalTasks.some(node => byKey.get(node.key).importance === 'required' &&
      node.dependencies.some(key => byKey.get(key)?.importance !== 'required'))) {
    return { ...base, status: 'incomplete', reason: '必做任务依赖可选任务。请退回规划并补齐最低交付的前置任务。' };
  }
  const estimate = readPlanEstimate(adapter.taskCost, goal, task, proposalTasks, intent, context) ??
    ownerPlanEstimate(submitted, proposalTasks, context);
  if (!estimate) return { ...base, status: 'incomplete', reason: '宿主还没有覆盖本计划的可信估算。请核对执行器报价能力后退回重新规划。' };
  const reserved = BigInt(estimate.acceptance.micros) + BigInt(estimate.rework.micros);
  const taskAmounts = new Map(estimate.tasks.map(row => [row.key, BigInt(row.estimate.micros)]));
  const minimum = requiredKeys.reduce((sum, key) => sum + taskAmounts.get(key), reserved);
  const full = [...taskAmounts.values()].reduce((sum, amount) => sum + amount, reserved);
  // The unbounded planning call holds the entire balance until its actual bill
  // is reconciled. This projection selects scope only. Approval re-reads the ledger.
  const planningHold = submitted.bestEffortAttempt?.id === task.activeAttemptId && submitted.bestEffortAttempt;
  const available = planningHold ? BigInt(submitted.limitMicros) - BigInt(submitted.settledMicros) - BigInt(submitted.bestEffort.estimateMicros)
    : BigInt(submitted.availableMicros);
  const fitsFull = !submitted.breach && full <= available;
  const fitsMinimum = !submitted.breach && minimum <= available;
  return { ...base, estimate, estimateFingerprint: digest(estimate), minimumMicros: minimum.toString(), fullMicros: full.toString(),
    ...(planningHold ? { planningEstimateMicros: submitted.bestEffort.estimateMicros } : {}),
    selectedKeys: fitsFull ? proposalTasks.map(node => node.key) : requiredKeys,
    selectedMicros: (fitsFull ? full : minimum).toString(), status: fitsMinimum ? 'fits' : 'shortfall',
    reason: fitsFull ? null : fitsMinimum ? '可选任务已延期，以保留验收和返工额度。' :
      submitted.breach ? '执行器的真实费用超出承诺。请核对费用回执。' : '当前可派发余额不足以覆盖最低交付。可追加金额、退回缩小范围，或结束目标。' };
}

export function recheckCostPlan(company, goal, plan, reprice) {
  const cost = plan.costPlan;
  assert(cost?.estimate && cost.selectedKeys.length && cost.selectedMicros !== null,
    'COST_PLAN_ESTIMATE_REQUIRED', '请退回计划，补齐可核对的宿主估算后再派工。');
  const context = costContext(company, goal, plan.proposalTasks);
  assert(context.version === cost.contextVersion,
    'COST_PLAN_ESTIMATE_STALE', '验收检查、模型策略或执行分派已变化，请退回计划重新估算。');
  assert(!costPlanHasUnscopedWork(company.store, goal.id), 'COST_PLAN_UNSCOPED_WORK',
    '此目标还有未纳入提案的旧任务，请先移除这些未派发任务。');
  if (reprice) {
    assert(matchesPlanQuote(company, plan, goal, reprice.task, reprice.executor, context),
      'COST_PLAN_ESTIMATE_STALE', '受信宿主估算已变化或无法核对。请退回此提案重新估算。');
  }
  const balance = costPlanBalance(company.store.require('goalCostBudgets', goal.id));
  assert(!balance.breach && BigInt(balance.availableMicros) >= BigInt(cost.selectedMicros),
    'COST_PLAN_LIMIT', '当前余额无法覆盖此计划版本。请追加金额、退回调整范围，或结束目标。');
  const selected = new Set(cost.selectedKeys);
  return { balance, tasks: plan.proposalTasks.filter(node => selected.has(node.key)) };
}
