import { attachmentLimits } from '../core/owner-attachment-limits.js';
import { bridgeState } from '../core/event-bridge.js';
import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import { assert, digest, OWNER } from '../core/util.js';
import { ACTIVITY_MAX_LIMIT } from '../core/activity.js';
import { executionCapacity } from '../core/execution-capacity.js';
import { browseDirectories } from './directories.js';
import { prepareCandidateArchive, readCandidateArchive } from '../runtime/candidate-archive.js';
import { checkCandidateMergeConfirmation, previewCandidateMerge } from '../runtime/candidate-merge.js';
import { inspectBareDeliveryTarget } from '../runtime/bare-delivery-target.js';
import { inside } from '../runtime/workspaces.js';
import { hasRecordedDeliveryApproval } from '../core/candidate-confirmation.js';
import { attemptUsageSummary, attemptUsageView } from '../core/usage-view.js';
import { goalCostForecast } from '../core/goal-cost-forecast.js';
import { taskAttemptHistory } from '../core/panel-attempts.js';
import { panelEvidence, panelArtifactCounts, panelArtifactLinks } from '../core/panel-evidence.js';
import { dashboardPage, dashboardSnapshot, workbenchPage } from '../core/panel-dashboard.js';
import { exceptionReport, exceptionSource, setExceptionThreshold } from '../core/exception-report.js';

const DOWNLOAD_MIME = {
  '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.pdf': 'application/pdf', '.zip': 'application/zip',
};
function downloadName(value) {
  const base = String(value ?? '').split(/[\\/]/).pop() || 'artifact';
  return base.replace(/[\u0000-\u001f\u007f"]/g, '_');
}
function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'artifact';
  const encoded = encodeURIComponent(name).replace(/['()*]/g, character => '%' + character.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
function downloadMime(value) {
  const extension = String(value ?? '').toLowerCase().match(/\.[a-z0-9]+$/)?.[0];
  return DOWNLOAD_MIME[extension] ?? 'application/octet-stream';
}

export function json(value, status = 200) { return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } }); }
async function body(request, ownerCommand = false) {
  assert(request.headers.get('content-type')?.split(';')[0] === 'application/json', 'CONTENT_TYPE', 'JSON content type is required');
  const text = await request.text();
  if (text.length <= 262144) return JSON.parse(text);
  const uploadLimit = Math.ceil(attachmentLimits.totalBytes / 3) * 4 + 4 * attachmentLimits.count;
  assert(ownerCommand && text.length <= 262144 + uploadLimit, 'BODY_LIMIT', '请求超过允许大小。');
  const input = JSON.parse(text);
  const args = input.name === 'goal.createWithProject' ? input.args?.goal : input.args;
  assert(['goal.create', 'goal.createWithProject', 'interaction.answer'].includes(input.name) &&
    Array.isArray(args?.attachments) && args.attachments.length <= attachmentLimits.count, 'BODY_LIMIT', '普通命令最大 256 KiB。');
  const encoded = args.attachments.reduce((n, file) => n + (typeof file?.base64 === 'string' ? file.base64.length : 0), 0);
  assert(text.length - encoded <= 262144, 'BODY_LIMIT', '附件之外的命令内容最大 256 KiB。');
  return input;
}
async function waitForEventChange(store, changed, signal, timeout) {
  if (changed() || signal?.aborted) return;
  await new Promise(resolve => {
    let timer;
    const done = () => { clearTimeout(timer); store.events.off('event', done); signal?.removeEventListener('abort', done); resolve(); };
    store.events.on('event', done); signal?.addEventListener('abort', done, { once: true }); timer = setTimeout(done, timeout);
    if (changed() || signal?.aborted) done();
  });
}

export async function waitForEvents(store, after, signal, timeout = 20000) {
  await waitForEventChange(store, () => store.cursor() > after, signal, timeout);
  return store.page(after);
}

export async function waitForPanelWatermark(store, after, signal, timeout = 20000) {
  if (timeout > 0) await waitForEventChange(store, () => store.cursor() !== after, signal, timeout);
  return { latestCursor: store.cursor() };
}
export function createRoutes(runtime) {
  const { company, engine, adapter, workspaces } = runtime;
  const panelRuntime = async ({ capacity, ...state }) => ({ ...state, runtime: {
    version: '0.1.0', supportsGracefulPause: true, running: !engine.closing,
    lastError: engine.lastError, activeProbes: adapter.activeProbes ?? 0, capacity,
    providers: adapter.providers?.() ?? [], modelCatalog: await adapter.modelCatalog?.() ?? { models: [], defaultSelection: null, warnings: [] },
    dataDir: runtime.dataDir,
  } });
  const handlers = {
    '/api/acms/exceptions': async request => {
      const params = new URL(request.url).searchParams;
      if (request.method === 'POST') {
        const input = await body(request);
        return json(setExceptionThreshold(company.store, input.blockedMinutes, input.revision));
      }
      if (params.has('source')) return json(exceptionSource(company.store, params));
      const result = json(exceptionReport(company.store, params));
      if (params.get('export') === '1') result.headers.set('content-disposition',contentDisposition('acms-exceptions.json'));
      return result;
    },
    '/api/acms/owner-reminders': async request => {
      const reminders = runtime.reminders;
      assert(reminders, 'NOT_FOUND', '当前宿主未启用本机提醒服务。');
      if (request.method === 'GET') {
        const query = new URL(request.url).searchParams;
        if (query.has('open')) return json({ notice: reminders.target(query.get('open')) });
        if (query.has('watch')) return json({ id: await reminders.watch(request.signal) });
        if (query.has('landing')) return json({ id: reminders.pending(false) });
        return json(reminders.view());
      }
      const input = await body(request);
      if (input.action === 'configure') return json(reminders.configure(input));
      assert(input.action === 'opened' && typeof input.id === 'string', 'INVALID_INPUT', '未知本机提醒操作。');
      reminders.acknowledge(input.id);
      return json({ ok: true });
    },
    '/api/acms/github': async request => {
      assert(runtime.github, 'GITHUB_CONFIG', '宿主未启用 GitHub 联动。');
      if (request.method === 'GET') {
        const query = new URL(request.url).searchParams;
        return json(runtime.github.view(query.get('projectId'), query.get('goalId')));
      }
      return json(await runtime.github.execute(await body(request), request.signal));
    },
    '/api/acms/conversation': async request => {
      assert(runtime.conversations, 'CHAT_UNAVAILABLE', '会话服务未加载，请等待插件更新');
      if (request.method === 'GET') { const query = new URL(request.url).searchParams; return json(await runtime.conversations.view(query.get('id'), query.get('before'))); }
      const input = await body(request);
      if (input.action === 'open') return json(runtime.conversations.open(input));
      if (input.action === 'send') return json(runtime.conversations.send(input));
      if (input.action === 'stop') return json(runtime.conversations.stop(input.conversationId));
      assert(false, 'CHAT_ACTION', '未知会话操作');
    },
    '/api/acms/state': async request => {
      const view = new URL(request.url).searchParams.get('view');
      return json(await panelRuntime(view === 'dashboard' ? dashboardSnapshot(company, adapter, engine.live) :
        company.snapshot({ panel: view === 'panel', capacity: { adapter, live: engine.live } })));
    },
    '/api/acms/panel-context': async request => {
      const query = new URL(request.url).searchParams;
      const taskId = query.get('taskId'), goalId = query.get('goalId');
      assert(!(taskId !== null && goalId !== null) &&
        [taskId, goalId].every(id => id === null || id.length > 0 && id.length <= 200), 'INVALID_INPUT', '无效的详情范围。');
      const snapshot = company.panelContext({ taskId, goalId, capacity: { adapter, live: engine.live } });
      return json(await panelRuntime(snapshot));
    },
    '/api/acms/dashboard': async request => json(dashboardPage(company, new URL(request.url).searchParams)),
    '/api/acms/workbench': async request => json(workbenchPage(company, new URL(request.url).searchParams)),
    '/api/acms/task-attempts': async request => json(taskAttemptHistory(company.store, new URL(request.url).searchParams)),
    '/api/acms/evidence': async request => json(panelEvidence(company.store, new URL(request.url).searchParams)),
    '/api/acms/artifact-counts': async request => json(panelArtifactCounts(company.store, new URL(request.url).searchParams)),
    '/api/acms/event-bridge': async () => json(bridgeState(company.store)),
    '/api/acms/artifact-links': async request => json(panelArtifactLinks(company.store, await body(request))),
    '/api/acms/usage': async request => json(attemptUsageView(company.store, new URL(request.url).searchParams)),
    '/api/acms/usage/summary': async request => json(attemptUsageSummary(company.store, new URL(request.url).searchParams)),
    '/api/acms/cost/forecast': async request => json(goalCostForecast(company,
      new URL(request.url).searchParams.get('goalId'), engine.adapter?.taskCost)),
    '/api/acms/directories': async request => json(await browseDirectories(new URL(request.url).searchParams.get('path') ?? '', company.policy())),
    '/api/acms/environment': async request => {
      const task = company.store.require('tasks', new URL(request.url).searchParams.get('id'));
      const block = task.environmentBlock;
      const attempt = company.store.list('attempts').findLast(a => a.taskId === task.id);
      return json({ taskStatus: task.status,
        execution: attempt ? { status: attempt.status, preflightOnly: attempt.preflightOnly === true, cleanupPending: attempt.cleanupPending === true } : null,
        environment: block?.report ?? attempt?.environment ?? null, failures: block?.failures ?? [] });
    },
    '/api/acms/model-details': async request => { assert(adapter.modelDetails, 'DIAGNOSTICS_UNAVAILABLE', '此执行环境未提供模型信息接口'); return json(await adapter.modelDetails(await body(request), request.signal)); },
    '/api/acms/model-check': async request => { assert(adapter.probeModel, 'DIAGNOSTICS_UNAVAILABLE', '此执行环境未提供模型检测接口'); return json(await adapter.probeModel(await body(request), request.signal)); },
    '/api/acms/pairing': async request => {
      assert(adapter.paired, 'PAIRING_UNAVAILABLE', '当前执行环境不支持外部配对');
      const input = await body(request);
      if (input.action === 'invite') return json(await adapter.paired.invite());
      if (input.action === 'pending') return json(await adapter.paired.pending());
      if (input.action === 'inspect') return json(await adapter.paired.inspect(input.id));
      if (input.action === 'accept') return json(await adapter.paired.accept(input.id, input.fingerprint));
      if (input.action === 'forget') return json(adapter.paired.forget(input.id));
      assert(false, 'PAIRING_ACTION', '未知配对操作');
    },
    '/api/acms/command': async request => {
      assert(request.method === 'POST', 'METHOD', 'POST required'); const input = await body(request, true);
      let args = input.args ?? {};
      // An already recorded approval can only replay its result in Company.
      // A newer preview must not intercept that request before idempotency checks.
      if (input.name === 'goal.candidate_merge.confirm' ||
          (input.name === 'goal.candidate_merge.approve' && !hasRecordedDeliveryApproval(company, args))) {
        await checkCandidateMergeConfirmation(company, workspaces, args, request.signal);
      }
      if (input.name === 'project.save') {
        const previous = args.id ? company.store.get('projects', args.id) : {};
        const mode = args.mode ?? previous?.mode ?? 'git';
        const source = await workspaces.validateProject({ ...previous, ...args, mode });
        assert(!Object.hasOwn(args, 'deliveryRepository'), 'INVALID_INPUT', '请通过裸交付仓库路径完成主机核对。');
        if (Object.hasOwn(args, 'deliveryRepoRoot')) {
          const { deliveryRepoRoot, ...rest } = args;
          const deliveryRepository = deliveryRepoRoot === null ? null : await inspectBareDeliveryTarget(workspaces, deliveryRepoRoot);
          assert(!deliveryRepository || (mode === 'git' && !inside(source, deliveryRepository.targetRoot) && !inside(deliveryRepository.targetRoot, source)),
            'BARE_TARGET_REQUIRED', '裸交付仓库和源 Git 工作目录必须位于独立路径。');
          args = { ...rest, deliveryRepository };
        }
      }
      if (input.name === 'goal.createWithProject') {
        assert(!Object.hasOwn(args.project ?? {}, 'deliveryRepository'), 'INVALID_INPUT', '请在项目设置中授权裸交付仓库。');
        await workspaces.validateProject({ ...args.project, mode: args.project?.mode ?? 'copy' });
      }
      const options = ['plan.approval.decide', 'goal.cost_budget.defer_optional'].includes(input.name) ? { planCostSource: engine.adapter?.taskCost } : {};
      if (input.name === 'goal.cost_budget.defer_optional' && company.store.get('tasks', args.taskId)?.costBudgetHold?.bound?.kind === 'owner-estimate')
        options.dispatchCostSource = engine.adapter?.bestEffortCost;
      let result = company.command(OWNER, input.requestId, input.name, args, options);
      const projectId = input.name === 'project.save' ? result.id : result?.projectId ?? (result?.goalId ? company.store.get('goals', result.goalId)?.projectId : null);
      if (projectId && company.store.get('projects', projectId)?.status !== 'deleted' && workspaces.publishProject) {
        try { await workspaces.publishProject(company.store.require('projects', projectId)); }
        catch (e) { result = { ...result, collaborationWarning: `记录已保存，但 .acms 协作文档更新失败：${e.message}` }; }
      }
      engine.kick(); return json({ ok: true, value: result });
    },
    '/api/acms/events': async request => {
      const url = new URL(request.url); const after = Number(url.searchParams.get('after') ?? 0);
      assert(Number.isSafeInteger(after) && after >= 0, 'CURSOR', 'Invalid event cursor');
      if (url.searchParams.get('view') === 'panel') {
        const timeout = url.searchParams.get('wait') === '0' ? 0 : undefined;
        return json(await waitForPanelWatermark(company.store, after, request.signal, timeout));
      }
      return json(await waitForEvents(company.store, after, request.signal));
    },
    '/api/acms/activity': async request => {
      const url = new URL(request.url);
      const cursor = name => {
        const raw = url.searchParams.get(name);
        if (raw === null || raw === '') return null;
        const value = Number(raw);
        assert(Number.isSafeInteger(value) && value >= 0, 'CURSOR', `Invalid ${name} cursor`);
        return value;
      };
      const before = cursor('before'); const after = cursor('after');
      assert(!(before !== null && after !== null), 'INVALID_INPUT', 'before and after cannot be combined');
      const rawLimit = url.searchParams.get('limit');
      let limit = undefined;
      if (rawLimit !== null && rawLimit !== '') {
        limit = Number(rawLimit);
        assert(Number.isSafeInteger(limit) && limit >= 1 && limit <= ACTIVITY_MAX_LIMIT, 'INVALID_INPUT', `limit must be between 1 and ${ACTIVITY_MAX_LIMIT}`);
      }
      const scope = name => {
        const raw = url.searchParams.get(name);
        assert(raw === null || (raw.length > 0 && raw.length <= 200), 'INVALID_INPUT', `Invalid ${name}`);
        return raw ?? null;
      };
      return json(company.store.activityPage({ before, after, limit, projectId: scope('projectId'), goalId: scope('goalId'), taskId: scope('taskId') }));
    },
    // DSH owner routes, like command and artifact access. The token-scoped
    // external agent API does not register these handlers.
    '/api/acms/composition/archive': async request => {
      const selection = await body(request);
      return json(await prepareCandidateArchive(company, workspaces.dataDir, selection, request.signal));
    },
    '/api/acms/composition/merge-preview': async request => json(await previewCandidateMerge(company, workspaces, await body(request), request.signal)),
    '/api/acms/composition/download': async request => {
      const query = new URL(request.url).searchParams;
      const selection = Object.fromEntries(['goalId', 'version', 'deliveryHash', 'archiveSha256'].map(name => [name, query.get(name)]));
      const { record, bytes } = await readCandidateArchive(company, workspaces.dataDir, selection, request.signal);
      return new Response(bytes, { status: 200, headers: {
        'content-type': 'application/zip', 'content-length': String(bytes.length),
        'content-disposition': contentDisposition(record.filename), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        'x-acms-candidate-version': record.version, 'x-acms-archive-sha256': record.archiveSha256,
        'x-acms-manifest-sha256': record.manifestSha256,
      } });
    },
    '/api/acms/artifact': async request => {
      const artifactId = new URL(request.url).searchParams.get('id'); const artifact = company.store.require('artifacts', artifactId);
      const bytes = await fs.readFile(artifact.blob);
      return json({ ...artifact, content: bytes.subarray(0, 262144).toString('utf8'), truncated: bytes.length > 262144 });
    },
    '/api/acms/artifact/download': async request => {
      const artifactId = new URL(request.url).searchParams.get('id');
      assert(artifactId, 'INVALID_INPUT', 'Artifact id is required');
      const artifact = company.store.get('artifacts', artifactId);
      assert(artifact, 'NOT_FOUND', 'Artifact not found');
      const limit = company.policy().maxArtifactBytes;
      assert(Number.isSafeInteger(artifact.bytes) && artifact.bytes >= 0, 'ARTIFACT_CORRUPT', 'Artifact record has an invalid byte count');
      assert(artifact.bytes <= limit, 'ARTIFACT_TOO_LARGE', 'Artifact exceeds the company size limit');
      let stat;
      try { stat = await fs.stat(artifact.blob); }
      catch { assert(false, 'ARTIFACT_MISSING', 'Artifact blob is missing'); }
      assert(stat.isFile() && stat.size === artifact.bytes, 'ARTIFACT_CORRUPT', 'Artifact byte count does not match its record');
      let bytes;
      try { bytes = await fs.readFile(artifact.blob); }
      catch { assert(false, 'ARTIFACT_MISSING', 'Artifact blob is missing'); }
      assert(bytes.length === artifact.bytes, 'ARTIFACT_CORRUPT', `Artifact byte count mismatch: expected ${artifact.bytes}, found ${bytes.length}`);
      assert(bytes.length <= limit, 'ARTIFACT_TOO_LARGE', 'Artifact exceeds the company size limit');
      if (artifact.hash) assert(digest(bytes.toString('base64')) === artifact.hash, 'ARTIFACT_CORRUPT', 'Artifact content does not match its recorded digest');
      const filename = downloadName(artifact.path);
      return new Response(bytes, { status: 200, headers: {
        'content-type': downloadMime(artifact.path), 'content-length': String(bytes.length),
        'content-disposition': contentDisposition(filename), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        'x-acms-artifact-id': artifact.id, 'x-acms-artifact-hash': String(artifact.hash ?? ''),
        'x-acms-artifact-sha256': createHash('sha256').update(bytes).digest('hex'), 'x-acms-artifact-bytes': String(bytes.length),
      } });
    },
  };
  return Object.entries(handlers).map(([path, handler]) => ({ path, methods: ['/api/acms/conversation','/api/acms/github','/api/acms/owner-reminders','/api/acms/exceptions'].includes(path) ? ['GET', 'POST'] : ['/api/acms/command', '/api/acms/model-details', '/api/acms/model-check', '/api/acms/pairing', '/api/acms/composition/archive', '/api/acms/composition/merge-preview', '/api/acms/artifact-links'].includes(path) ? ['POST'] : ['GET'], requestBody: 'buffered', fetch: async request => {
    try { return await handler(request); } catch (e) {
      const status = e.code === 'GITHUB_HTTP' ? e.details.status : e.code === 'GITHUB_UNAVAILABLE' ? 503 :
        e.code === 'ARTIFACT_TOO_LARGE' ? 413 : e.code === 'ARTIFACT_MISSING' ? 410 : ['NOT_FOUND'].includes(e.code) ? 404
        : ['ARTIFACT_CORRUPT', 'CONFLICT', 'IDEMPOTENCY_CONFLICT', 'ACTIVE_LIMIT', 'REVIEW_CLEANUP_PENDING', 'STALE_COMPOSITION', 'COMPOSITE_NOT_VERIFIED',
          'CANDIDATE_NOT_READY', 'STALE_CANDIDATE_CONFIRMATION', 'TARGET_CHANGED', 'TARGET_BASE_CHANGED',
          'PLAN_APPROVAL_REQUIRED', 'STALE_PLAN_APPROVAL', 'PLAN_CLEANUP_PENDING', 'PLAN_CONFLICT',
          'DELIVERY_APPROVAL_REQUIRED', 'DELIVERY_REVISION_REQUIRED', 'DELIVERY_APPROVAL_PROJECT',
          'COST_BUDGET_DISABLED', 'COST_CONTRACT_BREACH', 'COST_PLAN_ESTIMATE_REQUIRED', 'COST_PLAN_ESTIMATE_STALE', 'COST_CLEANUP_PENDING', 'COST_AUTHORIZATION_STALE',
          'COST_PLAN_LIMIT', 'COST_PLAN_UNSCOPED_WORK', 'COST_OPTIONAL_STALE', 'COST_OPTIONAL_PENDING', 'COST_OPTIONAL_SCOPE',
          'TARGET_BRANCH_EXISTS', 'TARGET_REF_UNSUPPORTED', 'BARE_TARGET_BUSY', 'BARE_TARGET_CHANGED',
          'GITHUB_BUSY','GITHUB_PR_CHANGED','GITHUB_BASE_CHANGED','GITHUB_COMMENT_UNCERTAIN'].includes(e.code) ? 409
          : ['FORBIDDEN', 'OWNER_REQUIRED', 'SCOPE_DENIED', 'PROJECT_PATH_DENIED','GITHUB_PERMISSION','GITHUB_SCOPE'].includes(e.code) ? 403 : 400;
      return json({ ok: false, error: { code: e.code ?? 'INVALID_REQUEST', message: e.message, details: e.details ?? {} } }, status);
    }
  } }));
}
