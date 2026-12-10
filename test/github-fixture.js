import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

// HTTP-shaped responses backed by a disposable Git repository. No external
// transport, credentials, repository configuration or API calls are needed.
export class GithubFixture {
  constructor(root, source) {
    this.directory = path.join(root, 'github-remote');
    this.tokenFile = path.join(root, 'github-fixture-token');
    this.repository = 'acms-fixture/project';
    writeFileSync(this.tokenFile, 'acms-local-fixture');
    execFileSync('git', ['clone','--quiet','--no-local', source, this.directory]);
    this.git(['config','core.autocrlf','false']);
    this.git(['config','user.name','ACMS fixture']);
    this.git(['config','user.email','acms@fixture.invalid']);
    this.base = this.git(['symbolic-ref','--short','HEAD']);
    this.issues = [{ number: 11, id: 111, title: 'Deliver a checked file', body: 'Add the requested deliverable.',
      state: 'open', labels: [{ name: 'acms' }] }];
    this.comments = []; this.pulls = []; this.writes = [];
    this.allowPush = true;
    this.state = 'OPEN'; this.ci = 'PENDING'; this.review = null; this.runId = 42;
    this.updatedAt = '2026-12-01T00:00:00Z';
  }

  git(args, input) {
    return execFileSync('git', args, { cwd: this.directory, input, stdio: ['pipe','pipe','pipe'], encoding: 'utf8' }).trim();
  }

  transport = async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(init.headers.Authorization, 'Bearer acms-local-fixture');
    const prefix = '/repos/' + this.repository;
    const uri = decodeURIComponent(url.pathname);
    const route = uri.startsWith(prefix) ? uri.slice(prefix.length) : uri;
    const method = init.method ?? 'GET', body = init.body ? JSON.parse(init.body) : null;
    const json = (value, status = 200) => Response.json(value, { status });
    if (this.hook) await this.hook({ route, method });
    if (method !== 'GET' && route !== '/graphql') this.writes.push({ route, method, body });
    if (this.denied === route) return json({}, 403);
    const actor = { id: 3 };
    if (!route) return json({ id: 9, full_name: this.repository, default_branch: this.base, permissions: { push: this.allowPush } });
    if (route === '/user') return json(actor);
    if (route === '/issues') {
      const filter = url.searchParams.get('labels'), state = url.searchParams.get('state');
      return json(this.issues.filter(row => (state === 'all' || row.state === state) && (!filter || row.labels.some(l => l.name === filter))));
    }
    if (/^\/issues\/\d+$/.test(route)) return json(this.issues.find(row => row.number === Number(route.split('/')[2])));
    if (/^\/issues\/\d+\/comments$/.test(route)) {
      const issue = Number(route.split('/')[2]), issue_url = url.origin + prefix + '/issues/' + issue;
      if (method === 'GET') return json(this.comments.filter(row => row.issue_url === issue_url));
      const comment = { id: 100 + this.comments.length, issue_url, user: actor, body: body.body };
      this.comments.push(comment);
      if (this.loseComment) { this.loseComment = false; throw new Error('fixture lost acknowledgement'); }
      return json(comment, 201);
    }
    if (/^\/issues\/comments\/\d+$/.test(route)) {
      const comment = this.comments.find(row => row.id === Number(route.split('/').at(-1)));
      if (!comment) return json({}, 404);
      if (method === 'PATCH') comment.body = body.body;
      return json(comment);
    }
    if (route.startsWith('/git/ref/heads/')) {
      const ref = 'refs/heads/' + route.slice('/git/ref/heads/'.length);
      try { return json({ ref, object: { sha: this.git(['rev-parse','--verify',ref]) } }); } catch { return json({}, 404); }
    }
    if (route === '/git/refs') {
      assert.match(body.ref, /^refs\/heads\/acms\/delivery-[a-f0-9]{64}$/);
      this.git(['update-ref',body.ref,body.sha,'0'.repeat(40)]); return json({}, 201);
    }
    if (route.startsWith('/git/commits/')) {
      const sha = route.split('/').at(-1);
      return json({ sha, tree: { sha: this.git(['rev-parse',sha + '^{tree}']) },
        parents: this.git(['show','-s','--format=%P',sha]).split(' ').filter(Boolean).map(value => ({ sha: value })) });
    }
    if (route.startsWith('/git/trees/')) {
      const sha = route.split('/').at(-1);
      return json({ sha, truncated: false, tree: this.git(['ls-tree','-r',sha]).split('\n').filter(Boolean).map(line => {
        const [mode,type,oid] = line.split(/[ \t]/); return { mode,type,sha: oid };
      }) });
    }
    if (route === '/git/blobs') return json({ sha: this.git(['hash-object','-w','--stdin'], Buffer.from(body.content, 'base64')) }, 201);
    if (route === '/git/trees') {
      this.git(['read-tree','--empty']);
      for (const row of body.tree) this.git(['update-index','--add','--cacheinfo',row.mode,row.sha,row.path]);
      return json({ sha: this.git(['write-tree']) }, 201);
    }
    if (route === '/git/commits') return json({ sha: this.git(['commit-tree',body.tree,'-p',body.parents[0],'-m',body.message]) }, 201);
    if (route === '/pulls') {
      if (method === 'GET') {
        assert.equal(url.searchParams.get('state'), 'all');
        return json(this.pulls.filter(row => 'acms-fixture:' + row.head.ref === url.searchParams.get('head') && row.base.ref === url.searchParams.get('base')));
      }
      assert.equal(body.draft, true);
      const pr = { number: 20 + this.pulls.length, state: 'open', body: body.body, user: actor,
        base: { repo: { id: 9 }, ref: body.base }, head: { repo: { id: 9 }, sha: this.git(['rev-parse','refs/heads/' + body.head]), ref: body.head } };
      this.pulls.push(pr);
      if (this.losePull) { this.losePull = false; throw new Error('fixture lost acknowledgement'); }
      return json(pr, 201);
    }
    if (/^\/pulls\/\d+$/.test(route)) {
      const pr = this.pulls.find(item => item.number === Number(route.split('/').at(-1)));
      if (method === 'PATCH') pr.body = body.body;
      return json(pr);
    }
    if (route === '/graphql') {
      const pr = this.pulls.find(item => item.number === body.variables.number);
      return json({ data: { repository: { databaseId: 9, pullRequest: {
        number: pr.number, state: this.state, updatedAt: this.updatedAt, baseRefName: pr.base.ref,
        headRefName: pr.head.ref, headRefOid: pr.head.sha, headRepository: { databaseId: 9 }, reviewDecision: this.review,
        commits: { nodes: [{ commit: { oid: pr.head.sha, statusCheckRollup: { state: this.ci, contexts: {
          nodes: [{ id: 'check-' + this.runId, name: 'fixture-check', status: this.ci === 'PENDING' ? 'IN_PROGRESS' : 'COMPLETED',
            startedAt: this.updatedAt, completedAt: this.ci === 'PENDING' ? null : this.updatedAt, conclusion: this.ci === 'PENDING' ? null : this.ci }],
          pageInfo: { hasNextPage: false, endCursor: null },
        } } } }] },
      } } } });
    }
    throw new Error('Unexpected GitHub fixture route ' + route);
  };
}
