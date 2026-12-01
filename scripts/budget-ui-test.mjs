import { chromium, expect } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { startPreview } from './preview-server.mjs';
import { OWNER } from '../src/core/util.js';
import { defaultSimulation } from '../src/adapters/simulated.js';

const server = await startPreview({ seed: false });
const command = (name, args) => server.company.command(OWNER, randomUUID(), name, args);
const project = command('project.save', { name: 'Budget fixture', repoRoot: server.source, mode: 'copy', checks: [] });
const goal = command('goal.create', { title: '累计额度续跑测试', description: 'Isolated test', acceptance: 'Reviewed files', projectId: project.id, plan: false });
const early = command('goal.create', { title: '提前追加额度测试', description: 'Isolated test', acceptance: 'Reviewed files', projectId: project.id, plan: false });
const priced = command('goal.create', { title: '查看完工成本测试', description: 'Isolated test', acceptance: 'Reviewed files', projectId: project.id, plan: false, costLimitUsd: '0.000007' });
const used = server.company.policy().maxGoalRuntimeMs + 1000;
server.company.store.transaction(() => server.company.store.put('goals', { ...goal, runtimeMs: used }));
const tasks = ['额度任务一', '额度任务二'].map(title => command('task.create', { goalId: goal.id, title }));
for (const task of tasks) server.engine.block(task, 'budget', '目标执行时间额度已用完', '请增加公司额度，或缩小目标范围。');
const material = command('task.create', { goalId: goal.id, title: '保留材料等待' });
server.engine.block(material, 'human', '材料未齐', '材料到齐后再审查');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
const errors = []; page.on('pageerror', e => errors.push(e.message));
try {
  await mkdir('test-results/ui', { recursive: true });
  await page.goto(server.url);
  await page.getByRole('button', { name: '查看并回复 →', exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('240.02 分钟');
  await expect(dialog).toContainText('240.00 分钟');
  await page.getByLabel('你的回复').fill('继续');
  await expect(dialog.getByRole('button', { name: '回复并继续', exact: true })).toBeDisabled();
  await page.getByLabel('追加目标累计执行额度（分钟）').fill('60');
  await expect(dialog).toContainText('300.02 分钟');
  await page.screenshot({ path: 'test-results/ui/budget-reply.png' });
  await dialog.getByRole('button', { name: '追加额度并继续', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => tasks.every(t => server.company.store.require('tasks', t.id).status === 'succeeded')).toBe(true);
  expect(server.company.store.require('goals', goal.id).runtimeExtraMs).toBe(3601000);
  expect(server.company.store.require('tasks', material.id).blocker.kind).toBe('human');

  await page.getByRole('button', { name: '项目与目标' }).click();
  await page.locator('.acms-project-group > summary').click();
  await page.getByRole('button', { name: early.title, exact: true }).click();
  const budget = page.getByRole('region', { name: '目标执行额度' });
  const extend = budget.getByRole('button', { name: '追加目标执行额度' });
  await expect(budget).toContainText('240.00 分钟');
  await extend.click();
  const confirm = dialog.getByRole('button', { name: '确认追加' });
  await expect(confirm).toBeDisabled();
  const minutes = dialog.getByLabel('追加目标累计执行额度（分钟）');
  await minutes.fill('0.5');
  await expect(confirm).toBeDisabled();
  await minutes.fill('30');
  await expect(dialog).toContainText('270.00 分钟');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(budget).toContainText('240.00 分钟');
  await extend.click();
  await minutes.fill('30');
  await page.setViewportSize({ width: 375, height: 820 });
  await expect(dialog).toBeInViewport();
  await expect(minutes).toBeFocused();
  await page.screenshot({ path: 'test-results/ui/budget-extension.png' });
  await confirm.click();
  await expect(dialog).toHaveCount(0);
  await expect(budget).toContainText('270.00 分钟');
  expect(server.company.store.require('goals', early.id).runtimeExtraMs).toBe(1800000);
  expect(server.company.store.list('interactions').some(i => i.goalId === early.id)).toBe(false);
  await page.getByRole('button', { name: '关闭详情' }).click();
  let forecastReads = 0;
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/acms/cost/forecast') forecastReads++; });
  await page.getByRole('button', { name: priced.title, exact: true }).click();
  const forecast = page.getByRole('region', { name: '预计完工成本' });
  const forecastRead = forecast.getByRole('button', { name: '查看完工估算' });
  await expect(forecastRead).toBeVisible();
  expect(forecastReads).toBe(0);
  await forecastRead.click();
  await expect(forecast).toContainText('当前没有已通过预算核验的计划估算。');
  await expect(forecast.getByText('完工预估', { exact: true }).locator('xpath=following-sibling::dd[1]')).toHaveText('未知');
  await expect(forecast.getByText('预计预算余裕', { exact: true })).toHaveCount(0);
  expect(forecastReads).toBe(1);
  expect(errors).toEqual([]);
  await verifyLiveBudget(browser);
  await verifyOptionalDeferral(browser);
  await writeFile('test-results/budget-ui-result.json', JSON.stringify({ explicitExtensionRequired: true, extensionMinutes: 60, earlyExtensionMinutes: 30, bothTasksReviewed: true, materialGatePreserved: true, liveUsageWithoutEvents: true, costForecastOnDemand: true, optionalDeferral: true, browserErrors: errors }, null, 2));
  console.log('Budget UI: early extension, explicit budget reply, preserved material gate, live usage, completion forecast, and optional deferral passed.');
} finally { await browser.close(); await server.close(); }

async function verifyLiveBudget(browser) {
  const preview = await startPreview({ seed: false, startEngine: false });
  const livePage = await browser.newPage();
  try {
    const { store } = preview.company;
    const create = (name, args) => preview.company.command(OWNER, randomUUID(), name, args);
    create('policy.update', { patch: { maxGoalRuntimeMs: 360000 } });
    const project = create('project.save', { name: 'Live budget fixture', repoRoot: preview.source, mode: 'copy' });
    const goal = create('goal.create', { projectId: project.id, title: '运行中用量测试', description: 'Isolated test', acceptance: 'Reviewed files', plan: false });
    const task = create('task.create', { goalId: goal.id, title: 'Running without progress events' });
    const time = Date.now();
    store.transaction(() => {
      store.put('tasks', { ...task, status: 'running' });
      store.put('attempts', { id: randomUUID(), goalId: goal.id, taskId: task.id, agentId: task.agentId, kind: task.kind, status: 'running', startedAt: new Date(time - 60000).toISOString() });
      const completed = { goalId: goal.id, taskId: task.id, kind: task.kind, status: 'completed', startedAt: new Date(time - 120000).toISOString() };
      store.put('attempts', { ...completed, id: randomUUID() });
      store.put('attempts', { ...completed, id: randomUUID(), provider: 'paired:fixture', model: 'priced-fixture',
        meteredUsage: { source: 'codex-app-server', counts: { totalTokens: 1 }, estimate: { currency: 'USD', amountPicoUsd: '1',
          rate: { source: 'Owner UI fixture', version: 'ui-v1', modelProvider: 'fixture-channel', model: 'priced-fixture', serviceTier: null,
            uncachedInputMicros: '1', cachedInputMicros: '0', outputMicros: '3', fingerprint: 'b'.repeat(64),
            effectiveFrom: '2026-01-01T00:00:00Z', expiresAt: '2099-01-01T00:00:00Z', capturedAt: completed.startedAt } } } });
    });
    const cursor = store.cursor();
    let snapshots = 0;
    livePage.on('request', request => { if (new URL(request.url()).pathname === '/api/acms/state') snapshots++; });
    await livePage.clock.install({ time });
    await livePage.goto(preview.url);
    await livePage.locator('.acms-project-group > summary').click();
    await livePage.getByRole('button', { name: goal.title, exact: true }).click();
    const budget = livePage.getByRole('region', { name: '目标执行额度', includeHidden: true });
    const used = root => root.getByText('累计已用', { exact: true }).locator('xpath=following-sibling::dd[1]');
    const minutes = async locator => Number.parseFloat((await locator.textContent()).match(/\d+(?:\.\d+)?(?= 分钟)/)?.[0]);
    await expect(used(budget)).toBeVisible();
    const initialUsage = await minutes(used(budget));
    const usage = livePage.getByRole('region', { name: '模型执行用量' });
    await usage.getByRole('button', { name: '查看执行用量' }).click();
    await expect(usage).toContainText('估算费用小计 US$0.000000000001 · 已估价 1 次 · 金额未知 1 次');
    const attemptSummary = usage.locator('summary').filter({ hasText: '已报告 · priced-fixture' });
    await attemptSummary.click();
    const priced = attemptSummary.locator('..');
    await expect(priced.getByText(/Owner UI fixture/)).toBeVisible();
    await expect(priced.getByText(/每百万 token 单价/)).toContainText('缓存读取 US$0.00');
    await livePage.clock.fastForward(120000);
    await expect.poll(() => minutes(used(budget))).toBeGreaterThanOrEqual(initialUsage + 1.9);

    await budget.getByRole('button', { name: '追加目标执行额度' }).click();
    const dialog = livePage.getByRole('dialog');
    await dialog.getByLabel('追加目标累计执行额度（分钟）').fill('2');
    const projection = dialog.getByText(/^预计追加后累计额度/);
    await expect(projection).toContainText('8.00 分钟');
    await livePage.clock.fastForward(300000);
    await expect.poll(() => minutes(used(dialog))).toBeGreaterThanOrEqual(8);
    const updatedUsage = await minutes(used(dialog));
    expect(await minutes(used(budget))).toBeCloseTo(updatedUsage, 1);
    await expect.poll(() => minutes(projection)).toBeGreaterThanOrEqual(10);
    expect(store.cursor()).toBe(cursor);
    expect(snapshots).toBe(1);
  } finally { await livePage.close(); await preview.close(); }
}

async function verifyOptionalDeferral(browser) {
  const preview = await startPreview({ seed: false, startEngine: false });
  const page = await browser.newPage({ viewport: { width: 375, height: 820 } });
  const { adapter, company, engine } = preview;
  const receipt = new Map();
  const optionalCaps = new Map();
  const route = { provider: 'simulation', llmProvider: 'preview', model: 'fixed-ui-cost', reasoningEffort: null };
  adapter.inspectTaskRoute = () => ({ selection: { status: 'selected', chosen: route } });
  adapter.taskCost = {
    id: 'fixed-ui-cost',
    quote: ({ task }) => ({ route, quoteId: 'live-fixed', currency: 'USD',
      upperMicros: task.title === '可选演示' ? optionalCaps.get(task.goalId) ?? '7' : '2' }),
    estimatePlan: ({ tasks }) => ({ quoteId: 'plan-fixed', currency: 'USD',
      tasks: tasks.map(({ key }) => ({ key, micros: '1', route, basis: 'Fixed UI fixture' })),
      acceptance: { micros: '2', basis: 'Fixture checks' }, rework: { micros: '2', basis: 'Fixture rework' } }),
    readReceipt: ({ id }) => receipt.get(id),
    reconcile: () => null,
    async start(input) {
      input.assertCurrent();
      const activation = await adapter.start(input);
      return { ...activation, async dispose() {
        await activation.dispose();
        const { id, authorizationId, currency } = input.authorization;
        receipt.set(id, { attemptId: id, authorizationId, currency, final: true, amountMicros: '1', receiptId: 'ui-' + id });
        return { authorizationId, cleanupConfirmed: true };
      } };
    },
  };
  adapter.handler = input => input.task.kind !== 'plan' ? defaultSimulation(input) : {
    outcome: 'planned', summary: 'Two fixed-price tasks', rationale: 'Keep the required scope affordable.',
    costPlan: { acceptanceBasis: 'Prepare checks', reworkBasis: 'Allow corrections' },
    tasks: [{ key: 'core', title: '必做演示', importance: 'required', modelBasis: 'Fixed test model' },
      { key: 'optional', title: '可选演示', importance: 'optional', modelBasis: 'Fixed test model' }],
  };
  const command = (name, args) => company.command(OWNER, randomUUID(), name, args);
  const project = command('project.save', { name: 'Optional cost fixture', repoRoot: preview.source, mode: 'copy', checks: [] });
  const template = command('workflow.publish', { name: '直接交付', phases: [{ id: 'execute', name: '执行' }] });
  const pricedGoal = title => command('goal.create', { title, description: 'Isolated test', acceptance: 'Required file',
    projectId: project.id, templateId: template.id, costLimitUsd: '0.000010' });
  const goal = pricedGoal('可选预算调整测试');
  const budget = id => company.store.require('goalCostBudgets', id);
  const waitForOptional = id => expect.poll(() => company.store.tasksForGoal(id).some(task => task.status === 'blocked' &&
    task.costBudgetHold?.reasonCode === 'shortfall') && budget(id).reservedAttempts === 0).toBe(true);
  try {
    await engine.start();
    await waitForOptional(goal.id);
    await page.goto(preview.url);
    await page.locator('.acms-project-group > summary .acms-level-tag').click();
    await page.getByRole('button', { name: goal.title, exact: true }).click();
    const panel = page.getByRole('region', { name: '可选任务预算调整' });
    await expect(panel).toContainText('本次延期范围 · 可选演示');
    await expect(panel).toContainText('US$0.000007');
    await expect(panel).toContainText('确认会先进行无付费核价，再决定是否延期。');
    const confirm = panel.getByRole('button', { name: '确认可选项本轮延期' });
    await expect(confirm).toBeDisabled();
    await panel.getByLabel('延期理由').fill('保留必做演示和原验收');
    await confirm.click();
    await expect(panel).toContainText('可选演示 · 本轮延期');
    await expect.poll(() => company.store.require('goals', goal.id).status).toBe('succeeded');
    expect(budget(goal.id).limitMicros).toBe('10');
    expect(adapter.calls.some(call => call.task.title === '可选演示')).toBe(false);

    await page.getByRole('button', { name: '关闭详情' }).click();
    const resumed = pricedGoal('重新核价并继续派发测试');
    await waitForOptional(resumed.id);
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    await page.getByRole('button', { name: resumed.title, exact: true }).click();
    await expect(panel).toContainText('任务会正常执行并使用授权额度。');
    const dispatch = panel.getByRole('button', { name: '重新核价并继续派发', exact: true });
    await expect(dispatch).toBeEnabled();
    optionalCaps.set(resumed.id, '3');
    await dispatch.click();
    await expect(page.getByRole('status').filter({ hasText: '已请求重新核价并继续派发' })).toBeVisible();
    await expect.poll(() => company.store.require('goals', resumed.id).status === 'succeeded' &&
      budget(resumed.id).settledMicros === '3').toBe(true);
    const resumedOptional = adapter.calls.find(call => call.task.goalId === resumed.id && call.task.title === '可选演示');
    expect(resumedOptional?.authorization?.upperMicros).toBe('3');
    expect(budget(resumed.id).limitMicros).toBe('10');
  } finally { await page.close(); await engine.stop(); await preview.close(); }
}
