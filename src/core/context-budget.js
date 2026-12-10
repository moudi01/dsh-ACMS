import { AcmsError, assert, integer } from './util.js';

export const contextKiB = value => integer(value, '上下文上限（KiB）', 0, 65536);
export function contextRetention(value) {
  assert(['adaptive', 'references'].includes(value), 'INVALID_INPUT', '未知上下文保留策略。');
  return value;
}

export function providerContextBudgets(rows) {
  assert(Array.isArray(rows) && rows.length <= 100, 'INVALID_INPUT', '请按执行入口填写上下文预算。');
  const seen = new Set();
  return rows.map(row => {
    const name = row?.provider;
    assert(typeof name === 'string' && name.trim() === name && name.length > 0 && name.length <= 200 && !seen.has(name),
      'INVALID_INPUT', '执行入口名称不能为空或重复。');
    seen.add(name);
    const retention = contextRetention(row.retention ?? 'adaptive');
    return { provider: name, limitKiB: contextKiB(row.limitKiB), ...(retention === 'references' ? { retention } : {}) };
  }).filter(row => row.limitKiB > 0 || row.retention);
}

export function effectiveContextBudget(policy, task, provider) {
  const entry = policy.contextBudgetsByProvider?.find(row => row.provider === provider);
  const limits = { company: policy.contextBudgetKiB ?? 0, task: task.contextBudgetKiB ?? 0, provider: entry?.limitKiB ?? 0 };
  const active = Object.values(limits).filter(n => n > 0);
  return { limitsKiB: limits, provider: provider ?? null, limitBytes: active.length ? Math.min(...active) * 1024 : null,
    retention: entry?.retention === 'references' || task.contextRetention === 'references' ? 'references' : 'adaptive' };
}

export function assertContextFits(bytes, budget, mode) {
  if (budget?.limitBytes && bytes > budget.limitBytes) throw new AcmsError('CONTEXT_BUDGET_EXCEEDED',
    '本轮提示至少需要 ' + bytes + ' 个 UTF-8 字节，超过当前授权上限 ' + budget.limitBytes + '。', { ...budget, requiredBytes: bytes, mode });
}
