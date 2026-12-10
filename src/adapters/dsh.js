import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { assert, parseResult, digest, OWNER, SYSTEM } from '../core/util.js';
import { executionOccupancy } from '../core/execution-capacity.js';
import { SELECTOR_VERSION, MAX_CANDIDATES, bindingFromAgent, buildCandidates, emptyRequirements, modelPolicyFingerprint, selectRoute, selectionError } from '../core/model-selection.js';
import { inside } from '../runtime/workspaces.js';
import { PairedRuntimes } from './paired.js';
import { reportedRunnerRoute, unknownExecution } from '../runtime/execution-receipt.js';
import { environmentFailure } from '../runtime/preflight.js';
import { readModelCostRates } from '../runtime/model-cost-rates.js';
import { goalCostRoute } from '../core/goal-cost-budget.js';

const TASK_TOOLS = ['read', 'write', 'edit', 'bash', 'terminal_open'];

export class DshAdapter {
  supportsVerifiedTaskPrompt = true;
  bestEffortCost = {
    id: 'dsh-owner-estimate/1',
    start: async input => {
      let dispatched = false, activation;
      try {
        activation = await this.start({ ...input, onDispatch: () => { dispatched = true; } });
      } catch (error) {
        if (!dispatched && this.start === DshAdapter.prototype.start) throw Object.assign(new Error(error.message, { cause: error }), error,
          { noDispatchAuthorizationId: input.authorization.authorizationId });
        throw error;
      }
      return { ...activation, dispose: async () => {
        await activation.dispose();
        return { authorizationId: input.authorization.authorizationId, cleanupConfirmed: true };
      } };
    },
    reconcile: async (authorization, attempt) => {
      const fact = await this.reconcile(attempt);
      return { ...fact, authorizationId: authorization.authorizationId };
    },
  };
  constructor(ctx, company, dataDir, options = {}) { this.ctx = ctx; this.company = company; this.dataDir = dataDir; this.parent = null; this.creatingParent = null; this.activations = new Map(); this.metadata = new Map(); this.diagnostics = new Map(); this.activeProbes = 0; this.paired = options.paired ?? new PairedRuntimes(company, dataDir, { spawn: spec => ctx.subprocess.spawn(spec) }); }
  providers() {
    const native = [...this.ctx.subagents.providers.values()].filter(p => typeof p.prepareContinuable === "function" && p.capabilities.agentOptions).map(p => ({ name: p.name, model: null, capabilities: p.capabilities, persistent: false, local: true, origin: "internal", capabilitySource: "runtime", continuity: "unsupported", runningMessages: typeof this.ctx.subagents.sendMessage === "function" ? "supported" : "unsupported", tools: "supported", sandbox: "supported", inheritsParentContext: p.inheritsParentContext ?? null, cost: null }));
    return [...native, ...this.paired.list().map(p => ({ name: p.id, displayName: p.name, model: p.model, capabilities: {}, persistent: p.persistent, local: false, origin: "external", capabilitySource: "config", continuity: p.persistent === true ? "supported" : p.persistent === false ? "unsupported" : "unknown", runningMessages: p.runtime === "codex-app-server" ? "supported" : "unknown", tools: "unknown", sandbox: "unknown", inheritsParentContext: null, reasoningEffort: p.reasoningEffort, probeSupported: p.probeSupported, probeReason: p.probeReason, cost: null }))];
  }
  healthKey(route) { return digest([route.provider, route.llmProvider || '', route.model, route.reasoningEffort || '']); }
  healthFor(route, defaultEffort = route.reasoning?.effective) {
    let result = this.company.store?.get('modelHealth', this.healthKey(route));
    if (route.reasoningEffort) {
      const fallback = this.company.store?.get('modelHealth', this.healthKey({ ...route, reasoningEffort: null }));
      if (result?.status === 'available' && result.reasoning?.effective && result.reasoning.effective !== route.reasoningEffort) result = null;
      // Older failed default probes did not retain a depth. Keep the current default unavailable until expiry.
      const probedEffort = fallback?.reasoning?.effective ?? fallback?.probedEffort ??
        (fallback?.status === 'unavailable' ? defaultEffort : null);
      if (probedEffort === route.reasoningEffort && (!result || fallback.checkedAt > result.checkedAt)) result = fallback;
    }
    return result && Date.now() - Date.parse(result.checkedAt) < 10 * 60000 ? result : { status: 'untested', reason: result ? '上次检测已过期，请重新检测' : '尚未执行实际连通性检测' };
  }
  defaultModel() { return this.ctx.get?.('agentDefaultModel')?.currentSelection() ?? {}; }
  ordered(providers) {
    const order = ['spawn', 'fork'];
    return providers.slice().sort((a, b) => (order.indexOf(a.name) < 0 ? 100 : order.indexOf(a.name)) - (order.indexOf(b.name) < 0 ? 100 : order.indexOf(b.name)));
  }
  async modelCatalog() {
    // Use DSH's live registries; provider aliases are not model identities.
    const policy = this.company.policy(); const defaults = this.defaultModel();
    const providers = this.ordered(this.providers().filter(p => !policy.allowedProviders.length || policy.allowedProviders.includes(p.name)));
    const llm = this.ctx.get?.('llm'); const native = []; const warnings = [];
    if (llm && providers.some(p => p.capabilities.agentOptions)) {
      const registrations = llm.listProviders();
      const results = await Promise.allSettled(registrations.map(p => llm.listModels(p.id)));
      results.forEach((r, i) => { if (r.status === 'fulfilled') native.push(...r.value); else warnings.push(`无法读取 ${registrations[i].name} 的模型列表`); });
      if (defaults.model && registrations.some(p => p.id === defaults.provider) && !native.some(m => m.id === defaults.model && m.provider === defaults.provider)) native.unshift({ id: defaults.model, provider: defaults.provider });
      native.sort((a, b) => Number(b.provider === defaults.provider && b.id === defaults.model) - Number(a.provider === defaults.provider && a.id === defaults.model) || Number(b.provider === defaults.provider) - Number(a.provider === defaults.provider));
    }
    const models = new Map();
    const add = (model, p, llmProvider = '') => {
      if (!model || (policy.allowedModels.length && !policy.allowedModels.includes(model))) return;
      const entry = models.get(model) ?? { id: model, routes: [] };
      const info = native.find(m => m.id === model && m.provider === llmProvider);
      const savedDepth = defaults.model === model && defaults.provider === llmProvider ? defaults.reasoningEffort : null;
      const reasoning = p.origin === 'external' ? { effective: p.reasoningEffort, source: '配对 agent 声明', selectable: false, efforts: [] } : { effective: savedDepth ?? info?.reasoning?.defaultEffort ?? null, configured: savedDepth ?? info?.reasoning?.defaultEffort ?? null, efforts: info?.reasoning?.efforts ?? [], selectable: !!info?.reasoning?.efforts?.length, source: savedDepth ? 'DSH 默认配置' : 'DSH 模型列表' };
      const route = { provider: p.name, llmProvider, displayName: p.displayName || llm.listProviders().find(x => x.id === llmProvider)?.name || llmProvider, reasoning, persistent: p.persistent, origin: p.origin, capabilitySource: p.capabilitySource ?? (p.origin === "external" ? "config" : "runtime"), continuity: p.continuity ?? (p.persistent === true ? "supported" : p.persistent === false ? "unsupported" : "unknown"), runningMessages: p.runningMessages ?? "unknown", tools: p.tools ?? "unknown", sandbox: p.sandbox ?? "unknown", cost: null, inheritsParentContext: p.inheritsParentContext, probeSupported: p.probeSupported, probeReason: p.probeReason, health: this.healthFor({ provider: p.name, llmProvider, model, reasoningEffort: reasoning.effective }, reasoning.effective) };
      if (!entry.routes.some(r => r.provider === p.name && r.llmProvider === llmProvider)) entry.routes.push(route);
      models.set(model, entry);
    };
    for (const p of providers) {
      if (p.capabilities.agentOptions) for (const m of native) add(m.id, p, m.provider);
      else add(p.model, p);
    }
    const first = [...models.values()].flatMap(m => m.routes.filter(r => r.health.status !== 'unavailable').map(r => ({ model: m.id, ...r })))[0];
    return { models: [...models.values()], defaultSelection: first ?? null, warnings };
  }
  diagnostic(work, signal, timeoutMs = 45000) {
    const id = randomUUID(); const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error(`模型检测超时（${timeoutMs / 1000} 秒）`)), timeoutMs);
    const abort = () => controller.abort(signal.reason); signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
    const promise = Promise.resolve().then(() => work(controller.signal)).finally(() => { clearTimeout(timeout); signal?.removeEventListener('abort', abort); this.diagnostics.delete(id); });
    this.diagnostics.set(id, { controller, promise }); return promise;
  }
  async routeDetails(route, signal) {
    // Resolve metadata for the route that was already selected. Selection must not run again
    // here: the recorded route, model details and activation arguments have to describe the
    // same provider/model/reasoning decision.
    const provider = this.providers().find(p => p.name === route.provider);
    assert(provider, "NO_PROVIDER", "当前执行配置已移除或未配对，请从 DSH 模型列表选择，或先配对外部 agent");
    const routeModel = route.model ?? provider.model;
    const routeLlmProvider = route.llmProvider ?? provider.llmProvider ?? "";
    assert(routeModel, "NO_PROVIDER", "当前执行配置未提供具体模型，请重新选择后再执行");
    const requested = route.reasoningEffort ?? null;
    const input = { provider: provider.name, llmProvider: routeLlmProvider, model: routeModel, ...(requested ? { reasoningEffort: requested } : {}) };
    const key = this.healthKey({ provider: provider.name, llmProvider: routeLlmProvider, model: routeModel });
    const cached = this.metadata.get(key);
    let details = cached && Date.now() - cached.at < 60000 ? cached.value : null;
    if (!details) {
      details = await this.diagnostic(async checkSignal => {
        if (provider.capabilities.agentOptions) {
          const info = await this.ctx.get("llm").resolveModelInfo(routeLlmProvider, routeModel, checkSignal);
          const defaultSelection = this.defaultModel(); const same = defaultSelection.provider === routeLlmProvider && defaultSelection.model === routeModel;
          return { reasoning: { efforts: info.reasoning?.efforts ?? [], effective: (same ? defaultSelection.reasoningEffort : null) ?? info.reasoning?.defaultEffort ?? null, source: same && defaultSelection.reasoningEffort ? "DSH 默认配置" : info.reasoning?.defaultEffort ? "模型通道配置" : "服务默认（未公开）", selectable: !!info.reasoning?.efforts?.length } };
        }
        return { reasoning: { effective: provider.reasoningEffort ?? null, source: "配对 agent 声明", selectable: false, efforts: [] } };
      }, signal, 20000);
      this.metadata.set(key, { at: Date.now(), value: details });
    }
    let effective = details.reasoning.effective;
    if (requested) {
      const listed = details.reasoning.selectable === true && (details.reasoning.efforts ?? []).some(effort => effort.id === requested);
      if (!listed && details.reasoning.effective !== requested) {
        const known = details.reasoning.selectable === true || details.reasoning.effective != null;
        const error = new Error("所选执行方式不支持这个思考深度（要求 " + requested + "）");
        error.name = "AcmsError"; error.code = "REASONING_UNSUPPORTED"; error.reason = known ? "route_mismatch" : "capability_unknown";
        throw error;
      }
      effective = requested;
    }
    return { ...details, reasoning: { ...details.reasoning, configured: details.reasoning.effective, effective, source: requested ? "角色指定" : details.reasoning.source }, health: this.healthFor({ ...input, reasoningEffort: effective }, details.reasoning.effective), provider: provider.name, model: routeModel, llmProvider: routeLlmProvider };
  }
  async modelDetails(input, signal) {
    const provider = await this.choose(input, { ignoreHealth: true });
    const route = { provider: provider.name, llmProvider: provider.llmProvider ?? "", model: provider.model, reasoningEffort: input.reasoningEffort ?? null };
    const details = await this.routeDetails(route, signal);
    return { ...details, environment: await this.inspectEntry(provider, { ...route, reasoningEffort: details.reasoning.effective }, undefined, details.reasoning.configured) };
  }
  async inspectEntry(provider, route, task, defaultEffort) {
    const health = this.healthFor(route, defaultEffort);
    const modelVerification = { status: health.status, checkedAt: health.checkedAt ?? null };
    if (provider.origin === 'external') return {
      mounted: 'unknown', authorization: 'unknown', modelVerification,
      ...await this.paired.inspectEntry?.(provider.name),
    };
    const registry = this.ctx.get?.('tools') ?? this.ctx.tools;
    // ACMS native children inherit the parent composition. Global absence
    // alone is inconclusive when a DSH agent preset can provide scoped tools.
    const presets = this.ctx.get?.('agentPresets');
    const parent = task && presets && registry?.get ? await this.root() : this.parent;
    const canInspect = typeof registry?.get === 'function' && (!presets || !!parent);
    const names = canInspect ? TASK_TOOLS.filter(name => registry.get(name, parent?.agent)) : [];
    const write = task?.requiresArtifacts === true;
    const read = task?.kind === 'review';
    const required = write || read || task?.requirements?.tools === 'required';
    const command = names.includes('bash') || names.includes('terminal_open');
    const mounted = canInspect ? (write ? names.includes('write') || names.includes('edit') || command :
      read ? names.includes('read') || command : names.length > 0) ? 'available' : 'missing' : 'unknown';
    const policy = parent?.agent?.ctx?.get?.('sandboxPolicy') ?? this.ctx.get?.('sandboxPolicy');
    const session = parent?.agent?.session;
    const sandboxMode = (session ? policy?.overrideOf?.(session) : null) ?? policy?.defaultMode;
    const approval = parent?.agent?.ctx?.get?.('approval') ?? this.ctx.get?.('approval');
    const authorization = write && sandboxMode === 'read-only' && !approval && !command && mounted === 'available' ? 'denied' : 'unknown';
    const failures = [];
    if (required && mounted === 'missing') failures.push(environmentFailure('tools', write ? '文件写入' : read ? '文件读取' : '文件或命令工具', true));
    if (authorization === 'denied') failures.push(environmentFailure('authorization', '文件写入', true));
    const companyMs = this.company.policy().turnTimeoutMs;
    return { entry: 'available', mounted, tools: names, authorization, modelVerification,
      sandboxMode: ['read-only', 'workspace-write', 'danger-full-access'].includes(sandboxMode) ? sandboxMode : null,
      limits: { companyMs, runnerMs: null, idleMs: null, hostCleanupMs: null, runnerCleanupMs: null,
        disposeMs: null, effectiveTotalMs: companyMs, effectiveLimitKnown: false, earliestKnownTimeoutMs: companyMs, runnerSource: 'unknown' }, failures };
  }
  async inspectTaskRoute(task, agent) {
    const selection = await this.select(agent, { requirements: task.requirements, task });
    if (selection.status !== 'selected') return { selection, report: { entry: 'unknown', mounted: 'unknown', authorization: 'unknown', failures: [] } };
    const provider = this.providerFor(selection);
    const report = await this.inspectEntry(provider, selection.chosen, task, selection.routeDefault?.reasoningEffort);
    return { selection, report: { ...report, routeVersion: digest([selection.chosen.candidateId, selection.chosen.reasoningEffort,
      report.entryVersion ?? null, report.sandboxMode ?? null]) } };
  }
  async probeModel(input, signal) {
    assert(!this.activeProbes, 'MODEL_CHECK_BUSY', '已有模型检测正在进行，请稍候');
    assert(executionOccupancy(this.company.store, this).used < this.company.policy().maxConcurrent,
      'ACTIVE_LIMIT', '执行资源已满，请等待任务结束后再检测');
    this.activeProbes++;
    if (this.company.store) this.company.store.transaction(() => this.company.store.event('model.probe.started', String(input.model ?? input.provider ?? 'probe'), { provider: input.provider ?? null, model: input.model ?? null }, OWNER));
    let result, probedEffort = null, cleanupPending = false; const started = Date.now();
    try {
      const provider = await this.choose(input, { ignoreHealth: true });
      input = { ...input, provider: provider.name, llmProvider: provider.llmProvider ?? '', model: provider.model };
      result = await this.diagnostic(async checkSignal => {
        if (!provider.capabilities.agentOptions) {
          probedEffort = provider.reasoningEffort ?? null;
          const response = await this.paired.run(provider.name, { mode: 'probe', cwd: path.join(this.dataDir, 'diagnostics', randomUUID()), prompt: 'Reply OK only.', contextKey: null }, checkSignal);
          return { reasoning: { effective: response.reasoningEffort ?? null, source: '执行器实际返回', selectable: false, efforts: [] } };
        }
        const details = await this.modelDetails(input, checkSignal); let finished = false;
        probedEffort = details.reasoning.effective;
        for await (const chunk of this.ctx.get('llm').stream({ provider: provider.llmProvider, model: provider.model, ...(details.reasoning.effective ? { reasoningEffort: details.reasoning.effective } : {}), messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply OK only. This is a connectivity check.' }] }], tools: [], maxTokens: 64, signal: checkSignal })) {
          if (chunk.type === 'finish') { assert(!['error', 'content-filter'].includes(chunk.reason), 'MODEL_PROBE_FAILED', '模型请求未正常结束'); finished = true; }
        }
        assert(finished, 'MODEL_PROBE_FAILED', '模型连接结束但没有返回完成标记'); return details;
      }, signal);
      result = { ...result, status: 'available', reason: '实际模型请求已成功完成' };
    } catch (e) {
      cleanupPending = e.cleanupUncertain === true;
      if (signal?.aborted || this.closing || e.code === 'PAIRED_PROBE_UNSUPPORTED') throw e;
      result = { status: 'unavailable', probedEffort, reason: diagnosticMessage(e), code: String(e.code ?? 'MODEL_CHECK_FAILED') };
    } finally { if (!cleanupPending) { this.activeProbes--; if (this.company.store) this.company.store.transaction(() => this.company.store.event('model.probe.finished', String(input.model ?? input.provider ?? 'probe'), { provider: input.provider ?? null, model: input.model ?? null }, OWNER)); } }
    result = { ...result, id: this.healthKey(input), checkedAt: new Date().toISOString(), latencyMs: Date.now() - started };
    if (this.company.store) this.company.store.transaction(() => { this.company.store.put('modelHealth', result); this.company.store.event('model.checked', result.id, { status: result.status }, OWNER); });
    return result;
  }
  async root() {
    if (this.parent) return this.parent;
    if (!this.creatingParent) this.creatingParent = this.ctx.agents.create({ sessionId: `acms-root-${randomUUID()}`, meta: { cwd: this.dataDir }, agentOptions: {} }).then(handle => { this.parent = handle; return handle; });
    return this.creatingParent;
  }
  preferences() {
    const saved = this.company.store?.get?.("modelPreferences", "model");
    return saved && Array.isArray(saved.order) ? { revision: saved.revision ?? 0, order: saved.order } : { revision: 0, order: [] };
  }
  candidates(catalog) {
    return buildCandidates({ providers: this.providers(), catalog, policy: this.company.policy() });
  }
  costDefaultFingerprint() {
    const { provider, model, reasoningEffort } = this.defaultModel();
    return digest([provider ?? null, model ?? null, reasoningEffort ?? null]);
  }
  independentNativeRoute(route) {
    const registration = this.ctx.subagents.providers.get(route.provider);
    return registration?.inheritsParentContext === false && registration.capabilities?.agentOptions === true &&
      typeof registration.prepareContinuable === 'function';
  }
  previousTaskRoute(task, agent) {
    const rows = this.company.store?.attemptUsageRows?.('task', task.id);
    if (!rows) return null;
    for (const { attempt } of rows) {
      if (attempt.id === task.activeAttemptId || attempt.preflightOnly || attempt.taskGeneration !== task.generation ||
          attempt.agentId !== agent.id || !attempt.selection?.chosen) continue;
      return { ...attempt.selection.chosen, attemptId: attempt.id,
        costSelected: ['lower-listed-rates', 'retry-route'].includes(attempt.selection.costComparison?.reason) };
    }
    return null;
  }
  async select(agent, { ignoreHealth = false, requirements, task } = {}) {
    const budgetRouting = task?.kind === 'work' && task.costRouting === undefined && task.goalId &&
      this.company.store?.get('goalCostBudgets', task.goalId)?.compareCostRoutes === true;
    const costRouting = task?.costRouting === true || budgetRouting ? {
      kind: task.kind, defaultFingerprint: this.costDefaultFingerprint(),
      reviewScope: task.origin?.kind === 'owner-review-request' && task.reviewOf ? task.reviewScope : null,
      read: () => readModelCostRates(this.dataDir), previous: () => this.previousTaskRoute(task, agent),
      available: route => this.healthFor(route).status !== 'unavailable',
      allowsComparison: route => this.independentNativeRoute(route),
    } : null;
    const catalog = await this.modelCatalog();
    const policy = this.company.policy();
    const healthForRoute = route => {
      const health = this.healthFor(route);
      // A probe at a disclosed depth cannot verify a still-undisclosed default.
      if (requirements?.verified === 'required' && !route.reasoningEffort && health.reasoning?.effective) return { status: 'untested' };
      return health;
    };
    const selection = selectRoute({ candidates: this.candidates(catalog), preferences: this.preferences(), requirements: requirements ?? {},
      binding: bindingFromAgent(agent), policy, ignoreHealth, costRouting, healthForRoute });
    if (budgetRouting && selection.costComparison) selection.costComparison.authorization = 'goal-cost-budget';
    return selection;
  }
  async modelContext(requirements) {
    const selection = await this.select({ provider: "auto", model: "" }, { requirements });
    const preferences = this.preferences();
    return {
      selectionVersion: SELECTOR_VERSION,
      preferences: { revision: preferences.revision, order: preferences.order },
      candidates: selection.considered.slice(0, MAX_CANDIDATES),
      requirementsDefaults: emptyRequirements(),
      policy: { allowedProviders: this.company.policy().allowedProviders ?? [], allowedModels: this.company.policy().allowedModels ?? [] }
    };
  }
  providerFor(selection) {
    if (!selection || selection.status !== "selected") throw selectionError(selection);
    const chosen = selection.chosen;
    const provider = this.providers().find(p => p.name === chosen.provider);
    assert(provider, "NO_PROVIDER", "当前执行配置已移除或未配对，请从 DSH 模型列表选择，或先配对外部 agent");
    if (!provider.capabilities?.agentOptions) return { ...provider, model: chosen.model, llmProvider: "" };
    return { ...provider, model: chosen.model, llmProvider: chosen.llmProvider ?? "" };
  }
  async choose(agent, { ignoreHealth = false, requirements } = {}) {
    const selection = await this.select(agent, { ignoreHealth, requirements });
    if (selection.status !== "selected") throw this.selectionFailure(agent, selection);
    return this.providerFor(selection);
  }
  selectionFailure(agent, selection, { explainDepth = true } = {}) {
    const binding = bindingFromAgent(agent);
    if (binding.provider && !this.providers().some(p => p.name === binding.provider)) { const error = selectionError(selection); error.code = "NO_PROVIDER"; return error; }
    if (explainDepth && binding.reasoningEffort) {
      const provider = this.providers().find(p => p.name === binding.provider);
      if (provider && !provider.capabilities?.agentOptions) { const error = new Error("外部执行器使用其自身配置的思考深度，请在模型详情中查看"); error.name = "AcmsError"; error.code = "REASONING_UNSUPPORTED"; error.details = { selection }; return error; }
    }
    return selectionError(selection);
  }
  depthSelectionFailure(selection, provider, reason) {
    const explicit = selection.binding?.mode === "explicit";
    const chosen = selection.chosen;
    const message = "所选执行方式不支持要求的思考深度：" + provider.name + " / " + provider.model + (chosen?.reasoningEffort ? " / " + chosen.reasoningEffort : "");
    return {
      ...selection, status: "blocked", chosen: null,
      blocked: { code: explicit ? "EXPLICIT_BINDING_UNAVAILABLE" : "NO_ELIGIBLE_CANDIDATE", message },
      fallbacks: [...(selection.fallbacks ?? []), { candidateId: chosen?.candidateId ?? null, model: provider.model, provider: provider.name, reason: reason ?? "route_mismatch", detail: message }].slice(0, MAX_CANDIDATES)
    };
  }
  recordRoute(attempt, selection, provider, llmProvider, reasoningEffort) {
    if (!attempt?.id || !this.company.store) return;
    this.company.store.transaction(() => {
      const saved = this.company.store.require("attempts", attempt.id);
      this.company.store.put("attempts", { ...saved, selection, provider: provider.name, model: provider.model, llmProvider, reasoningEffort });
      this.company.store.event("attempt.route.selected", attempt.id, { selection }, SYSTEM);
    });
  }
  assertTaskRouteCurrent(agent, selection) {
    if (!selection) return;
    const current = agent.id && agent.revision != null ? this.company.store?.get('agents', agent.id) : agent;
    assert(current && current.revision === agent.revision && (current.status == null || current.status === 'available') &&
      selection.policyFingerprint === modelPolicyFingerprint(this.company.policy()) &&
      selection.preferencesRevision === this.preferences().revision,
    'ROUTE_PREFLIGHT_STALE', '执行角色、模型策略或偏好已更新，需要重新选路并预检');
    if (selection.chosen) {
      const health = this.healthFor(selection.chosen, selection.routeDefault?.reasoningEffort);
      assert(health.status !== 'unavailable' && (selection.taskRequirements?.verified !== 'required' || health.status === 'available'),
        'ROUTE_PREFLIGHT_STALE', '所选深度的检测状态已变化，需要重新选路并预检');
      if (selection.chosen.origin === 'external') {
        const paired = this.paired.list().find(model => model.id === selection.chosen.provider);
        assert(paired?.model === selection.chosen.model && (paired.reasoningEffort ?? null) === selection.chosen.reasoningEffort,
          'ROUTE_PREFLIGHT_STALE', '配对入口的模型或深度已变化，需要重新选路并预检');
      }
    }
    const comparison = selection.costComparison;
    if (comparison?.defaultFingerprint) {
      assert(this.costDefaultFingerprint() === comparison.defaultFingerprint,
        'ROUTE_PREFLIGHT_STALE', 'DSH 默认模型或思考深度已变化，需要重新选路并预检');
    }
    if (comparison?.sourceState) {
      const source = readModelCostRates(this.dataDir);
      assert(source.state === comparison.sourceState && (source.fingerprint ?? null) === comparison.sourceFingerprint,
        'ROUTE_PREFLIGHT_STALE', '本机费率已变化，需要重新选路并预检');
    }
    if (['lower-listed-rates', 'retry-route'].includes(comparison?.reason)) {
      assert(this.independentNativeRoute(selection.chosen) && this.healthFor(selection.chosen).status !== 'unavailable',
        'ROUTE_PREFLIGHT_STALE', '已选费率或续用路线的可用性已变化，需要重新选路并预检');
    }
  }
  async start({ task, attempt, agent, prompt, continuation, assertPromptCurrent, verifyPromptMaterials, signal, onAccepted, routeSelection, assertCurrent, authorization, onDispatch }) {
    const selection = routeSelection ?? await this.select(agent, { requirements: task.requirements, task });
    let routed = selection;
    const beforeDispatch = () => {
      signal.throwIfAborted();
      assertCurrent?.();
      this.assertTaskRouteCurrent(agent, routed);
    };
    beforeDispatch();
    if (selection.status !== "selected") throw this.selectionFailure(agent, selection, { explainDepth: false });
    const provider = this.providerFor(selection);
    const checkAuthorizedRoute = reasoningEffort => {
      if (authorization) assert(digest(goalCostRoute({ ...selection, chosen: { ...selection.chosen, reasoningEffort } })) === digest(authorization.route),
        'COST_AUTHORIZATION_STALE', '实际模型或思考深度已变化，请重新核对费用选路。');
    };
    if (provider.origin === "external") {
      const reasoningEffort = selection.chosen.reasoningEffort ?? provider.reasoningEffort ?? null;
      checkAuthorizedRoute(reasoningEffort);
      this.recordRoute(attempt, selection, provider, null, reasoningEffort);
      const input = { mode: "task", attemptId: attempt.id, generation: attempt.taskGeneration, kind: task.kind, cwd: task.workspace.path, contextKey: attempt.contextKey, prompt, onAccepted, beforeDispatch };
      input.execution = this.paired.execution(provider.name, input);
      if (continuation && input.execution.persistent && input.execution.runtime === 'codex-app-server') {
        input.taskContinuation = { candidate: continuation, assertCurrent: assertPromptCurrent, verifyMaterials: verifyPromptMaterials,
          entryVersion: attempt.environment?.runtime?.entryVersion,
          routeVersion: attempt.environment?.runtime?.routeVersion, policyFingerprint: selection.policyFingerprint,
          preferencesRevision: selection.preferencesRevision, chosen: selection.chosen.candidateId };
      }
      // Commit the selected route and exact run/session keys before any launch.
      this.company.store.transaction(() => {
        const saved = this.company.store.require("attempts", attempt.id);
        this.company.store.put("attempts", { ...saved, provider: provider.name, model: provider.model, kind: task.kind, execution: input.execution });
      });
      onDispatch?.();
      const result = this.paired.run(provider.name, input, signal).then(r => {
        const reportedRoute = reportedRunnerRoute(input.execution, r);
        if (reportedRoute) this.company.store.transaction(() => {
          const saved = this.company.store.require('attempts', attempt.id);
          this.company.store.put('attempts', { ...saved, reportedRoute, reasoningEffort: reportedRoute.reasoningEffort });
        });
        return r.output;
      });
      return { accepted: false, childId: attempt.id, parentId: null, provider: provider.name, model: provider.model, reasoningEffort, result, dispose: () => result.catch(error => { if (error.cleanupUncertain) throw error; }) };
    }
    let details = null;
    if (provider.capabilities.agentOptions) {
      try { details = await this.routeDetails({ provider: provider.name, llmProvider: provider.llmProvider ?? "", model: provider.model, reasoningEffort: selection.chosen.reasoningEffort ?? null }, signal); }
      catch (error) { beforeDispatch(); if (error.code !== "REASONING_UNSUPPORTED") throw error; throw selectionError(this.depthSelectionFailure(selection, provider, error.reason)); }
      const effective = details.reasoning.effective ?? null;
      if (routed.chosen.reasoningEffort !== effective) {
        routed = { ...routed, chosen: { ...routed.chosen, reasoningEffort: effective } };
        const health = this.healthFor(routed.chosen, details.reasoning.configured);
        if (health.status === 'unavailable' || routed.taskRequirements?.verified === 'required' && health.status !== 'available') {
          const reason = health.status === 'unavailable' ? 'health_unavailable' : 'capability_unknown';
          throw selectionError({ ...routed, status: 'blocked', chosen: null,
            blocked: { code: 'NO_ELIGIBLE_CANDIDATE', message: '所选模型最终深度 ' + (effective ?? '未知') + ' 没有可用的检测记录。' },
            fallbacks: [{ ...routed.chosen, reason }, ...routed.fallbacks].slice(0, MAX_CANDIDATES) });
        }
      }
    }
    const reasoningEffort = details?.reasoning.effective ?? routed.chosen.reasoningEffort ?? provider.reasoningEffort ?? null;
    checkAuthorizedRoute(reasoningEffort);
    const parentHandle = await this.root();
    this.recordRoute(attempt, routed, provider, provider.capabilities?.agentOptions ? provider.llmProvider : null, reasoningEffort);
    beforeDispatch();
    onDispatch?.();
    const activation = await this.ctx.subagents.startActivation({ provider: provider.name, label: attempt.contextKey,
      request: { parent: parentHandle.agent, cwd: task.workspace.path, prompt: [{ type: "text", text: prompt }],
        ...(provider.capabilities.agentOptions ? { agentOptions: { provider: provider.llmProvider, model: provider.model, ...(reasoningEffort ? { reasoningEffort } : {}) } } : {}),
        ...(provider.capabilities.depthLimit ? { maxDepth: 1 } : {}),
      }, signal, delivery: "caller" });
    this.activations.set(attempt.id, activation);
    let disposing;
    const dispose = () => disposing ??= Promise.resolve(activation.dispose()).finally(() => { this.activations.delete(attempt.id); signal.removeEventListener("abort", abort); });
    const abort = () => { dispose().catch(() => {}); };
    signal.addEventListener("abort", abort, { once: true }); if (signal.aborted) abort();
    const result = Promise.resolve(activation.result).then(value => {
      assert(value.stopReason === "completed", "PROVIDER_FAILED", value.diagnostic ?? ("Provider ended with " + value.stopReason));
      return parseResult(value.structured ?? value.output?.filter(b => b.type === "text").map(b => b.text).join("\n"));
    });
    return { childId: activation.childId, parentId: parentHandle.agent.id, provider: provider.name, model: provider.model, reasoningEffort, result, dispose,
      threadMode: 'new' };
  }
  canSteer(attempt) {
    return this.activations.has(attempt.id) && typeof this.ctx.subagents.sendMessage === 'function' || this.paired.canSteer?.(attempt.id) === true;
  }
  async steer(attempt, text, signal) {
    signal?.throwIfAborted();
    if (attempt.provider?.startsWith('paired:')) return this.paired.steer(attempt.id, text, signal);
    const activation = this.activations.get(attempt.id);
    assert(activation && activation.childId === attempt.childId, 'CHAT_STALE', '原执行已结束或正在关闭');
    return this.ctx.subagents.sendMessage(this.parent.agent, activation.childId, [{ type: 'text', text }], { signal });
  }
  async taskMessages(attempt) {
    if (attempt.provider?.startsWith('paired:')) return this.paired.taskMessages?.(attempt.id) ?? [];
    const messages = this.ctx.agents.get(attempt.childId)?.session?.deriveMessages() ?? [];
    return messages.filter(m => m.role === 'assistant').slice(-20).map((m, i) => ({ id: m.id ?? `assistant-${i}`, text: m.content?.filter(b => b.type === 'text').map(b => b.text).join('\n') ?? '' }));
  }
  async chat({ agent, prompt, cwd, contextKey, signal, onAccepted, onText }) {
    const selection = await this.select(agent);
    if (selection.status !== 'selected') throw this.selectionFailure(agent, selection);
    const provider = this.providerFor(selection);
    if (provider.origin === 'external') {
      const response = await this.paired.run(provider.name, { mode: 'task', cwd, contextKey, freshContext: true, onAccepted,
        prompt: `${prompt}\nThis is a standalone conversation in a private scratch directory. Return only JSON {"outcome":"completed","summary":"your natural-language reply","artifacts":[]}. Do not alter company state.` }, signal);
      const text = response.output.summary; if (text) onText(text); return text;
    }
    let details;
    try { details = await this.routeDetails({ provider: provider.name, llmProvider: provider.llmProvider ?? '', model: provider.model, reasoningEffort: selection.chosen.reasoningEffort ?? null }, signal); }
    catch (error) { if (error.code !== 'REASONING_UNSUPPORTED') throw error; throw selectionError(this.depthSelectionFailure(selection, provider, error.reason)); }
    let text = '', accepted = false, finished = false;
    for await (const chunk of this.ctx.get('llm').stream({ provider: provider.llmProvider, model: provider.model,
      ...(details.reasoning.effective ? { reasoningEffort: details.reasoning.effective } : {}),
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }], tools: [], maxTokens: 4096, signal })) {
      if (!accepted) { onAccepted(); accepted = true; }
      if (chunk.type === 'text-delta') { text += chunk.text; onText(text); }
      if (chunk.type === 'finish') { assert(!['error', 'content-filter'].includes(chunk.reason), 'CHAT_MODEL', '模型请求未正常结束'); finished = true; }
    }
    assert(finished, 'CHAT_MODEL', '模型连接提前结束'); return text;
  }
  async reconcile(attempt) {
    if (attempt.provider?.startsWith('paired:')) return this.paired.readProgress(attempt);
    const state = await this.readProgress(attempt);
    // Legacy DSH summaries do not certify the complete ACMS execution identity
    // or descendant cleanup. Never turn an idle session into permission to retry.
    if (state?.reason) return unknownExecution(state.reason, state.code);
    if (!attempt.childId) return { status: 'unknown', reason: 'Startup may have been accepted before the child ID was saved. Inspect the previous run before retrying.' };
    try {
      const entries = await this.ctx.subagents.listDescendants(attempt.parentId);
      const entry = entries.find(e => e.id === attempt.childId || e.sessionId === attempt.childId);
      if (entry?.status === 'running') return { status: 'unknown', reason: 'The prior child is still reported as running' };
      // An inactive child is not proof that external side effects have completed.
      return { status: 'unknown', reason: 'Previous activation requires result/side-effect reconciliation', childId: attempt.childId };
    } catch { return { status: 'unknown', reason: 'Previous DSH activation cannot be authoritatively inspected' }; }
  }
  async readProgress(attempt) {
    if (attempt.provider?.startsWith('paired:')) return this.paired.readProgress(attempt);
    const provider = this.ctx.subagents.providers.get(attempt.provider);
    const stateFile = provider?.config?.stateFile;
    if (!stateFile) return null;
    try {
      const directory = path.dirname(stateFile); const index = JSON.parse(await fs.readFile(stateFile, 'utf8')); const entry = index[attempt.contextKey];
      if (!entry?.summaryFile) return null;
      const summaryPath = path.resolve(directory, entry.summaryFile); assert(inside(directory, summaryPath), 'PROGRESS_PATH', 'Provider summary escapes its state directory');
      const summary = JSON.parse(await fs.readFile(summaryPath, 'utf8'));
      let locked = true; try { await fs.access(summaryPath.replace(/\.summary\.json$/, '.lock')); } catch (e) { if (e.code === 'ENOENT') locked = false; }
      const i = summary.executionIdentity;
      if (!i || i.provider !== attempt.provider || i.model !== attempt.model || i.attemptId !== attempt.id || i.contextKey !== attempt.contextKey || i.generation !== attempt.taskGeneration || i.kind !== attempt.kind) return unknownExecution('DSH 状态未提供可校验的完整执行身份', 'RECOVERY_IDENTITY');
      return { ...summary, locked };
    } catch { return null; }
  }
  async progress(attempt) {
    const s = await this.readProgress(attempt); if (!s || (s.attemptId && s.attemptId !== attempt.id)) return null;
    // Persist the same JSON shape that is compared on the next scheduler tick;
    // undefined properties would otherwise trigger a self-waking update loop.
    return Object.fromEntries(Object.entries({ threadId: s.threadId, turnId: s.turnId, status: s.status, lastStatus: s.lastStatus, lastSnippet: s.lastSnippet, toolCalls: s.toolCalls, tokenUsage: s.tokenUsage ?? s.turnTokenUsage, updatedAt: s.updatedAt, reason: s.reason, code: s.code, actions: s.actions }).filter(([, value]) => value !== undefined));
  }
  async close() { this.closing = true; for (const d of this.diagnostics.values()) d.controller.abort(new Error('ACMS closing')); await Promise.allSettled([...this.diagnostics.values()].map(d => d.promise)); await Promise.allSettled([...this.activations.values()].map(a => a.dispose())); await this.parent?.dispose(); }
}
function diagnosticMessage(error) {
  const message = String(error.message ?? '');
  if (['PAIRED_RUNNER_ERROR', 'PAIRED_CLEANUP_UNCONFIRMED'].includes(error.code)) return message;
  if (/401|unauth|login|credential/i.test(message)) return '认证失败：请检查该模型的登录状态或 API 密钥（401）';
  if (/403|forbidden|permission/i.test(message)) return '访问被拒绝：当前账号或执行环境没有使用权限（403）';
  if (/404|not.found|does not exist|unsupported.*model|model.*not.*available/i.test(message)) return '模型不存在或当前服务未开放该模型（404）';
  if (/429|quota|rate.limit/i.test(message)) return '额度不足或请求频率受限（429），请稍后重试';
  if (/timeout|timed.out|超时/i.test(message)) return '检测超时：45 秒内未完成请求，请检查网络或稍后重试';
  if (/connect|network|fetch|ENOTFOUND|ECONN/i.test(message)) return '网络连接失败，请检查服务地址和网络连接';
  return ['MODEL_ROUTE_MISMATCH', 'REASONING_UNSUPPORTED', 'MODEL_UNAVAILABLE', 'DIAGNOSTICS_UNAVAILABLE', 'PAIRED_RUN_FAILED', 'PAIRED_PROTOCOL', 'NO_PROVIDER'].includes(error.code) ? error.message : '模型请求失败，请检查 DSH 中的模型配置和执行器状态';
}
