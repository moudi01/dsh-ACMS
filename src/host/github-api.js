import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { AcmsError, assert } from '../core/util.js';
import { inside } from '../runtime/workspaces.js';

export const repoName = /^[a-z\d][a-z\d-]*\/(?!\.{1,2}$)[a-z\d_.-]+$/i;
export const isOid = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
export const isNumber = value => Number.isSafeInteger(value) && value > 0;
const GitHub = 'https://api.github.com';

export async function githubApi(config, protectedRoots, transport = fetch) {
  let token;
  try {
    const file = await realpath(config.tokenFile);
    for (const root of protectedRoots) {
      const actual = await realpath(root).catch(() => path.resolve(root));
      if (inside(actual, file)) throw new Error();
    }
    const info = await stat(file);
    if (!info.isFile() || info.size > 4096) throw new Error();
    token = (await readFile(file, 'utf8')).trim();
  } catch { /* Never expose credential paths or file contents. */ }
  assert(token && !/\s/.test(token), 'GITHUB_CREDENTIAL', '请将专用凭据保存在宿主可读、项目与 ACMS 数据目录以外的文件中。');
  return async (endpoint, { method = 'GET', body, signal, check, optional = false } = {}) => {
    assert(endpoint.startsWith('/') && !endpoint.startsWith('//'), 'GITHUB_CONFIG', '请核对 GitHub 连接配置。');
    check?.();
    const stop = AbortSignal.timeout(30000);
    let response;
    try {
      response = await transport(GitHub + endpoint, { method, redirect: 'error',
        signal: signal ? AbortSignal.any([signal, stop]) : stop,
        headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token,
          'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json', 'User-Agent': 'ACMS-GitHub' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch { throw new AcmsError('GITHUB_UNAVAILABLE', '无法确认 GitHub 请求结果。请恢复连接后重新同步。'); }
    if (optional && response.status === 404) return null;
    if (!response.ok) throw new AcmsError('GITHUB_HTTP', 'GitHub 拒绝或未完成请求（HTTP ' + response.status + '）。请核对仓库授权、分支规则和请求限额。', { status: response.status });
    return response.json();
  };
}

export async function repositoryFacts(api, repository) {
  const repo = await api('/repos/' + repository);
  assert(isNumber(repo.id) && repo.full_name?.toLowerCase() === repository.toLowerCase() &&
    repo.permissions?.push === true && !repo.archived && typeof repo.default_branch === 'string',
  'GITHUB_PERMISSION', '请核对仓库身份、归档状态和专用凭据的写入权限。');
  return { repoId: repo.id, base: repo.default_branch };
}

async function statusPage(api, repository, binding, pull, cursor) {
  const [owner, name] = repository.split('/');
  const result = await api('/graphql', { method: 'POST', body: {
    query: `query($owner:String!,$name:String!,$number:Int!,$cursor:String) {
      repository(owner:$owner,name:$name) { databaseId pullRequest(number:$number) {
        number state updatedAt baseRefName headRefName headRefOid headRepository { databaseId } reviewDecision
        commits(last:1) { nodes { commit { oid statusCheckRollup { state contexts(first:100,after:$cursor) { pageInfo { endCursor hasNextPage } nodes {
          ... on CheckRun { id name status conclusion startedAt completedAt checkSuite { createdAt app { id } } }
          ... on StatusContext { id context state createdAt updatedAt }
        } } } } } }
      } }
    }`,
    variables: { owner, name, number: pull.number, cursor },
  } });
  const repo = result.data?.repository, pr = repo?.pullRequest;
  assert(!result.errors?.length && repo?.databaseId === binding.repoId && pr?.number === pull.number &&
    pr.headRepository?.databaseId === binding.repoId && pr.baseRefName === pull.base && pr.headRefName === pull.branch &&
    ['OPEN', 'CLOSED', 'MERGED'].includes(pr.state), 'GITHUB_PR_CHANGED', '无法核实原 PR、仓库、主题分支和目标分支。');
  const commit = pr.commits?.nodes?.[0]?.commit;
  assert(isOid(pr.headRefOid) && commit?.oid === pr.headRefOid, 'GITHUB_PR_CHANGED', 'PR 提交与检查范围已变化，请重新同步。');
  assert(Number.isFinite(Date.parse(pr.updatedAt)), 'GITHUB_PR_CHANGED', '无法核对 PR 状态的更新时间。');
  const rollup = commit.statusCheckRollup;
  return { state: pr.state, head: pr.headRefOid, acceptedHead: pr.headRefOid === pull.head, updatedAt: pr.updatedAt,
    ci: ['SUCCESS','FAILURE','ERROR','PENDING','EXPECTED'].includes(rollup?.state) ? rollup.state : 'UNKNOWN',
    review: pr.reviewDecision ?? 'UNKNOWN', contexts: rollup?.contexts, checksUrl: 'https://github.com/' + repository + '/pull/' + pull.number + '/checks?sha=' + pr.headRefOid };
}

export async function pullStatus(api, repository, binding, pull) {
  let cursor = null, status;
  const cursors = new Set(), checks = [];
  do {
    const { contexts, ...page } = await statusPage(api, repository, binding, pull, cursor);
    assert(!status || JSON.stringify(status) === JSON.stringify(page), 'GITHUB_PR_CHANGED', '检查分页期间 PR 已变化，请重新同步。');
    status = page;
    for (const row of contexts?.nodes ?? []) {
      assert(row?.id, 'GITHUB_PR_CHANGED', '无法核对检查身份。');
      const name = String(row.name ?? row.context);
      checks.push({ id: row.id, key: JSON.stringify([row.name ? 'check' : 'status', row.checkSuite?.app?.id, name]), name: name.slice(0, 120),
        time: Date.parse(row.completedAt ?? row.updatedAt ?? row.startedAt ?? row.checkSuite?.createdAt ?? row.createdAt) || 0,
        done: row.name ? row.status === 'COMPLETED' : !['PENDING','EXPECTED'].includes(row.state),
        result: row.conclusion ?? row.state ?? row.status });
    }
    cursor = contexts?.pageInfo?.hasNextPage ? contexts.pageInfo.endCursor : null;
    assert(!cursor || !cursors.has(cursor), 'GITHUB_PR_CHANGED', '检查分页未前进，请重新同步。');
    cursors.add(cursor);
  } while (cursor);
  const failures = checks.filter(row => ['FAILURE','ERROR','CANCELLED','TIMED_OUT','ACTION_REQUIRED','STARTUP_FAILURE','STALE'].includes(row.result))
    .map(row => row.name);
  return { ...status, checks, failures };
}

// A PR's updatedAt does not advance on every CI update. Remember replaced run
// IDs and the terminal state of each live run separately from the PR timestamp.
export function orderedStatus(previous, next) {
  if (!previous) return next;
  if (Date.parse(next.updatedAt) < Date.parse(previous.updatedAt) || previous.state === 'MERGED' && next.state !== 'MERGED') return previous;
  if (previous.head !== next.head) return next;
  const retired = new Set(previous.retiredChecks ?? []);
  const byId = new Map(next.checks.map(check => [check.id, check]));
  let stale = next.checks.some(check => retired.has(check.id));
  for (const old of previous.checks) {
    const current = byId.get(old.id);
    if (current) {
      if (current.time < old.time || old.done && !current.done) stale = true;
    } else {
      const replacement = next.checks.find(row => row.key === old.key && row.time >= old.time);
      if (!replacement) stale = true;
      retired.add(old.id);
    }
  }
  if (stale && previous.updatedAt === next.updatedAt && next.state !== 'MERGED') return previous;
  return stale ? { ...next, ci: previous.ci, failures: previous.failures, checks: previous.checks, retiredChecks: previous.retiredChecks ?? [] }
    : { ...next, retiredChecks: [...retired] };
}
