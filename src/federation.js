import { getMapping, saveMapping, deleteCommentMapping, deleteObjectMapping, prepareBranchDeletion, markBranchDeletionReady, getBranchDeletion, finishBranchDeletion, retryBranchDeletion, branchDeletionNameInUse, audit } from './db.js';
import { mirrorBranch, renameRemoteBranch, deleteBranchIfUnchanged } from './git-transport.js';

const USERS = JSON.parse(process.env.GITLAB_TO_GITHUB_USERS || '{}');
const marker = (provider, kind, id) => `<!-- federation:${provider}:${kind}:${id} -->`;
const attribution = (provider, user, url, created) =>
  `\n\n---\nOriginally authored by **${user || 'unknown user'}** on ${provider}${created ? ` at ${created}` : ''}${url ? ` ([source](${url}))` : ''}.`;
const originalBody = (body = '') => cleanText(body).replace(/\n\n---\nOriginally authored by \*\*.*$/s, '').trimEnd();
const issueBody = (description, provider, user, url, created, mark) =>
  `${description || ''}${attribution(provider, user, url, created)}\n\n${mark}`;
const cleanText = (value = '') => value.replace(/\n?<!-- federation:[^>]+ -->/g, '').replace(/\n\n---\nOriginally authored by \*\*.*$/s, '').trimEnd();
const londonDate = date => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date).map(x => [x.type, x.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
};

export class Federation {
  constructor(github, gitlab) { this.github = github; this.gitlab = gitlab; }

  async handle(job) {
    const p = job.payload;
    if (job.provider === 'github') return this.fromGithub(job.event_type, p, job);
    return this.fromGitlab(job.event_type, p, job);
  }

  async fromGithub(event, p, job) {
    if (event === 'push') return this.syncBranches('github', p, job.delivery_id);
    if (event === 'issues' && p.issue) {
      if (p.sender?.type === 'Bot') return;
      return this.syncIssue('github', p.action, p.issue);
    }
    if (event === 'issue_comment' && p.comment && p.issue) {
      if (p.sender?.type === 'Bot') return;
      const command = p.action === 'created' ? this.command(p.comment.body) : null;
      if (command) return this.runCommand('github', p.sender?.login || p.comment.user?.login, command, p.issue.number, job);
      const comment = p.action === 'deleted' ? p.comment : await this.github.getIssueComment(p.comment.id);
      if (!p.issue.pull_request) return this.syncComment('github', p.issue.number, comment, p.action);
      return this.syncPullComment('github', p.issue.number, comment, p.action);
    }
    if (event === 'pull_request' && p.pull_request) {
      if (p.sender?.type === 'Bot' && !p.pull_request.merged) return;
      return this.syncPull('github', p.action, p.pull_request);
    }
    if (event === 'pull_request_review' && p.pull_request) {
      await this.syncPull('github', p.action, p.pull_request);
      if (p.review?.body) { const review = await this.github.getReview(p.pull_request.number, p.review.id); await this.syncPullComment('github', p.pull_request.number, review, p.action); }
      return;
    }
    if (event === 'pull_request_review_comment' && p.pull_request && p.comment) { const comment = p.action === 'deleted' ? p.comment : await this.github.getReviewComment(p.comment.id); return this.syncPullComment('github', p.pull_request.number, comment, p.action); }
  }

  async fromGitlab(event, p, job) {
    if (event === 'Push Hook') return this.syncBranches('gitlab', p, job.delivery_id);
    if (event === 'Issue Hook' && p.object_attributes) {
      if (p.user?.bot) return;
      return this.syncIssue('gitlab', p.object_attributes.action || p.object_attributes.state, p.object_attributes);
    }
    if (event === 'Note Hook' && p.object_attributes) {
      const note = p.object_attributes;
      if (note.system || p.user?.bot) return;
      const command = this.command(note.note);
      const mr = p.merge_request;
      const issue = p.issue;
      if (command && note.action === 'create') return this.runCommand('gitlab', String(p.user?.id ?? ''), command, mr?.iid ?? issue?.iid, job);
      if (mr) return this.syncPullComment('gitlab', mr.iid, note.action === 'delete' ? note : await this.gitlab.mrNote(mr.iid, note.id), note.action);
      if (issue) return this.syncComment('gitlab', issue.iid, note.action === 'delete' ? note : await this.gitlab.note(issue.iid, note.id), note.action);
    }
    if (event === 'Merge Request Hook' && p.object_attributes) {
      if (p.user?.bot) return;
      return this.syncPull('gitlab', p.object_attributes.action || p.object_attributes.state, p.object_attributes);
    }
    if (event === 'Approval Hook' && p.merge_request) return this.updatePolicyCheckForGitlab(p.merge_request.iid);
  }

  command(body = '') {
    const match = body.trim().match(/^\/(merge|resync)(?:\s+([#!]?[\w./-]+))?\s*$/i);
    return match ? { name: match[1].toLowerCase(), ref: match[2] || null } : null;
  }

  async runCommand(provider, actor, command, ref, job) {
    const objectRef = command.ref?.replace(/^[#!]/, '') || String(ref || '');
    try {
      let result;
      if (command.name === 'merge') {
        const prNumber = provider === 'github' ? Number(objectRef) : await this.githubNumberForGitlab(objectRef);
        if (!Number.isSafeInteger(prNumber) || prNumber <= 0) throw new Error('Unable to map this request to a GitHub pull request');
        const login = provider === 'github' ? actor : USERS[String(actor)];
        if (!login) throw new Error('No GitLab-to-GitHub identity mapping exists for the requester');
        if (!(await this.github.canMerge(login))) throw new Error('Requester lacks GitHub merge permission');
        const { pull, approving } = await this.github.approvals(prNumber);
        const map = await getMapping('pull_request', String(prNumber), null);
        const glApproved = map ? await this.gitlab.approvals(map.gitlab_id) : false;
        if (approving < Number(process.env.REQUIRED_APPROVALS || 1) && !glApproved) throw new Error('Required approvals are not satisfied on either platform');
        // Re-read approvals and the head immediately before the merge attempt. GitHub branch rules remain final authority.
        const gate = await this.approvalSatisfied(prNumber);
        if (!gate.approved) { await this.github.createPolicyCheck(gate.sha, false); throw new Error('Required approvals changed before merge'); }
        const fresh = await this.github.getPull(prNumber);
        if (fresh.head.sha !== pull.head.sha || fresh.head.sha !== gate.sha) throw new Error('Pull request head changed during authorization; retry /merge');
        if (!(await this.github.canMerge(login))) throw new Error('Requester no longer has GitHub merge permission');
        await this.github.createPolicyCheck(fresh.head.sha, true);
        if (!(await this.github.checkMerge(prNumber))) throw new Error('Required GitHub Actions checks are not green for the current head');
        result = await this.github.merge(prNumber, fresh.head.sha);
      } else {
        const login = provider === 'github' ? actor : USERS[String(actor)];
        if (!login || !(await this.github.canMerge(login))) throw new Error('Requester lacks GitHub repository write permission');
        result = await this.resync();
      }
      await audit(provider, String(actor || ''), command.name, objectRef, JSON.stringify(result).slice(0, 1500));
      try { await this.replyCommand(provider, job.payload, command.name === 'merge' ? 'Merge completed through GitHub.' : `Resync completed: ${JSON.stringify(result)}`); }
      catch (replyError) { console.warn(JSON.stringify({ event: 'command_reply_failed', delivery: job.delivery_id, message: replyError.message })); }
      console.info(JSON.stringify({ event: 'command_succeeded', provider, command: command.name, objectRef, delivery: job.delivery_id }));
    } catch (e) {
      await audit(provider, String(actor || ''), command.name, objectRef, `rejected: ${e.message}`);
      try { await this.replyCommand(provider, job.payload, `Command failed: ${e.message}`); } catch { /* keep the original failure for the audit trail */ }
      console.warn(JSON.stringify({ event: 'command_rejected', provider, command: command.name, objectRef, reason: e.message }));
    }
  }

  async replyCommand(provider, payload, text) {
    if (provider === 'github') {
      const issueNumber = payload.issue?.number;
      if (issueNumber) await this.github.createComment(issueNumber, `> ${text}\n\n<!-- federation:command-result -->`);
      return;
    }
    const mr = payload.merge_request;
    const issue = payload.issue;
    const iid = mr?.iid ?? issue?.iid;
    if (!iid) return;
    if (mr) await this.gitlab.createMrNote(iid, `> ${text}\n\n<!-- federation:command-result -->`);
    else await this.gitlab.createNote(iid, `> ${text}\n\n<!-- federation:command-result -->`);
  }

  async githubNumberForGitlab(iid) {
    const mapping = await getMapping('pull_request', null, iid);
    return mapping ? Number(mapping.github_id) : NaN;
  }

  async approvalSatisfied(githubNumber) {
    const { approving, pull } = await this.github.approvals(githubNumber);
    const policy = await this.github.targetBranchPolicy(pull.base.ref).catch(() => ({ valid: false }));
    if (!policy.valid) return { approved: false, sha: pull.head.sha };
    if (approving >= Number(process.env.REQUIRED_APPROVALS || 1)) return { approved: true, sha: pull.head.sha };
    const map = await getMapping('pull_request', String(githubNumber), null);
    const approved = map ? await this.gitlab.approvals(map.gitlab_id) : false;
    return { approved, sha: pull.head.sha };
  }

  async updatePolicyCheckForGitlab(iid) {
    const map = await getMapping('pull_request', null, String(iid));
    if (!map) return;
    const gate = await this.approvalSatisfied(Number(map.github_id));
    await this.github.createPolicyCheck(gate.sha, gate.approved);
  }

  async syncIssue(source, action, issue) {
    const isGithub = source === 'github';
    if (isGithub) issue = await this.github.getIssue(issue.number);
    else issue = await this.gitlab.issue(issue.iid);
    action = issue.state;
    const id = String(isGithub ? issue.number : issue.iid);
    if (issue.pull_request) return;
    const map = await getMapping('issue', isGithub ? id : null, isGithub ? null : id);
    const provider = source;
    const mark = marker(provider, 'issue', id);
    const body = issueBody(isGithub ? originalBody(issue.body) : originalBody(issue.description), provider,
      isGithub ? issue.user?.login : issue.author?.username,
      isGithub ? issue.html_url : issue.url, isGithub ? issue.created_at : issue.created_at, mark);
    const closed = ['closed', 'close'].includes(action) || issue.state === 'closed';
    const labels = (issue.labels || []).map(x => typeof x === 'string' ? x : x.name);
    if (isGithub) {
      await this.gitlab.ensureLabels(labels);
      const target = map ? await this.gitlab.issue(map.gitlab_id) : await this.gitlab.findIssueByMarker(mark);
      const data = { title: issue.title, description: body, labels: labels.join(','), state_event: closed ? 'close' : 'reopen' };
      let item;
      if (target) item = await this.gitlab.updateIssue(target.iid, data);
      else { item = await this.gitlab.createIssue({ title: data.title, description: data.description, labels: data.labels, confidential: false }); if (closed) item = await this.gitlab.updateIssue(item.iid, { state_event: 'close' }); }
      await saveMapping('issue', issue.number, item.iid, issue.html_url, item.web_url, issue.updated_at);
    } else {
      await this.github.ensureLabels(labels);
      const target = map ? await this.github.getIssue(map.github_id) : await this.github.findIssueByMarker(mark);
      const data = { title: issue.title, body, labels, state: closed ? 'closed' : 'open' };
      let item;
      if (target) item = await this.github.updateIssue(target.number, data);
      else { item = await this.github.createIssue({ title: data.title, body: data.body, labels: data.labels }); if (closed) item = await this.github.updateIssue(item.number, { state: 'closed' }); }
      await saveMapping('issue', item.number, issue.iid, item.html_url, issue.web_url, issue.updated_at);
    }
  }

  async syncComment(source, issueId, comment, action = 'create') {
    const isGithub = source === 'github';
    const object = await getMapping('issue', isGithub ? String(issueId) : null, isGithub ? null : String(issueId));
    if (!object) throw new Error('Issue mapping is not available yet; retrying comment synchronization');
    const id = String(comment.id);
    const mark = marker(source, 'comment', id);
    const mapping = await getMapping('comment', isGithub ? id : null, isGithub ? null : id);
    const body = `${cleanText(comment.body || comment.note || '')}${attribution(source, isGithub ? comment.user?.login : comment.author?.username, comment.html_url || comment.url, comment.created_at)}\n\n${mark}`;
    if (isGithub) {
      const notes = await this.gitlab.listNotes(object.gitlab_id);
      const target = notes.find(x => x.id === Number(mapping?.gitlab_id)) || notes.find(x => x.body?.includes(mark));
      if (action === 'deleted' || action === 'delete') { if (target) await this.gitlab.deleteNote(object.gitlab_id, target.id); await deleteCommentMapping('github', id); return; }
      const item = target ? await this.gitlab.updateNote(object.gitlab_id, target.id, body) : await this.gitlab.createNote(object.gitlab_id, body);
      await saveMapping('comment', id, item.id, comment.html_url || comment.url, item.url, comment.updated_at || comment.created_at);
    } else {
      const comments = await this.github.listComments(object.github_id);
      const target = comments.find(x => x.id === Number(mapping?.github_id)) || comments.find(x => x.body?.includes(mark));
      if (action === 'deleted' || action === 'delete') { if (target) await this.github.deleteComment(target.id); await deleteCommentMapping('gitlab', id); return; }
      const item = target ? await this.github.updateComment(target.id, body) : await this.github.createComment(object.github_id, body);
      await saveMapping('comment', item.id, id, item.html_url, comment.url, comment.updated_at || comment.created_at);
    }
  }

  async syncPull(source, action, pull) {
    const isGithub = source === 'github';
    if (isGithub) pull = await this.github.getPull(pull.number);
    else pull = { ...await this.gitlab.mr(pull.iid), source: pull.source };
    action = pull.merged ? 'merged' : (pull.state === 'closed' ? 'closed' : 'opened');
    if (!isGithub && pull.state === 'merged') throw new Error('GitLab reports an out-of-band merge; refusing to propagate it to GitHub');
    const id = String(pull.id);
    const localId = String(isGithub ? pull.number : pull.iid);
    const map = await getMapping('pull_request', isGithub ? localId : null, isGithub ? null : localId);
    const title = pull.title;
    const description = originalBody(isGithub ? pull.body : pull.description);
    const srcBranch = isGithub ? pull.head.ref : pull.source_branch;
    const dstBranch = isGithub ? pull.base.ref : pull.target_branch;
    const labels = (pull.labels || []).map(x => typeof x === 'string' ? x : x.name);
    const draft = Boolean(isGithub ? pull.draft : (pull.draft || pull.work_in_progress));
    if (!isGithub) await this.gitlab.verifyProtectedTarget(dstBranch);
    const mark = marker(source, 'pull_request', id);
    const body = issueBody(description, source, isGithub ? pull.user?.login : pull.author?.username,
      isGithub ? pull.html_url : pull.web_url, isGithub ? pull.created_at : pull.created_at, mark);
    if (isGithub) {
      await this.gitlab.ensureLabels(labels);
      await mirrorBranch(this.github.git, this.gitlab.git, dstBranch);
      await saveMapping('branch', dstBranch, dstBranch, null, null, pull.base.sha);
      if (pull.merged) { /* target ref already carries the canonical GitHub merge */ }
      else {
        const sourceGit = pull.head.repo?.clone_url ? { ...this.github.git, url: pull.head.repo.clone_url } : this.github.git;
        await mirrorBranch(sourceGit, this.gitlab.git, srcBranch);
        await saveMapping('branch', srcBranch, srcBranch, null, null, pull.head.sha);
      }
      const target = map ? await this.gitlab.mr(map.gitlab_id) : await this.gitlab.findMrByMarker(mark);
      if (pull.merged && !target) throw new Error('Merged GitHub pull request has no linked GitLab merge request');
      const update = { title, description: body, labels: labels.join(','), draft };
      if (target && !pull.merged) update.state_event = action === 'closed' ? 'close' : 'reopen';
      let item = target ? await this.gitlab.updateMr(target.iid, update) : await this.gitlab.createMr({ source_branch: srcBranch, target_branch: dstBranch, title, description: body, labels: labels.join(','), draft, remove_source_branch: false });
      if (!target && action === 'closed' && !pull.merged) item = await this.gitlab.updateMr(item.iid, { state_event: 'close' });
      if (pull.merged) await this.gitlab.mergeMr(item.iid, pull.head.sha);
      await saveMapping('pull_request', pull.number, item.iid, pull.html_url, item.web_url, pull.head.sha);
      const gate = await this.approvalSatisfied(pull.number);
      await this.github.createPolicyCheck(gate.sha, gate.approved);
    } else {
      await this.github.ensureLabels(labels);
      const sourceGit = pull.source?.git_http_url ? { ...this.gitlab.git, url: pull.source.git_http_url } : this.gitlab.git;
      await mirrorBranch(sourceGit, this.github.git, srcBranch);
      await saveMapping('branch', srcBranch, srcBranch, null, null, pull.sha || pull.last_commit?.id);
      const target = map ? await this.github.getPull(map.github_id) : await this.github.findPullByMarker(mark);
      let item;
      if (target) item = await this.github.updatePull(target.number, { title, body, state: action === 'close' || action === 'closed' ? 'closed' : 'open' });
      else { item = await this.github.createPull({ title, body, head: srcBranch, base: dstBranch, draft }); if (action === 'close' || action === 'closed') item = await this.github.updatePull(item.number, { state: 'closed' }); }
      await this.github.setPullLabels(item.number, labels);
      await saveMapping('pull_request', item.number, pull.iid, item.html_url, pull.web_url, pull.last_commit?.id);
      const gate = await this.approvalSatisfied(item.number);
      await this.github.createPolicyCheck(gate.sha, gate.approved);
    }
  }

  async syncPullComment(source, iid, comment, action = 'create') {
    const isGithub = source === 'github';
    const pull = isGithub ? await this.github.getPull(iid) : null;
    const object = await getMapping('pull_request', isGithub ? String(pull.number) : null, isGithub ? null : String(iid));
    if (!object) throw new Error('Pull request mapping is not available yet; retrying comment synchronization');
    const id = String(comment.id);
    const mark = marker(source, 'comment', id);
    const mapping = await getMapping('comment', isGithub ? id : null, isGithub ? null : id);
    const body = `${cleanText(comment.body || comment.note || '')}${attribution(source, comment.user?.login || comment.author?.username, comment.html_url || comment.url, comment.created_at)}\n\n${mark}`;
    if (isGithub) {
      const notes = await this.gitlab.listMrNotes(object.gitlab_id);
      const target = notes.find(x => x.id === Number(mapping?.gitlab_id)) || notes.find(x => x.body?.includes(mark));
      if (action === 'deleted' || action === 'delete') { if (target) await this.gitlab.deleteMrNote(object.gitlab_id, target.id); await deleteCommentMapping('github', id); return; }
      const item = target ? await this.gitlab.updateMrNote(object.gitlab_id, target.id, body) : await this.gitlab.createMrNote(object.gitlab_id, body);
      await saveMapping('comment', id, item.id, comment.html_url || comment.url, item.url, comment.updated_at || comment.created_at);
    } else {
      const comments = await this.github.listComments(object.github_id);
      const target = comments.find(x => x.id === Number(mapping?.github_id)) || comments.find(x => x.body?.includes(mark));
      if (action === 'deleted' || action === 'delete') { if (target) await this.github.deleteComment(target.id); await deleteCommentMapping('gitlab', id); return; }
      const item = target ? await this.github.updateComment(target.id, body) : await this.github.createComment(object.github_id, body);
      await saveMapping('comment', item.id, id, item.html_url, comment.url, comment.updated_at || comment.created_at);
    }
  }

  async syncBranches(source, payload, deliveryId) {
    const isGithub = source === 'github';
    if (!payload.ref?.startsWith('refs/heads/')) return;
    const branch = payload.ref.replace(/^refs\/heads\//, '');
    if (!branch) return;
    const deleted = payload.deleted || [payload.after, payload.checkout_sha].some(x => x && /^0+$/.test(x));
    if (deleted && branch.startsWith('deletion-scheduled-')) return;
    if (deleted) return this.scheduleBranchDeletion(source, deliveryId, branch);
    const sha = isGithub ? payload.after : payload.checkout_sha;
    if (!sha || /^0+$/.test(sha)) return;
    await mirrorBranch(isGithub ? this.github.git : this.gitlab.git,
      isGithub ? this.gitlab.git : this.github.git, branch);
    await saveMapping('branch', branch, branch, null, null, sha);
  }

  async scheduleBranchDeletion(source, deliveryId, branch) {
    if (!deliveryId) throw new Error('Branch deletion webhook is missing its delivery ID');
    const targetProvider = source === 'github' ? 'gitlab' : 'github';
    const target = targetProvider === 'github' ? this.github : this.gitlab;
    const prior = await getBranchDeletion(source, deliveryId);
    if (prior?.status === 'scheduled' || prior?.status === 'processing' || prior?.status === 'deleted' || prior?.status.startsWith('preserved')) return;

    const scheduledBranch = prior
      ? await target.branch(prior.scheduled_name).catch(error => { if (error.status === 404) return null; throw error; })
      : null;
    if (scheduledBranch) {
      await markBranchDeletionReady(prior.id, scheduledBranch.commit.id || scheduledBranch.commit.sha);
      await deleteObjectMapping('branch', branch);
      await saveMapping('branch', prior.scheduled_name, prior.scheduled_name, null, null, scheduledBranch.commit.id || scheduledBranch.commit.sha);
      return;
    }

    const original = await target.branch(branch).catch(error => { if (error.status === 404) return null; throw error; });
    if (!original) {
      if (prior) await finishBranchDeletion(prior.id, 'cancelled_missing');
      await deleteObjectMapping('branch', branch);
      return;
    }
    if (original.protected) throw new Error(`Refusing to rename protected branch ${branch}`);

    const deleteAt = prior ? new Date(prior.delete_at) : new Date(Date.now() + 72 * 60 * 60 * 1000);
    let scheduledName = prior?.scheduled_name;
    if (!scheduledName) {
      const stem = `deletion-scheduled-${branch}-${londonDate(deleteAt)}`;
      scheduledName = stem;
      for (let suffix = 2; ; suffix++) {
        const [remoteExists, recorded] = await Promise.all([
          target.branch(scheduledName).then(() => true, error => { if (error.status === 404) return false; throw error; }),
          branchDeletionNameInUse(targetProvider, scheduledName),
        ]);
        const exists = remoteExists || recorded;
        if (!exists) break;
        scheduledName = `${stem}-${suffix}`;
      }
    }
    const tombstone = prior || await prepareBranchDeletion(source, deliveryId, targetProvider, branch, scheduledName, deleteAt);
    const sha = await renameRemoteBranch(target.git, branch, tombstone.scheduled_name);
    await markBranchDeletionReady(tombstone.id, sha);
    await deleteObjectMapping('branch', branch);
    await saveMapping('branch', tombstone.scheduled_name, tombstone.scheduled_name, null, null, sha);
    console.info(JSON.stringify({ event: 'branch_deletion_scheduled', provider: source, target: targetProvider, branch, renamed: tombstone.scheduled_name, deleteAt: tombstone.delete_at }));
  }

  async finalizeBranchDeletion(item) {
    const targets = [
      { provider: item.target_provider, api: item.target_provider === 'github' ? this.github : this.gitlab, git: item.target_provider === 'github' ? this.github.git : this.gitlab.git },
      { provider: item.target_provider === 'github' ? 'gitlab' : 'github', api: item.target_provider === 'github' ? this.gitlab : this.github, git: item.target_provider === 'github' ? this.gitlab.git : this.github.git },
    ];
    const existing = [];
    for (const target of targets) {
      const branch = await target.api.branch(item.scheduled_name).catch(error => { if (error.status === 404) return null; throw error; });
      if (!branch) continue;
      if (branch.protected) {
        await finishBranchDeletion(item.id, 'preserved_protected');
        return;
      }
      const sha = branch.commit.id || branch.commit.sha;
      if (sha !== item.expected_sha) {
        await finishBranchDeletion(item.id, 'preserved_modified');
        console.info(JSON.stringify({ event: 'branch_deletion_cancelled', branch: item.scheduled_name, reason: 'commit changed during grace period' }));
        return;
      }
      existing.push(target);
    }
    for (const target of existing) {
      if (!(await deleteBranchIfUnchanged(target.git, item.scheduled_name, item.expected_sha))) {
        await finishBranchDeletion(item.id, 'preserved_modified');
        return;
      }
    }
    await finishBranchDeletion(item.id, 'deleted');
    await deleteObjectMapping('branch', item.scheduled_name);
    console.info(JSON.stringify({ event: 'branch_deleted_after_grace_period', branch: item.scheduled_name }));
  }

  async resync() {
    const [issues, pulls, ghBranches, glBranches, glIssues, glPulls] = await Promise.all([
      this.github.all('/issues?state=all'),
      this.github.all('/pulls?state=all'),
      this.github.listBranches(), this.gitlab.branches(),
      this.gitlab.all('/issues?state=all'), this.gitlab.all('/merge_requests?state=all'),
    ]);
    let repaired = 0;
    for (const item of issues) if (!item.pull_request && !(await getMapping('issue', String(item.number), null))) { await this.syncIssue('github', item.state, item); repaired++; }
    for (const item of pulls) if (!(await getMapping('pull_request', String(item.number), null))) { await this.syncPull('github', item.state, item); repaired++; }
    for (const item of glIssues) if (!(await getMapping('issue', null, String(item.iid)))) { await this.syncIssue('gitlab', item.state, item); repaired++; }
    for (const item of glPulls) if (!(await getMapping('pull_request', null, String(item.iid)))) { await this.syncPull('gitlab', item.state, item); repaired++; }
    for (const item of issues.filter(x => !x.pull_request)) {
      const map = await getMapping('issue', String(item.number), null); if (!map) continue;
      for (const comment of await this.github.listComments(item.number)) if (!comment.body?.includes('<!-- federation:') && !(await getMapping('comment', String(comment.id), null))) await this.syncComment('github', item.number, comment);
    }
    for (const item of pulls) {
      const map = await getMapping('pull_request', String(item.number), null); if (!map) continue;
      for (const comment of [...await this.github.listComments(item.number), ...await this.github.listPullComments(item.number)]) if (!comment.body?.includes('<!-- federation:') && !(await getMapping('comment', String(comment.id), null))) await this.syncPullComment('github', item.number, comment);
      for (const review of await this.github.listReviews(item.number)) if (review.body && !(await getMapping('comment', String(review.id), null))) await this.syncPullComment('github', item.number, { id: review.id, body: review.body, user: review.user, created_at: review.submitted_at, html_url: review.html_url });
    }
    for (const item of glIssues) {
      const map = await getMapping('issue', null, String(item.iid)); if (!map) continue;
      for (const note of await this.gitlab.listNotes(item.iid)) if (!note.system && !note.body?.includes('<!-- federation:') && !(await getMapping('comment', null, String(note.id)))) await this.syncComment('gitlab', item.iid, note);
    }
    for (const item of glPulls) {
      const map = await getMapping('pull_request', null, String(item.iid)); if (!map) continue;
      for (const note of await this.gitlab.listMrNotes(item.iid)) if (!note.system && !note.body?.includes('<!-- federation:') && !(await getMapping('comment', null, String(note.id)))) await this.syncPullComment('gitlab', item.iid, note);
    }
    const glByName = new Map(glBranches.map(x => [x.name, x]));
    for (const branch of ghBranches) {
      const peer = glByName.get(branch.name);
      if (!peer || peer.commit.id !== branch.commit.sha) await mirrorBranch(this.github.git, this.gitlab.git, branch.name);
      await saveMapping('branch', branch.name, branch.name, null, null, branch.commit.sha);
    }
    const ghNames = new Set(ghBranches.map(x => x.name));
    for (const branch of glBranches) {
      if (!ghNames.has(branch.name)) {
        await mirrorBranch(this.gitlab.git, this.github.git, branch.name);
        await saveMapping('branch', branch.name, branch.name, null, null, branch.commit.id);
      }
    }
    return { githubIssues: issues.length, gitlabIssues: glIssues.length, githubPullRequests: pulls.length, gitlabMergeRequests: glPulls.length, githubBranches: ghBranches.length, mappingsRepaired: repaired };
  }
}
