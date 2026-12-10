import { digest } from '../core/util.js';
import { pendingDeliveryApproval } from '../core/panel-dashboard.js';

export const reminderEventTypes = ['task.blocked', 'goal.timebox.warning', 'review.rework.gate',
  'plan.approval.proposed', 'plan.approval.required', 'goal.succeeded', 'goal.delivery_approval.required', 'goal.github.check_failed', 'goal.cost_budget.awaiting_receipt',
  'goal.cost_budget.breached', 'attempt.failed', 'attempt.cleanup.failed', 'attempt.recovery', 'integration.reconciling', 'integration.failed'];

const messages = {
  question: '有新的待答问题。点击查看任务。',
  plan: '有计划等待批准。点击查看目标。',
  delivery: '目标交付已完成，等待批准。点击查看交付。',
  completed: '目标已完成。点击查看交付。',
  github: '交付检查失败。点击查看目标和检查结果。',
  receipt: '有执行费用等待核对。点击查看目标。',
  breach: '执行费用超过上界。点击查看目标。',
  failed: '任务已停止，需要处理。点击查看任务。',
};

export function reminderFor(company, event, enabled) {
  const store = company.store, data = JSON.parse(event.body);
  const goal = store.get('goals', event.goal_id);
  if (!goal || ['deleted', 'archived'].includes(goal.status) || goal.legacyBatch) return null;
  const cancelled = goal.status === 'cancelled';
  if (cancelled && !['attempt.cleanup.failed', 'attempt.recovery', 'integration.reconciling'].includes(event.type)) return null;
  const notice = (kind, category, evidence, taskId = null) => enabled(category) ? {
    key: digest([goal.id, kind === 'delivery' ? 'completed' : kind, evidence]), category, message: messages[kind],
    target: { goalId: goal.id, ...(taskId ? { taskId } : {}) },
  } : null;
  if (['task.blocked', 'goal.timebox.warning', 'review.rework.gate'].includes(event.type)) {
    const interaction = data.interactionId && store.get('interactions', data.interactionId);
    const task = interaction && store.get('tasks', interaction.taskId);
    if (interaction?.status === 'pending' && task?.goalId === goal.id && ['blocked', 'paused'].includes(task.status) &&
        (!interaction.taskGeneration || interaction.taskGeneration === task.generation)) {
      return notice('question', 'decisions', interaction.id, task.id);
    }
  }
  if (event.type === 'plan.approval.proposed' || event.type === 'plan.approval.required') {
    const plan = store.get('plans', data.planId);
    const task = store.get('tasks', event.entity_id);
    if (plan?.approvalStatus === 'pending' && task?.blocker?.planId === plan.id && !task.blocker.awaitingPlanningBill &&
        task.generation === plan.generation) return notice('plan', 'decisions', plan.id);
  }
  if (['goal.succeeded', 'goal.delivery_approval.required'].includes(event.type) && goal.status === 'succeeded' && data.deliveryHash === goal.completedDeliveryHash &&
      data.contractVersion === goal.completedContractVersion) {
    const evidence = [data.contractVersion, data.deliveryHash];
    if (enabled('decisions') && pendingDeliveryApproval(company, goal)) return notice('delivery', 'decisions', evidence);
    return event.type === 'goal.succeeded' ? notice('completed', 'completed', evidence) : null;
  }
  if (event.type === 'goal.github.check_failed' && goal.githubFailure && goal.githubFailure.head === data.head &&
      goal.githubFailure.number === data.number && goal.githubFailure.version === data.version &&
      goal.githubFailure.episode === data.episode) {
    return notice('github', 'decisions', [data.number, data.version, data.head, data.episode ?? null]);
  }
  if (event.type.startsWith('goal.cost_budget.')) {
    const budget = store.get('goalCostBudgets', goal.id);
    if (event.type === 'goal.cost_budget.awaiting_receipt' && budget?.bestEffortAttempt?.id === data.attemptId &&
        budget.bestEffortAttempt.status === 'awaiting-receipt') return notice('receipt', 'decisions', data.attemptId);
    if (event.type === 'goal.cost_budget.breached' && budget?.breach?.attemptId === data.attemptId) return notice('breach', 'decisions', data.attemptId);
  }
  if (event.type.startsWith('integration.')) {
    const run = store.get('integrations', data.integrationId);
    if (!run || run.goalId !== goal.id || !['reconciling', 'failed'].includes(run.phase) || (cancelled && run.phase !== 'reconciling')) return null;
    if (run.candidateMergeId || run.compositionRecheckId) {
      const request = run.candidateMergeId ? goal.candidateMerge : goal.compositionRecheck;
      if (request?.id === (run.candidateMergeId ?? run.compositionRecheckId) && ['reconciling', 'failed'].includes(request.status))
        return notice('failed', 'failures', run.id);
    } else {
      const task = store.get('tasks', event.entity_id);
      if (task?.status === 'reconciling' && task.activeIntegrationId === run.id && task.generation === run.generation)
        return notice('failed', 'failures', run.id, task.id);
    }
  }
  if (event.type.startsWith('attempt.') && !data.retry) {
    const task = store.get('tasks', data.taskId), attempt = store.get('attempts', event.entity_id);
    if (attempt?.taskId === task?.id && task?.goalId === goal.id && attempt.taskGeneration === task.generation &&
        (!cancelled || (attempt.cleanupPending && attempt.status === 'reconciling')) &&
        ((task.activeAttemptId === attempt.id && ['failed', 'reconciling'].includes(task.status)) || (attempt.cleanupPending && attempt.cleanupUncertain)))
      return notice('failed', 'failures', attempt.id, task.id);
  }
  return null;
}
