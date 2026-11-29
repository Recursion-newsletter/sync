import { createSign } from 'node:crypto';

const timeoutMs = Number(process.env.API_TIMEOUT_MS || 15_000);

async function request(url, token, headers = {}, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...headers, ...options.headers } });
    const text = await response.text();
    if (!response.ok) {
      const error = new Error(`${response.status} ${response.statusText}: ${text.slice(0, 1000)}`);
      error.status = response.status;
      error.retryAfter = Number(response.headers.get('retry-after') || 0);
      throw error;
    }
    return text ? JSON.parse(text) : null;
  } finally { clearTimeout(timer); }
}

export class GitHub {
  constructor() {
    this.base = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
    this.repo = process.env.GITHUB_REPOSITORY;
    this.staticToken = process.env.GITHUB_TOKEN;
    this.installationToken = null;
    this.tokenExpiry = 0;
    this.tokenRefresh = null;
    const host = this.base.replace(/\/api\/v3$|\/api\/v3\/|\/$/, '').replace(/^https:\/\/api\./, 'https://');
    const github = this;
    this.git = { url: process.env.GITHUB_GIT_URL || `${host}/${this.repo}.git`, get token() { return github.getToken(); }, username: 'x-access-token' };
    if (!this.repo || (!this.staticToken && (!process.env.GITHUB_APP_ID || !process.env.GITHUB_INSTALLATION_ID || !process.env.GITHUB_PRIVATE_KEY))) {
      throw new Error('Set GITHUB_REPOSITORY and either GITHUB_TOKEN or GitHub App installation credentials');
    }
    this.root = `${this.base}/repos/${this.repo}`;
  }
  async getToken() {
    if (this.staticToken) return this.staticToken;
    if (this.installationToken && Date.now() < this.tokenExpiry - 300_000) return this.installationToken;
    if (this.tokenRefresh) return this.tokenRefresh;
    this.tokenRefresh = (async () => {
      const now = Math.floor(Date.now() / 1000);
      const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
      const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat: now - 60, exp: now + 540, iss: process.env.GITHUB_APP_ID })}`;
      const signer = createSign('RSA-SHA256');
      signer.update(unsigned);
      const key = process.env.GITHUB_PRIVATE_KEY.replaceAll('\\n', '\n');
      const jwt = `${unsigned}.${signer.sign(key).toString('base64url')}`;
      const value = await request(`${this.base}/app/installations/${process.env.GITHUB_INSTALLATION_ID}/access_tokens`, jwt, {}, { method: 'POST' });
      this.installationToken = value.token;
      this.tokenExpiry = new Date(value.expires_at).getTime();
      return this.installationToken;
    })();
    try { return await this.tokenRefresh; } finally { this.tokenRefresh = null; }
  }
  async api(path, options) { return request(`${this.root}${path}`, await this.getToken(), { 'X-GitHub-Api-Version': '2022-11-28' }, options); }
  async all(path) {
    const result = [];
    for (let page = 1; page <= 100; page++) {
      const values = await this.api(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      if (!Array.isArray(values)) throw new Error(`Expected a paginated GitHub collection at ${path}`);
      result.push(...values);
      if (values.length < 100) return result;
    }
    throw new Error(`GitHub result exceeded 10,000 items at ${path}`);
  }
  async findIssueByMarker(mark) {
    const items = await this.all('/issues?state=all');
    return items.find(x => !x.pull_request && x.body?.includes(mark)) || null;
  }
  async findPullByMarker(mark) {
    const items = await this.all('/issues?state=all');
    return items.find(x => x.pull_request && x.body?.includes(mark)) || null;
  }
  getIssue(n) { return this.api(`/issues/${n}`); }
  repository() { return this.api(''); }
  branchProtection(branch) { return this.api(`/branches/${encodeURIComponent(branch)}/protection`); }
  async createIssue(data) { return this.api('/issues', { method: 'POST', body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } }); }
  async ensureLabels(labels) {
    const existing = new Set((await this.all('/labels')).map(x => x.name));
    for (const name of labels) if (name && !existing.has(name)) {
      try { await this.api('/labels', { method: 'POST', body: JSON.stringify({ name, color: 'ededed' }), headers: { 'Content-Type': 'application/json' } }); }
      catch (e) { if (e.status !== 422) throw e; }
    }
  }
  async updateIssue(n, data) { return this.api(`/issues/${n}`, { method: 'PATCH', body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } }); }
  async getIssueComment(id) { return this.api(`/issues/comments/${id}`); }
  async getReviewComment(id) { return this.api(`/pulls/comments/${id}`); }
  async getReview(n, id) { return this.api(`/pulls/${n}/reviews/${id}`); }
  async createComment(n, body) { return this.api(`/issues/${n}/comments`, { method: 'POST', body: JSON.stringify({ body }), headers: { 'Content-Type': 'application/json' } }); }
  async updateComment(id, body) { return this.api(`/issues/comments/${id}`, { method: 'PATCH', body: JSON.stringify({ body }), headers: { 'Content-Type': 'application/json' } }); }
  async deleteComment(id) { return this.api(`/issues/comments/${id}`, { method: 'DELETE' }); }
  async listComments(n) { return this.all(`/issues/${n}/comments`); }
  async listPullComments(n) { return this.all(`/pulls/${n}/comments`); }
  async listReviews(n) { return this.all(`/pulls/${n}/reviews`); }
  async getPull(n) { return this.api(`/pulls/${n}`); }
  async createPull(data) { return this.api('/pulls', { method: 'POST', body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } }); }
  async updatePull(n, data) { return this.api(`/pulls/${n}`, { method: 'PATCH', body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } }); }
  async setPullLabels(n, labels) { return this.api(`/issues/${n}/labels`, { method: 'PUT', body: JSON.stringify({ labels }), headers: { 'Content-Type': 'application/json' } }); }
  async canMerge(actor) {
    const permission = await this.api(`/collaborators/${encodeURIComponent(actor)}/permission`);
    return ['admin', 'maintain', 'write'].includes(permission.permission);
  }
  async approvals(n) {
    const pull = await this.getPull(n);
    const [reviews, protection] = await Promise.all([
      this.all(`/pulls/${n}/reviews`), this.branchProtection(pull.base.ref),
    ]);
    const latest = new Map();
    for (const review of reviews) {
      if (review.commit_id !== pull.head.sha) continue;
      if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) latest.set(review.user.login, review.state);
    }
    const approving = [...latest.values()].filter(x => x === 'APPROVED').length;
    return { pull, approving };
  }
  async createPolicyCheck(sha, approved) {
    const name = process.env.FEDERATION_CHECK_NAME || 'Federation Approval';
    return this.api('/check-runs', { method: 'POST', body: JSON.stringify({
      name, head_sha: sha, status: 'completed', conclusion: approved ? 'success' : 'failure',
      output: { title: approved ? 'Approval requirement satisfied' : 'Approval requirement not satisfied',
        summary: approved ? 'A qualifying approval exists on GitHub or the linked GitLab merge request.' : 'At least one qualifying approval is required on GitHub or the linked GitLab merge request.' },
    }), headers: { 'Content-Type': 'application/json' } });
  }
  async checkMerge(n) {
    const pull = await this.getPull(n);
    const protection = await this.branchProtection(pull.base.ref);
    const checksConfig = protection.required_status_checks;
    const required = checksConfig?.checks || [];
    const reviewRules = protection.required_pull_request_reviews;
    const bypass = reviewRules?.bypass_pull_request_allowances;
    if (!reviewRules || reviewRules.required_approving_review_count !== 0 || reviewRules.require_code_owner_reviews || reviewRules.require_last_push_approval || protection.enforce_admins?.enabled !== true || bypass?.users?.length || bypass?.teams?.length || bypass?.apps?.length) return false;
    if (!required.length) return false;
    const checkRuns = [];
    for (let page = 1; page <= 100; page++) {
      const pageResult = await this.api(`/commits/${pull.head.sha}/check-runs?per_page=100&page=${page}`);
      checkRuns.push(...pageResult.check_runs);
      if (checkRuns.length >= pageResult.total_count || pageResult.check_runs.length < 100) break;
    }
    const latest = new Map();
    for (const check of checkRuns) {
      const previous = latest.get(check.name);
      if (!previous || new Date(check.started_at || check.created_at) > new Date(previous.started_at || previous.created_at)) latest.set(check.name, check);
    }
    const policyName = process.env.FEDERATION_CHECK_NAME || 'Federation Approval';
    const actions = [...latest.values()].filter(c => c.app?.slug === 'github-actions');
    const policyCheck = latest.get(policyName);
    const policy = policyCheck?.status === 'completed' && policyCheck?.conclusion === 'success'
      && policyCheck?.app?.id === Number(process.env.GITHUB_APP_ID);
    return policy && required.filter(x => x.context !== policyName)
      .every(requiredCheck => actions.some(c => c.name === requiredCheck.context && c.status === 'completed' && c.conclusion === 'success'));
  }
  async merge(n, sha) {
    return this.api(`/pulls/${n}/merge`, { method: 'PUT', body: JSON.stringify({ sha }), headers: { 'Content-Type': 'application/json' } });
  }
  async targetBranchPolicy(branch) {
    const protection = await this.branchProtection(branch);
    const reviews = protection.required_pull_request_reviews;
    const checks = protection.required_status_checks?.checks || [];
    const name = process.env.FEDERATION_CHECK_NAME || 'Federation Approval';
    const policy = checks.find(x => x.context === name);
    const actions = checks.filter(x => x.context !== name);
    const bypass = reviews?.bypass_pull_request_allowances;
    const valid = Boolean(process.env.GITHUB_APP_ID && reviews && reviews.required_approving_review_count === 0 &&
      !reviews.require_code_owner_reviews && !reviews.require_last_push_approval && protection.enforce_admins?.enabled === true &&
      !bypass?.users?.length && !bypass?.teams?.length && !bypass?.apps?.length &&
      actions.length && actions.every(x => x.app_id === 15368) && policy?.app_id === Number(process.env.GITHUB_APP_ID));
    return { valid, actions: actions.map(x => x.context) };
  }
  async verifyDefaultBranchPolicy() {
    const repo = await this.repository();
    const policy = await this.targetBranchPolicy(repo.default_branch);
    if (!policy.valid) throw new Error(`GitHub default branch ${repo.default_branch} must require PRs, Actions checks, and the App-owned approval check with bypasses disabled`);
    return repo.default_branch;
  }
  async listBranches() { return this.all('/branches'); }
  branch(name) { return this.api(`/branches/${encodeURIComponent(name)}`); }
  async ref(branch) { return this.api(`/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`); }
  async createRef(branch, sha) { return this.api('/git/refs', { method: 'POST', body: JSON.stringify({ ref: `refs/heads/${branch}`, sha }), headers: { 'Content-Type': 'application/json' } }); }
  async updateRef(branch, sha) { return this.api(`/git/refs/heads/${branch.split('/').map(encodeURIComponent).join('/')}`, { method: 'PATCH', body: JSON.stringify({ sha, force: false }), headers: { 'Content-Type': 'application/json' } }); }
}

export class GitLab {
  constructor() {
    this.base = (process.env.GITLAB_API_URL || 'https://gitlab.com/api/v4').replace(/\/$/, '');
    this.project = process.env.GITLAB_PROJECT;
    this.token = process.env.GITLAB_TOKEN;
    if (!this.project || !this.token) throw new Error('GITLAB_PROJECT and GITLAB_TOKEN are required');
    const apiOrigin = this.base.replace(/\/api\/v4$/, '');
    this.git = { url: process.env.GITLAB_GIT_URL || `${apiOrigin}/${decodeURIComponent(this.project)}.git`, token: this.token, username: 'oauth2' };
    this.root = `${this.base}/projects/${encodeURIComponent(this.project)}`;
  }
  api(path, options) { return request(`${this.root}${path}`, this.token, { 'PRIVATE-TOKEN': this.token }, options); }
  async all(path) {
    const result = [];
    for (let page = 1; page <= 100; page++) {
      const values = await this.api(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      if (!Array.isArray(values)) throw new Error(`Expected a paginated GitLab collection at ${path}`);
      result.push(...values);
      if (values.length < 100) return result;
    }
    throw new Error(`GitLab result exceeded 10,000 items at ${path}`);
  }
  async findIssueByMarker(mark) {
    const items = await this.all('/issues?state=all');
    return items.find(x => x.description?.includes(mark)) || null;
  }
  async findMrByMarker(mark) {
    const items = await this.all('/merge_requests?state=all');
    return items.find(x => x.description?.includes(mark)) || null;
  }
  projectSettings() { return request(`${this.base}/projects/${encodeURIComponent(this.project)}`, this.token, { 'PRIVATE-TOKEN': this.token }); }
  issue(n) { return this.api(`/issues/${n}`); }
  createIssue(data) { return this.api('/issues', { method: 'POST', body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } }); }
  async ensureLabels(labels) {
    const existing = new Set((await this.all('/labels')).map(x => x.name));
    for (const name of labels) if (name && !existing.has(name)) {
      try { await this.api('/labels', { method: 'POST', body: JSON.stringify({ name, color: '#ededed' }), headers: { 'Content-Type': 'application/json' } }); }
      catch (e) { if (e.status !== 400 && e.status !== 409) throw e; }
    }
  }
  updateIssue(n, data) { return this.api(`/issues/${n}`, { method: 'PUT', body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } }); }
  createNote(n, body) { return this.api(`/issues/${n}/notes`, { method: 'POST', body: JSON.stringify({ body }), headers: { 'Content-Type': 'application/json' } }); }
  updateNote(issue, id, body) { return this.api(`/issues/${issue}/notes/${id}`, { method: 'PUT', body: JSON.stringify({ body }), headers: { 'Content-Type': 'application/json' } }); }
  deleteNote(issue, id) { return this.api(`/issues/${issue}/notes/${id}`, { method: 'DELETE' }); }
  listNotes(n) { return this.all(`/issues/${n}/notes`); }
  note(issue, id) { return this.api(`/issues/${issue}/notes/${id}`); }
  createMrNote(n, body) { return this.api(`/merge_requests/${n}/notes`, { method: 'POST', body: JSON.stringify({ body }), headers: { 'Content-Type': 'application/json' } }); }
  updateMrNote(mr, id, body) { return this.api(`/merge_requests/${mr}/notes/${id}`, { method: 'PUT', body: JSON.stringify({ body }), headers: { 'Content-Type': 'application/json' } }); }
  deleteMrNote(mr, id) { return this.api(`/merge_requests/${mr}/notes/${id}`, { method: 'DELETE' }); }
  listMrNotes(n) { return this.all(`/merge_requests/${n}/notes`); }
  mrNote(mr, id) { return this.api(`/merge_requests/${mr}/notes/${id}`); }
  mr(iid) { return this.api(`/merge_requests/${iid}`); }
  createMr(data) { return this.api('/merge_requests', { method: 'POST', body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } }); }
  updateMr(iid, data) { return this.api(`/merge_requests/${iid}`, { method: 'PUT', body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } }); }
  mergeMr(iid, sha) { return this.api(`/merge_requests/${iid}/merge`, { method: 'PUT', body: JSON.stringify({ sha, should_remove_source_branch: false }), headers: { 'Content-Type': 'application/json' } }); }
  async approvals(iid) {
    const state = await this.api(`/merge_requests/${iid}/approval_state`);
    const count = state.approved_by?.length || 0;
    return state.approved === true && count >= Number(process.env.REQUIRED_APPROVALS || 1);
  }
  protectedBranches() { return this.all('/protected_branches'); }
  async verifyProtectedTarget(branch) {
    const branches = await this.protectedBranches();
    const protection = branches.find(x => x.name === branch || (x.name.includes('*') && new RegExp(`^${x.name.split('*').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(branch)));
    const merges = protection?.merge_access_levels || [];
    const pushes = protection?.push_access_levels || [];
    const syncUserId = Number(process.env.GITLAB_SYNC_USER_ID);
    if (!protection || !Number.isSafeInteger(syncUserId) || merges.length !== 1 || merges[0].user_id !== syncUserId || merges[0].access_level != null || merges[0].group_id ||
        pushes.length !== 1 || pushes[0].user_id !== syncUserId || pushes[0].access_level != null || pushes[0].group_id) {
      throw new Error(`GitLab target branch ${branch} must block user merges and allow pushes only from the federation service account`);
    }
    return true;
  }
  branches() { return this.all('/repository/branches'); }
  branch(name) { return this.api(`/repository/branches/${encodeURIComponent(name)}`); }
}
