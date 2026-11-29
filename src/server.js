import { createServer } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { initialize, enqueue, claim, finish, fail, claimBranchDeletion, retryBranchDeletion, pool, withLock } from './db.js';
import { Federation } from './federation.js';
import { GitHub, GitLab } from './providers.js';

const port = Number(process.env.PORT || 8080);
const maxBody = Number(process.env.MAX_WEBHOOK_BYTES || 2_000_000);
const githubRepo = process.env.GITHUB_REPOSITORY;
const gitlabProject = process.env.GITLAB_PROJECT?.replaceAll('%2F', '/');

function secureEqual(a, b) {
  const left = Buffer.from(a || '');
  const right = Buffer.from(b || '');
  return left.length === right.length && timingSafeEqual(left, right);
}

async function bodyOf(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBody) throw Object.assign(new Error('payload too large'), { statusCode: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function reply(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
  res.end(body);
}

async function main() {
  if (!process.env.DATABASE_URL || !process.env.GITHUB_WEBHOOK_SECRET || !process.env.GITLAB_WEBHOOK_SECRET) {
    throw new Error('DATABASE_URL and both webhook secrets are required');
  }
  await initialize();
  const github = new GitHub();
  const gitlab = new GitLab();
  const defaultBranch = await github.verifyDefaultBranchPolicy();
  const project = await gitlab.projectSettings();
  if (project.builds_access_level !== 'disabled' || project.only_allow_merge_if_pipeline_succeeds || project.only_allow_merge_if_all_status_checks_passed) {
    throw new Error('GitLab CI/CD and GitLab pipeline/status-check merge gates must be disabled; GitHub Actions is the sole CI authority');
  }
  await gitlab.verifyProtectedTarget(project.default_branch);
  const federation = new Federation(github, gitlab);

  const server = createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/health/live') return reply(res, 200, { ok: true });
      if (req.method === 'GET' && req.url === '/health/ready') {
        await pool.query('SELECT 1');
        return reply(res, 200, { ok: true });
      }
      const provider = req.url === '/webhooks/github' ? 'github' : req.url === '/webhooks/gitlab' ? 'gitlab' : null;
      if (req.method !== 'POST' || !provider) return reply(res, 404, { error: 'not found' });
      const body = await bodyOf(req);
      const text = body.toString('utf8');
      if (provider === 'github') {
        const expected = `sha256=${createHmac('sha256', process.env.GITHUB_WEBHOOK_SECRET).update(body).digest('hex')}`;
        if (!secureEqual(req.headers['x-hub-signature-256'], expected)) return reply(res, 401, { error: 'invalid signature' });
      } else if (!secureEqual(req.headers['x-gitlab-token'], process.env.GITLAB_WEBHOOK_SECRET)) {
        return reply(res, 401, { error: 'invalid token' });
      }
      let payload;
      try { payload = JSON.parse(text); } catch { return reply(res, 400, { error: 'invalid JSON' }); }
      if (provider === 'github' && payload.repository?.full_name?.toLowerCase() !== githubRepo?.toLowerCase()) return reply(res, 403, { error: 'repository mismatch' });
      if (provider === 'gitlab' && gitlabProject && payload.project?.path_with_namespace !== gitlabProject) return reply(res, 403, { error: 'project mismatch' });
      const delivery = provider === 'github' ? req.headers['x-github-delivery'] : req.headers['x-gitlab-event-uuid'];
      const event = provider === 'github' ? req.headers['x-github-event'] : req.headers['x-gitlab-event'];
      if (typeof delivery !== 'string' || typeof event !== 'string') return reply(res, 400, { error: 'delivery ID and event type are required' });
      const accepted = await enqueue(provider, delivery, event, payload);
      return reply(res, accepted ? 202 : 200, { accepted, duplicate: !accepted });
    } catch (error) {
      console.error(JSON.stringify({ event: 'request_error', message: error.message }));
      if (!res.headersSent) reply(res, error.statusCode || 500, { error: error.statusCode ? error.message : 'internal error' });
    }
  });

  const concurrency = Number(process.env.WORKER_CONCURRENCY || 1);
  if (concurrency !== 1) throw new Error('WORKER_CONCURRENCY must be 1 for this single repository-pair service');
  const work = async () => {
    while (!shuttingDown) {
      try {
        const tombstone = await claimBranchDeletion();
        if (tombstone) {
          try { await withLock('repository-pair', () => federation.finalizeBranchDeletion(tombstone)); }
          catch (error) {
            await retryBranchDeletion(tombstone, error);
            console.error(JSON.stringify({ event: 'branch_deletion_retry', id: tombstone.id, message: error.message }));
          }
          continue;
        }
        const job = await claim();
        if (!job) { await new Promise(r => setTimeout(r, 500)); continue; }
        try { await withLock('repository-pair', () => federation.handle(job)); await finish(job); }
        catch (error) {
          await fail(job, error);
          console.error(JSON.stringify({ event: 'delivery_failed', provider: job.provider, delivery: job.delivery_id, message: error.message }));
        }
      } catch (error) {
        console.error(JSON.stringify({ event: 'worker_error', message: error.message }));
        await new Promise(r => setTimeout(r, 1500));
      }
    }
  };
  let shuttingDown = false;
  server.listen(port, process.env.HOST || '0.0.0.0', () => console.info(JSON.stringify({ event: 'listening', port, concurrency, defaultBranch })));
  const workers = Array.from({ length: concurrency }, () => work());
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close(() => pool.end().finally(() => process.exit(0)));
    setTimeout(() => process.exit(1), 15_000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  await Promise.all(workers);
}

main().catch(error => { console.error(error); process.exit(1); });
