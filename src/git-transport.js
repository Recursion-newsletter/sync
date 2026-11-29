import { execFile } from 'node:child_process';
import { mkdtemp, rm, chmod, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export async function mirrorBranch(source, destination, branch) {
  if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.includes('..') || branch.startsWith('-')) {
    throw new Error('Invalid branch name');
  }
  for (const remote of [source, destination]) {
    const url = new URL(remote.url);
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new Error('Git remotes must use HTTPS and must not contain embedded credentials');
    }
  }
  const root = await mkdtemp(join(tmpdir(), 'federation-git-'));
  try {
    const askpass = join(root, 'askpass.sh');
    await writeFile(askpass, '#!/bin/sh\ncase "$1" in *sername*) printf "%s\\n" "$FEDERATION_GIT_USERNAME" ;; *) printf "%s\\n" "$FEDERATION_GIT_PASSWORD" ;; esac\n', { mode: 0o700 });
    await chmod(askpass, 0o700);
    const env = {
      ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: askpass,
      FEDERATION_GIT_PASSWORD: await source.token, FEDERATION_GIT_USERNAME: source.username,
    };
    await exec('git', ['init', '--quiet', root], { env, timeout: 30_000, windowsHide: true });
    await exec('git', ['-C', root, 'fetch', '--no-tags', source.url, `refs/heads/${branch}`], { env, timeout: 120_000, windowsHide: true });
    env.FEDERATION_GIT_PASSWORD = await destination.token;
    env.FEDERATION_GIT_USERNAME = destination.username;
    await exec('git', ['-C', root, 'push', destination.url, `FETCH_HEAD:refs/heads/${branch}`], { env, timeout: 120_000, windowsHide: true });
  } catch (error) {
    throw new Error(`Fast-forward branch mirror failed (${branch}): ${error.stderr || error.message}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function assertRemote(remote) {
  const url = new URL(remote.url);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Git remotes must use HTTPS and contain no embedded credentials');
}
function assertBranch(branch) {
  if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.includes('..') || branch.startsWith('-')) throw new Error('Invalid branch name');
}
async function runWithRemote(remote, operation) {
  assertRemote(remote);
  const root = await mkdtemp(join(tmpdir(), 'federation-git-'));
  try {
    const askpass = join(root, 'askpass.sh');
    await writeFile(askpass, '#!/bin/sh\ncase \"$1\" in *sername*) printf \"%s\\n\" \"$FEDERATION_GIT_USERNAME\" ;; *) printf \"%s\\n\" \"$FEDERATION_GIT_PASSWORD\" ;; esac\n', { mode: 0o700 });
    await chmod(askpass, 0o700);
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: askpass, FEDERATION_GIT_USERNAME: remote.username, FEDERATION_GIT_PASSWORD: await remote.token };
    await exec('git', ['init', '--quiet', root], { env, timeout: 30000, windowsHide: true });
    return await operation(root, env);
  } catch (error) { throw new Error(error.stderr || error.message); }
  finally { await rm(root, { recursive: true, force: true }); }
}

async function remoteSha(remote, ref) {
  return runWithRemote(remote, async (_root, env) => {
    const { stdout } = await exec('git', ['ls-remote', remote.url, ref], { env, timeout: 60000, windowsHide: true });
    return stdout.trim().split(/\s+/)[0] || null;
  });
}

export async function renameRemoteBranch(remote, original, scheduled) {
  assertBranch(original); assertBranch(scheduled);
  return runWithRemote(remote, async (root, env) => {
    let sha;
    try {
      await exec('git', ['-C', root, 'fetch', '--no-tags', remote.url, `refs/heads/${original}`], { env, timeout: 120000, windowsHide: true });
      ({ stdout: sha } = await exec('git', ['-C', root, 'rev-parse', 'FETCH_HEAD'], { env, timeout: 30000, windowsHide: true }));
      sha = sha.trim();
    } catch {
      const { stdout } = await exec('git', ['ls-remote', remote.url, `refs/heads/${scheduled}`], { env, timeout: 60000, windowsHide: true });
      const existing = stdout.trim().split(/\s+/)[0];
      if (existing) return existing;
      throw new Error(`Neither original nor scheduled branch exists (${original})`);
    }
    await exec('git', ['-C', root, 'push', remote.url, `FETCH_HEAD:refs/heads/${scheduled}`], { env, timeout: 120000, windowsHide: true });
    const lease = `--force-with-lease=refs/heads/${original}:${sha}`;
    try { await exec('git', ['-C', root, 'push', lease, remote.url, `:refs/heads/${original}`], { env, timeout: 120000, windowsHide: true }); }
    catch { throw new Error('Branch changed during the rename; original was retained and the operation can retry'); }
    return sha;
  });
}

export async function deleteBranchIfUnchanged(remote, branch, expectedSha) {
  assertBranch(branch);
  return runWithRemote(remote, async (_root, env) => {
    const { stdout } = await exec('git', ['ls-remote', remote.url, `refs/heads/${branch}`], { env, timeout: 60000, windowsHide: true });
    const actual = stdout.trim().split(/\s+/)[0];
    if (!actual) return true;
    if (actual !== expectedSha) return false;
    const lease = `--force-with-lease=refs/heads/${branch}:${expectedSha}`;
    try { await exec('git', ['push', lease, remote.url, `:refs/heads/${branch}`], { env, timeout: 120000, windowsHide: true }); return true; }
    catch { return false; }
  });
}
