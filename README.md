Note: this was made with AI, with my assistance in design and product desisions. I made this because I needed the features it provides. I do not pretend it is tested beyond my daily uses, not do I pretend any regular maintenance, however I intend to try to respond to any Issues or PRs.

---

# GitHub ↔ GitLab federation

Node.js service for mirroring one GitHub repository and one GitLab project. Either platform can be the team's working interface: branches, issues, comments, PRs/MRs, and review approvals flow through signed webhooks. GitHub Actions is the only CI system. GitHub is the merge authority; `/merge` always checks and merges the mapped GitHub PR, including when requested from a GitLab comment.

## Architecture

```mermaid
flowchart LR
  GH[GitHub repo + Actions] -->|HMAC webhook| API[Node API]
  GL[GitLab project] -->|secret-token webhook| API
  API --> DB[(MySQL inbox, mappings, audit)]
  PG --> W[Locked retry worker]
  W --> GH
  W --> GL
  W --> GIT[Fast-forward-only Git transport]
  GIT --> GH
  GIT --> GL
  U[Comment /merge or /resync] --> API
```

Webhook delivery IDs are unique in MySQL. A pair-wide named lock serializes processing across service replicas. Mirrored descriptions/comments carry stable federation markers; existing objects are found by mapping or marker before creation. Provider writes are retried with bounded exponential backoff and exhausted deliveries enter `dead` state. Git branches are pushed with ordinary non-force Git pushes, preserving commit IDs and authorship. Divergent histories fail and require a human to reconcile them. When a branch is deleted, its counterpart is renamed to `deletion-scheduled-{branch}-{dateToDelete}` and held for 72 hours. After that window, the worker deletes the scheduled branch on both hosts only if its commit still matches the commit recorded at scheduling time; changed or protected branches are preserved for review.

`/merge` checks the requesting user's GitHub write permission (GitLab actors require an explicit user ID → GitHub login mapping), reads approvals on both hosts, verifies the current head's required GitHub Actions checks and the federation approval check, re-reads the head SHA, and asks GitHub to merge that SHA. GitHub branch protection is the final gate. An App-owned required check named `Federation Approval` makes GitLab approvals usable without impersonating the approver. Native required review count must therefore be zero; the service enforces `REQUIRED_APPROVALS` across either platform. `/resync` repairs missing object mappings and missing or fast-forwardable branch refs. It does not overwrite an already mapped issue or PR during a resync, to avoid silently choosing a winner when both sides have diverged.

## Data model

- `deliveries`: durable webhook inbox and work queue, keyed by `(provider, delivery_id)`, with retry state, attempt count, lease, and last error.
- `object_mappings`: stable equivalent-object identifiers and URLs for branch, issue, comment, and PR/MR kinds, with last source revision.
- `branch_tombstones`: idempotent delayed branch deletion records, including both names, expected commit, due time, retry lease, and terminal outcome.
- `audit_log`: actor, command, object reference, and outcome for `/merge` and `/resync`.

The integration actor is the native author on the destination. The original author's platform, username, URL, and timestamp are retained in a visible footer. The service never impersonates an author. GitLab user IDs need an explicit mapping to GitHub logins for merge authorization.

## Production prerequisites

1. Create a GitHub App installed on the single repository. Grant repository metadata read, contents read/write, issues read/write, pull requests read/write, checks read/write, and administration read. Configure its ID, installation ID, and private key in the secret manager. The service mints short-lived installation tokens itself. Configure the required-check provider for GitHub Actions (App ID `15368`) and make `Federation Approval` a required check from this GitHub App. Set native required approving reviews to zero, disable review bypasses, and keep required Actions checks enabled. Do not allow administrators or other bypass actors to bypass these requirements.
2. Set GitHub branch rules on every PR target branch: require a PR, required GitHub Actions checks, and the required App-owned `Federation Approval` check. Keep the App check's app ID pinned to this App. The service startup verifies these settings on the default branch; `/merge` checks the actual target branch.
3. Use a GitLab project access token for API calls and Git HTTPS pushes. Disable GitLab CI/CD (`builds_access_level=disabled`). Protect every MR target branch so `allowed_to_merge` and `allowed_to_push` grant access only to the dedicated federation service account (no role or group access). The service verifies this policy on the default branch at startup and on each MR target. This needs GitLab branch protection that can restrict access by user ID; set `GITLAB_SYNC_USER_ID` to the project access token's bot user ID.
4. Add webhooks for GitHub `push`, `issues`, `issue_comment`, `pull_request`, `pull_request_review`, and `pull_request_review_comment`; add GitLab Push, Issue, Merge Request, Note, and Approval events. Set distinct random secrets. Deliver through HTTPS. Restrict inbound routes at the edge to the intended provider webhook source ranges where practical.
5. Use Hostinger MySQL or a compatible MySQL 8 database. Keep backups enabled and monitor `dead` deliveries, database pool exhaustion, API throttling, and service health. MySQL named locks serialize work for each linked repository pair.

## Configuration and run

Copy `.env.example` into your secret manager and set every value. Use unencoded `group/project` for `GITLAB_PROJECT`; the API encodes it. `GITHUB_PRIVATE_KEY` accepts PEM newlines or literal `\\n`. Override Git clone URLs for Enterprise or self-managed hosts. Do not put credentials in clone URLs. The service requires Node.js 22+ and MySQL 8 or compatible.

```sh
npm install --omit=dev
npm start
```

Build a portable container with `docker build -t githl-federation .` and run it with the same environment values. Hostinger runs the app on its managed Node.js platform; the container image is for Docker-capable hosts.

Routes: `GET /health/live`, `GET /health/ready`, `POST /webhooks/github`, `POST /webhooks/gitlab`. There is no public command endpoint; users issue commands as comments, which preserves the platform actor identity.

Before deployment, the provider tokens, webhook endpoints, GitLab account mapping, GitHub App check permission, Actions-only rules, and protected-branch policies must be provisioned in the connected repositories. The worker fails closed at startup if key merge or CI protections are missing. Divergent branches and GitLab merges performed outside `/merge` are reported as errors; they are not silently propagated.
