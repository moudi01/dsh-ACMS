import path from 'node:path';
import { readFileSync } from 'node:fs';
import { candidateMergeSelection, approvedDelivery } from '../core/candidate-confirmation.js';
import { GIT_COMPOSITION } from '../core/composite-delivery.js';
import { AcmsError, assert, digest, id, now, OWNER, text } from '../core/util.js';
import { publishGithubTree } from '../runtime/github-delivery.js';
import { githubApi, isNumber, isOid, orderedStatus, pullStatus, repoName, repositoryFacts } from './github-api.js';

const web = (repo, suffix) => 'https://github.com/' + repo + '/' + suffix;
const refPath = name => name.split('/').map(encodeURIComponent).join('/');
const scopeChanged = () => new AcmsError('GITHUB_SCOPE', '项目的 GitHub 授权已变化，请刷新后重试。');
const allowedActions = new Set(['bind', 'unbind', 'list', 'import', 'publish', 'refresh', 'retry-comment']);

function matchesFilter(issue, binding) {
  return !issue.pull_request && ['open','closed'].includes(issue.state) &&
    (binding.state === 'all' || binding.state === issue.state) &&
    (!binding.label || issue.labels?.some(label => label.name?.toLowerCase() === binding.label.toLowerCase()));
}

function panelLink(config, goalId) {
  if (!config.panelUrl) return null;
  let url;
  try { url = new URL(config.panelUrl); } catch { throw new AcmsError('GITHUB_CONFIG', '面板公开地址无效。'); }
  assert(url.protocol === 'https:' && !url.username && !url.password && !url.search,
    'GITHUB_CONFIG', '请配置可对仓库成员公开的 HTTPS ACMS 面板入口，不附加查询字符串或认证信息。');
  url.searchParams.set('acmsGoal', goalId);
  return url.href;
}

function describe(link, config, pull) {
  const marker = '<!-- acms:github:' + link.goalId + ' -->';
  const url = panelLink(config, link.goalId);
  const goal = url ? 'ACMS goal [' + link.goalId + '](<' + url + '>)' :
    'Local ACMS goal `' + link.goalId + '` · Open the ACMS project’s GitHub issues and select this goal.';
  const lines = [marker, goal];
  if (pull?.number) lines.push('PR [#' + pull.number + '](' + web(link.repository, 'pull/' + pull.number) + ')',
    'Accepted version `' + pull.version + '`', 'Accepted Git tree `' + pull.tree + '`');
  if (pull?.status) lines.push('PR ' + pull.status.state + ' · CI ' + pull.status.ci + ' · Review ' + pull.status.review,
    'Checked PR head `' + pull.status.head + '`' + (pull.status.acceptedHead ? '' : ' (differs from the accepted commit)'));
  if (['FAILURE','ERROR'].includes(pull?.status?.ci)) lines.push('[Checks for this commit](' + pull.status.checksUrl + ')');
  return { marker, body: lines.join('\n\n') };
}

export class GithubIntegration {
  constructor(runtime, repositories, transport = fetch) {
    this.runtime = runtime;
    this.store = runtime.company.store;
    this.repositories = repositories;
    this.transport = transport;
    this.pending = new Map();
  }

  config(projectId) {
    if (this.repositories) return this.repositories[projectId];
    try {
      return JSON.parse(readFileSync(path.join(this.runtime.dataDir, 'github-projects.json'), 'utf8'))[projectId];
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new AcmsError('GITHUB_CONFIG', '请核对宿主数据目录中的 github-projects.json。');
    }
  }

  async close() {
    for (const task of this.pending.values()) task.controller.abort();
    await Promise.allSettled([...this.pending.values()].map(task => task.promise));
  }

  async execute(input, signal) {
    assert(allowedActions.has(input.action), 'INVALID_INPUT', '未知的 GitHub 操作。');
    const project = this.store.require('projects', input.projectId);
    assert(project.status !== 'deleted', 'ENTITY_DELETED', '项目已删除。');
    if (input.action === 'unbind') {
      this.runtime.engine.fenced();
      if (project.github?.id !== input.bindingId) throw scopeChanged();
      this.pending.get(project.id)?.controller.abort();
      this.store.transaction(() => {
        this.store.put('projects', { ...project, github: null }, project.revision);
        this.store.event('project.github.revoked', project.id, {}, OWNER);
      });
      return { revoked: true };
    }
    assert(!this.pending.has(project.id), 'GITHUB_BUSY', '项目正在同步，请等待当前操作结束。');
    const controller = new AbortController();
    const task = { controller };
    this.pending.set(project.id, task);
    task.promise = this.sync(project, input, signal ? AbortSignal.any([signal, controller.signal]) : controller.signal);
    try { return await task.promise; } finally { this.pending.delete(project.id); }
  }

  async sync(project, input, signal) {
    const { company, engine, workspaces } = this.runtime;
    const config = this.config(project.id);
    assert(config && repoName.test(config.repository) && path.isAbsolute(config.tokenFile ?? ''),
      'GITHUB_CONFIG', '请先在宿主中为此项目配置 GitHub 仓库与专用凭据文件。');
    panelLink(config, 'check');
    const repository = config.repository.toLowerCase();
    const binding = project.github;
    const allowedRoots = digest(company.policy().allowedProjectRoots);
    let goalScope = input.goalId;
    const check = () => {
      signal.throwIfAborted(); engine.fenced();
      const fresh = this.store.get('projects', project.id);
      const goal = goalScope && this.store.get('goals', goalScope);
      if (!fresh || fresh.status === 'deleted' || fresh.revision !== project.revision ||
        goalScope && (!goal || goal.projectId !== project.id || goal.status === 'deleted') ||
        digest(this.config(project.id) ?? null) !== digest(config) || digest(company.policy().allowedProjectRoots) !== allowedRoots ||
        (input.action !== 'bind' && (!binding || input.bindingId !== binding.id || repository !== binding.repository))) throw scopeChanged();
    };
    check();
    if (['bind','import'].includes(input.action)) await workspaces.validateProject(project);
    const api = await githubApi(config, [this.runtime.dataDir, ...this.store.list('projects').map(row => row.repoRoot).filter(Boolean)], this.transport);
    const remote = (url, options) => api(url, { ...options, signal, check });
    const prefix = '/repos/' + repository;
    const repo = (url, options) => remote(prefix + url, options);
    const facts = await repositoryFacts(remote, repository);
    const account = await remote('/user');
    check();
    assert(isNumber(account.id), 'GITHUB_PERMISSION', '请使用此仓库授权的 GitHub 用户凭据。');
    if (input.action === 'bind') {
      assert(project.revision === input.expectedRevision && project.mode === 'git' && project.checks.length,
        'GITHUB_SCOPE', '请选择配置了验收检查的 Git 项目，并核对项目版本。');
      assert(!this.store.list('projects').some(other => other.id !== project.id && other.github?.repoId === facts.repoId),
        'GITHUB_SCOPE', '此仓库已绑定到其他 ACMS 项目。');
      const template = this.store.require('templates', input.templateId);
      assert(!project.autoMerge || project.deliveryApproval || template.deliveryApproval, 'COMPOSITE_PROJECT', '自动合入项目需要选择启用交付审批的模板或项目设置。');
      assert(input.repository?.toLowerCase() === repository && ['open','closed','all'].includes(input.state), 'GITHUB_SCOPE', '仓库或工单状态与配置不匹配。');
      const next = { id: id('github'), ...facts, repository, actorId: account.id, state: input.state,
        label: input.label ? text(input.label, 'GitHub label', 50) : '', templateId: template.id };
      assert(!next.label.includes(','), 'INVALID_INPUT', '请选择单个工单标签。');
      this.store.transaction(() => {
        this.store.put('projects', { ...project, github: next }, project.revision);
        this.store.event('project.github.bound', project.id, { repository, repoId: facts.repoId }, OWNER);
      });
      return next;
    }
    assert(binding.repoId === facts.repoId && binding.actorId === account.id, 'GITHUB_SCOPE', '远端仓库或连接身份发生变化，请重新核对授权。');
    if (input.action === 'list') {
      const page = input.page ?? 1;
      assert(isNumber(page), 'INVALID_INPUT', '工单页码无效。');
      const query = new URLSearchParams({ state: binding.state, page: String(page), per_page: '50', sort: 'created', direction: 'asc',
        ...(binding.label ? { labels: binding.label } : {}) });
      const issues = await repo('/issues?' + query);
      check();
      return { items: issues.filter(issue => isNumber(issue.id) && isNumber(issue.number) && matchesFilter(issue, binding))
        .map(issue => ({ issueId: issue.id, number: issue.number, title: issue.title, state: issue.state,
          goalId: this.store.get('githubIssues', binding.repoId + ':' + issue.id)?.goalId ?? null })), next: issues.length === 50 ? page + 1 : null };
    }

    let link;
    if (input.action === 'import') {
      assert(isNumber(input.number) && isNumber(input.issueId), 'INVALID_INPUT', '请选择已列出的工单。');
      const issue = await repo('/issues/' + input.number);
      check();
      assert(issue.id === input.issueId && issue.number === input.number && matchesFilter(issue, binding), 'GITHUB_SCOPE', '该工单已移出当前绑定范围，请刷新。');
      const key = binding.repoId + ':' + issue.id;
      link = this.store.transaction(() => {
        const previous = this.store.get('githubIssues', key);
        if (previous) return previous;
        const source = { kind: 'github', repository, repoId: binding.repoId, issueId: issue.id, number: issue.number, url: web(repository, 'issues/' + issue.number) };
        const goal = company.createGoalRecord({ title: issue.title.slice(0, 300), description: (issue.body?.trim() || issue.title).slice(0, 20000),
          acceptance: '完成 GitHub 工单 #' + issue.number + ' 的要求，并通过本项目验收。', projectId: project.id,
          templateId: binding.templateId, deliveryMode: GIT_COMPOSITION }, OWNER, { source });
        return this.store.put('githubIssues', { ...source, id: key, projectId: project.id, goalId: goal.id });
      });
      goalScope = link.goalId;
    } else {
      const goal = this.store.require('goals', input.goalId);
      assert(goal.source?.kind === 'github' && goal.projectId === project.id, 'GITHUB_SCOPE', '目标与绑定项目不匹配。');
      link = this.store.require('githubIssues', binding.repoId + ':' + goal.source.issueId);
      const issue = await repo('/issues/' + link.number);
      assert(issue.id === link.issueId && !issue.pull_request, 'GITHUB_SCOPE', '原始工单的远端身份已变化。');
    }
    check();
    assert(link.projectId === project.id && link.repository === repository && (!input.goalId || link.goalId === input.goalId),
      'GITHUB_SCOPE', '工单已关联到其他项目或目标。');
    let pull = link.pullId && this.store.get('githubPulls', link.pullId);
    if (input.action === 'publish') {
      const source = await workspaces.validateProject(project);
      const policy = company.policy();
      const approved = () => {
        check();
        const goal = this.store.require('goals', link.goalId);
        const selected = candidateMergeSelection(company, goal);
        assert(selected && selected.version === input.version && selected.deliveryHash === input.deliveryHash &&
          goal.compositionBase?.source === source,
        'STALE_COMPOSITION', '完整候选、目标验收或项目目录授权已变化。');
        if (goal.deliveryApproval) {
          const local = goal.candidateMerge;
          assert(local?.status === 'applied' && approvedDelivery(company, goal, local) && digest(local.selection) === digest(selected),
            'DELIVERY_APPROVAL_REQUIRED', '请先完成本版候选的所有者交付审批。');
        }
        return { candidate: goal.composition, selected };
      };
      assert(binding.base === facts.base, 'GITHUB_BASE_CHANGED', '远端默认分支发生变化，请重新绑定。');
      pull = await this.publish({ link, binding, repo: (url, options) => api(prefix + url, { ...options, signal, check: approved }),
        approved, signal, maxBytes: policy.maxArtifactBytes });
      check();
      link = this.store.put('githubIssues', { ...link, pullId: pull.id });
    }
    if (pull?.number) {
      const status = orderedStatus(pull.status, await pullStatus(remote, repository, binding, pull));
      check();
      if (status !== pull.status) {
        pull = this.store.transaction(() => {
          const current = this.store.require('goals', link.goalId);
          const failure = ['FAILURE','ERROR'].includes(status.ci) && status.state === 'OPEN' ? {
            version: pull.version, number: pull.number, url: web(repository, 'pull/' + pull.number), head: status.head,
            acceptedHead: status.acceptedHead, checksUrl: status.checksUrl, failures: status.failures,
          } : null;
          const previous = current.githubFailure;
          const continuing = failure && previous && previous.number === failure.number &&
            previous.head === failure.head && previous.version === failure.version;
          if (failure && !continuing) failure.episode = id('githubFailure');
          else if (failure && previous?.episode) failure.episode = previous.episode;
          if (digest(previous ?? null) !== digest(failure)) {
            this.store.put('goals', { ...current, githubFailure: failure });
            if (previous && !continuing) this.store.event('goal.github.check_cleared', current.id, {
              number: previous.number, head: previous.head, version: previous.version, episode: previous.episode ?? null,
            }, OWNER);
            if (failure && !continuing) this.store.event('goal.github.check_failed', current.id, {
              number: failure.number, head: failure.head, version: failure.version, episode: failure.episode,
            }, OWNER);
          }
          return this.store.put('githubPulls', { ...pull, status, checkedAt: now() });
        });
      }
    }
    await this.comment({ link, pull, config, binding, repo, check, retry: input.action === 'retry-comment' && input.commentAttempt });
    check();
    return this.view(project.id, link.goalId);
  }

  view(projectId, goalId) {
    const project = this.store.require('projects', projectId);
    const config = this.config(projectId);
    if (!goalId) return { repository: config?.repository ?? null, binding: project.github ?? null,
      links: this.store.list('githubIssues').filter(row => row.projectId === projectId).map(row => ({
        number: row.number, url: row.url, goalId: row.goalId,
      })) };
    const goal = this.store.require('goals', goalId);
    assert(goal.projectId === projectId && goal.source?.kind === 'github', 'GITHUB_SCOPE', '没有此目标的 GitHub 工单关联。');
    const link = this.store.require('githubIssues', goal.source.repoId + ':' + goal.source.issueId);
    const pull = link.pullId ? this.store.get('githubPulls', link.pullId) : null;
    return { goalId, source: goal.source, binding: project.github?.repoId === link.repoId ? project.github : null,
      pull: pull && { number: pull.number, version: pull.version, url: web(link.repository, 'pull/' + pull.number),
        status: pull.status, head: pull.head, checkedAt: pull.checkedAt }, commentAttempt: link.commentAttempt ?? null };
  }

  async publish({ link, binding, repo, approved, signal, maxBytes }) {
    const { candidate, selected } = approved();
    const key = digest([link.id, selected.version, selected.deliveryHash, binding.base]);
    let pull = this.store.get('githubPulls', key);
    if (!pull) pull = this.store.put('githubPulls', { id: key, goalId: link.goalId, version: selected.version,
      deliveryHash: selected.deliveryHash, tree: selected.tree, base: binding.base, baseOid: selected.baseCommit,
      branch: 'acms/delivery-' + key, date: now() });
    assert(pull.base !== pull.branch, 'GITHUB_SCOPE', '默认分支与交付主题分支重名，请核对项目绑定。');
    const marker = '<!-- acms:delivery:' + key + ' -->';
    const summary = [marker, 'Refs #' + link.number + ' · ' + web(link.repository, 'issues/' + link.number),
      'Accepted version `' + pull.version + '`', 'Git tree `' + pull.tree + '`',
      'Passed project checks: ' + candidate.checks.length + (selected.reviewId ? '. Final review passed.' : '.'),
      '<!-- /acms:delivery -->'].join('\n\n');
    const title = 'ACMS delivery for #' + link.number;
    const [owner] = link.repository.split('/');
    const query = new URLSearchParams({ head: owner + ':' + pull.branch, base: pull.base, state: 'all', per_page: '100' });
    const results = await repo('/pulls?' + query);
    const matches = results.filter(pr => pr.head?.repo?.id === binding.repoId && pr.head.ref === pull.branch &&
      pr.base?.repo?.id === binding.repoId && pr.base.ref === pull.base);
    assert(matches.length <= 1, 'GITHUB_PR_CHANGED', '该交付分支有多个历史 PR，请核对关联。');
    let pr = matches[0];
    if (pr) {
      assert(pull.head && pr.head.sha === pull.head && (!pull.number || pull.number === pr.number) &&
        pr.user?.id === binding.actorId && pr.body?.includes(marker), 'GITHUB_PR_CHANGED', '原 PR 的身份或提交发生变化，请到 GitHub 核对。');
      const start = pr.body.indexOf(marker), end = pr.body.indexOf('<!-- /acms:delivery -->', start);
      if (pr.state === 'open' && end !== -1) {
        const body = pr.body.slice(0, start) + summary + pr.body.slice(end + '<!-- /acms:delivery -->'.length);
        if (body !== pr.body) await repo('/pulls/' + pr.number, { method: 'PATCH', body: { body } });
      }
    } else {
      assert(!pull.number, 'GITHUB_PR_CHANGED', '之前关联的 PR 未返回，请核对后重新同步。');
      const basePath = '/git/ref/heads/' + refPath(pull.base);
      const baseCurrent = async () => {
        const ref = await repo(basePath);
        assert(ref.ref === 'refs/heads/' + pull.base && ref.object?.sha === pull.baseOid && isOid(pull.baseOid),
          'GITHUB_BASE_CHANGED', '远端基线已变化。请在当前基线上生成并验收新候选。');
      };
      await baseCurrent();
      if (!pull.head) {
        await publishGithubTree({ candidate, dataDir: this.runtime.dataDir, api: repo, base: pull.baseOid, maxBytes, signal });
        const author = { name: 'ACMS', email: 'acms@users.noreply.github.com', date: pull.date };
        const commit = await repo('/git/commits', { method: 'POST', body: {
          message: title + '\n\nACMS delivery ' + key, tree: pull.tree, parents: [pull.baseOid], author, committer: author } });
        assert(isOid(commit.sha), 'GITHUB_TREE', 'GitHub 没有返回可核对的提交编号。');
        approved();
        pull = this.store.put('githubPulls', { ...pull, head: commit.sha });
      }
      const verified = await repo('/git/commits/' + pull.head);
      assert(verified.sha === pull.head && verified.tree?.sha === pull.tree && verified.parents?.length === 1 &&
        verified.parents[0].sha === pull.baseOid, 'GITHUB_TREE', 'PR 提交的基线或目录树与候选不一致。');
      const branchPath = '/git/ref/heads/' + refPath(pull.branch);
      const existing = await repo(branchPath, { optional: true });
      if (!existing) await repo('/git/refs', { method: 'POST', body: { ref: 'refs/heads/' + pull.branch, sha: pull.head } });
      const ref = await repo(branchPath);
      assert(ref.ref === 'refs/heads/' + pull.branch && ref.object?.sha === pull.head, 'GITHUB_PR_CHANGED',
        '同名主题分支指向其他提交，已保留原分支。');
      await baseCurrent();
      pr = await repo('/pulls', { method: 'POST', body: { title, body: summary, head: pull.branch, base: pull.base, draft: true } });
    }
    assert(isNumber(pr.number) && pr.head?.sha === pull.head && pr.head?.repo?.id === binding.repoId &&
      pr.head.ref === pull.branch && pr.base?.repo?.id === binding.repoId && pr.base.ref === pull.base,
    'GITHUB_PR_CHANGED', 'GitHub PR 未指向提交的版本和仓库。');
    approved();
    return this.store.put('githubPulls', { ...pull, number: pr.number });
  }

  async comment({ link, pull, config, binding, repo, check, retry }) {
    const { body, marker } = describe(link, config, pull);
    const listPath = '/issues/' + link.number + '/comments';
    const ours = value => isNumber(value?.id) && value.user?.id === binding.actorId &&
      value.issue_url?.toLowerCase() === 'https://api.github.com/repos/' + link.repository + '/issues/' + link.number;
    let comment = link.commentId && await repo('/issues/comments/' + link.commentId);
    if (!comment) {
      // After a lost POST response, recover the original author's marker before
      // considering another create. A read-only retry cannot duplicate it.
      if (link.commentAttempt) {
        for (let page = 1; ; page++) {
          const rows = await repo(listPath + '?per_page=100&page=' + page);
          comment = rows.find(row => ours(row) && row.body?.startsWith(marker));
          if (comment || rows.length < 100) break;
        }
        assert(comment || retry === link.commentAttempt, 'GITHUB_COMMENT_UNCERTAIN', '上次评论是否写入仍待核对。请在工单查看后确认重试。');
      }
      if (!comment) {
        check();
        link = this.store.put('githubIssues', { ...link, commentAttempt: id('comment') });
        try { comment = await repo(listPath, { method: 'POST', body: { body } }); }
        catch (error) {
          if ([400,401,403,404,422,429].includes(error.details?.status)) {
            check(); this.store.put('githubIssues', { ...link, commentAttempt: null });
          }
          throw error;
        }
      }
    }
    assert(ours(comment) && comment.body?.startsWith(marker), 'GITHUB_SCOPE', '原评论的工单、作者或关联标记已变化。');
    if (comment.body !== body) await repo('/issues/comments/' + comment.id, { method: 'PATCH', body: { body } });
    check();
    this.store.transaction(() => {
      this.store.put('githubIssues', { ...link, commentId: comment.id, commentAttempt: null });
      this.store.event('goal.github.synced', link.goalId, { issue: link.number, pull: pull?.number ?? null }, OWNER, { goalId: link.goalId });
    });
  }
}
