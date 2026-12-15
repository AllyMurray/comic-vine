import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareRuntimeRelease } from './prepare-runtime-release.mjs';

const registry = 'https://registry.npmjs.org';
const artifactName = 'release-candidate';
const sha = /^[a-f0-9]{40}$/;

export function command(cwd, executable, args) {
  const env = { ...process.env };
  // Publishing must use GitHub OIDC, never an inherited registry token.
  if (executable === 'npm') delete env.NODE_AUTH_TOKEN;
  return execFileSync(executable, args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  }).trimEnd();
}

export function context(cwd, artifactDir, run = command) {
  return { cwd, artifactDir, run: (exe, args) => run(cwd, exe, args) };
}

function json(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function git(ctx, ...args) {
  return ctx.run('git', args);
}

function clean(ctx) {
  assert.equal(git(ctx, 'status', '--porcelain'), '', 'Release checkout must be clean');
}

export function pending(cwd) {
  return readdirSync(join(cwd, '.changeset')).some(
    (file) => file.endsWith('.md') && file !== 'README.md',
  );
}

export function releaseMode({ previous, current, hasChangesets, recovery, publishExisting }) {
  assert.ok(!(recovery && publishExisting), 'Choose recovery or publishing the current version');
  if (recovery) return 'recover';
  if (publishExisting) {
    assert.ok(!hasChangesets, 'Consume pending changesets in a release PR before publishing');
    return 'publish';
  }
  if (previous === current) return 'prepare';
  for (const version of [previous, current]) assert.match(version, /^\d+\.\d+\.\d+$/);
  const before = previous.split('.').map(Number);
  const after = current.split('.').map(Number);
  const changed = after.findIndex((part, index) => part !== before[index]);
  assert.ok(after[changed] > before[changed], 'Release version must increase');
  assert.ok(!hasChangesets, 'Release PR must consume all pending changesets');
  return 'publish';
}

export async function prepare(ctx) {
  clean(ctx);
  // Generate and consume the automatic Changeset in the same version commit.
  // Keeping HEAD unchanged until versioning preserves the recovery artifact's base.
  await prepareRuntimeRelease(ctx.cwd);
  if (!pending(ctx.cwd)) return false;
  const temporary = mkdtempSync(join(tmpdir(), 'comic-vine-release-plan-'));
  try {
    const plan = join(temporary, 'plan.json');
    ctx.run('bun', ['x', '--no-install', 'changeset', 'status', '--output', plan]);
    const releases = json(plan).releases.filter((release) => release.type !== 'none');
    if (releases.length === 0) return false;
    const pkg = json(join(ctx.cwd, 'package.json'));
    assert.equal(releases.length, 1, 'Only the root package may be released');
    assert.equal(releases[0].name, pkg.name);
    ctx.run('bun', ['x', '--no-install', 'changeset', 'version']);
    ctx.run('bun', ['install', '--lockfile-only', '--ignore-scripts']);
    const next = json(join(ctx.cwd, 'package.json'));
    assert.notEqual(next.version, pkg.version);
    const tag = `${next.name}@${next.version}`;
    const changed = git(ctx, 'status', '--porcelain')
      .split('\n')
      .map((line) => line.slice(3));
    assert.ok(
      changed.every(
        (file) =>
          ['package.json', 'bun.lock', 'CHANGELOG.md'].includes(file) ||
          file.startsWith('.changeset/'),
      ),
      'Versioning changed unexpected files',
    );
    git(ctx, 'add', '--', 'package.json', 'bun.lock', 'CHANGELOG.md', '.changeset');
    git(ctx, 'commit', '-m', `chore: release ${tag}`);
    git(ctx, 'tag', tag);
    return true;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export function prepareReleasePullRequest(ctx, repository) {
  clean(ctx);
  const base = git(ctx, 'rev-parse', 'HEAD^');
  const branch = `release/changesets-${base}`;
  const ref = `refs/heads/${branch}`;
  if (git(ctx, 'ls-remote', 'origin', ref)) {
    git(ctx, 'fetch', 'origin', ref);
    git(ctx, 'diff', '--exit-code', 'FETCH_HEAD', 'HEAD');
  } else {
    git(ctx, 'push', 'origin', `HEAD:${ref}`);
  }
  // Repository settings prohibit the Actions token from creating PRs. Keep the
  // version change on a branch and let a maintainer open the normal PR form.
  return `https://github.com/${repository}/compare/main...${branch}?quick_pull=1`;
}

function integrity(file) {
  return `sha512-${createHash('sha512').update(readFileSync(file)).digest('base64')}`;
}

export function stage(ctx, { repository, runId }) {
  clean(ctx);
  const pkg = json(join(ctx.cwd, 'package.json'));
  const tag = `${pkg.name}@${pkg.version}`;
  const commit = git(ctx, 'rev-parse', 'HEAD');
  const base = git(ctx, 'rev-parse', 'HEAD^');
  if (!git(ctx, 'tag', '--list', tag)) git(ctx, 'tag', tag);
  assert.equal(git(ctx, 'rev-parse', `refs/tags/${tag}`), commit);
  mkdirSync(ctx.artifactDir, { recursive: true });
  const tarball = join(ctx.artifactDir, 'package.tgz');
  ctx.run('bun', ['pm', 'pack', '--filename', tarball]);
  git(
    ctx,
    'bundle',
    'create',
    join(ctx.artifactDir, 'release.bundle'),
    `refs/tags/${tag}`,
    `^${base}`,
  );
  const candidate = {
    format: 2,
    repository,
    runId,
    name: pkg.name,
    version: pkg.version,
    tag,
    base,
    commit,
    integrity: integrity(tarball),
  };
  writeFileSync(join(ctx.artifactDir, 'release.json'), `${JSON.stringify(candidate, null, 2)}\n`);
  verify(ctx);
  return candidate;
}

export function verify(ctx) {
  const candidate = json(join(ctx.artifactDir, 'release.json'));
  assert.equal(candidate.format, 2, 'Recovery requires an artifact from a merged release commit');
  assert.equal(candidate.name, 'comic-vine-sdk');
  assert.match(candidate.version, /^\d+\.\d+\.\d+$/, 'Only stable releases are supported');
  assert.equal(candidate.tag, `${candidate.name}@${candidate.version}`);
  assert.match(candidate.base, sha);
  assert.match(candidate.commit, sha);
  const tarball = join(ctx.artifactDir, 'package.tgz');
  assert.equal(integrity(tarball), candidate.integrity, 'Release tarball integrity mismatch');
  const packed = JSON.parse(ctx.run('tar', ['-xOf', tarball, 'package/package.json']));
  assert.equal(packed.name, candidate.name);
  assert.equal(packed.version, candidate.version);
  const committed = JSON.parse(git(ctx, 'show', `${candidate.commit}:package.json`));
  assert.equal(packed.engines.node, committed.engines.node);
  assert.equal(committed.version, candidate.version);
  assert.equal(git(ctx, 'rev-parse', `${candidate.commit}^`), candidate.base);
  assert.equal(
    git(ctx, 'rev-parse', `refs/tags/${candidate.tag}`),
    candidate.commit,
    'Release tag conflicts with candidate',
  );
  return candidate;
}

// A 404 is the only response that means "absent". Auth/network/server failures
// must stop the release, not accidentally turn into a publish/create attempt.
export async function lookup(url, headers = {}, fetcher = fetch) {
  const response = await fetcher(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Release lookup failed: HTTP ${response.status} from ${url}`);
  return response.json();
}

export function restore(ctx, candidate) {
  clean(ctx);
  assert.match(candidate.commit, sha);
  assert.match(candidate.base, sha);
  assert.match(candidate.tag, /^comic-vine-sdk@\d+\.\d+\.\d+$/);
  const bundle = join(ctx.artifactDir, 'release.bundle');
  git(ctx, 'bundle', 'verify', bundle);
  assert.equal(
    git(ctx, 'bundle', 'list-heads', bundle),
    `${candidate.commit} refs/tags/${candidate.tag}`,
  );
  // No force: an existing, conflicting release tag is an error.
  git(ctx, 'fetch', bundle, `refs/tags/${candidate.tag}:refs/tags/${candidate.tag}`);
  verify(ctx);
  git(ctx, 'checkout', '--detach', candidate.commit);
}

export async function recover(ctx, repository, runId, githubHeaders, fetcher = fetch) {
  assert.match(runId, /^\d+$/, 'Recovery requires the original release run ID');
  const source = await lookup(
    `https://api.github.com/repos/${repository}/actions/runs/${runId}`,
    githubHeaders,
    fetcher,
  );
  assert.ok(source, 'Release run not found');
  assert.equal(source.path, '.github/workflows/release.yml');
  assert.equal(source.head_branch, 'main');
  assert.ok(['push', 'workflow_dispatch'].includes(source.event));
  assert.equal(source.status, 'completed', 'Wait for the original release run to finish');
  assert.equal(source.repository.full_name, repository);
  ctx.run('gh', [
    'run',
    'download',
    runId,
    '--repo',
    repository,
    '--name',
    artifactName,
    '--dir',
    ctx.artifactDir,
  ]);
  const candidate = json(join(ctx.artifactDir, 'release.json'));
  assert.equal(candidate.repository, repository);
  assert.equal(candidate.runId, runId);
  assert.equal(
    candidate.commit,
    source.head_sha,
    'Candidate must be the merged commit checked out by the release run',
  );
  restore(ctx, candidate);
}

export function checkRemote(ctx, candidate) {
  git(ctx, 'fetch', 'origin', 'main');
  const main = git(ctx, 'rev-parse', 'FETCH_HEAD');
  try {
    git(ctx, 'merge-base', '--is-ancestor', candidate.commit, main);
  } catch {
    throw new Error('Release commit must be merged into main before publishing');
  }
  const tags = git(
    ctx,
    'ls-remote',
    'origin',
    `refs/tags/${candidate.tag}`,
    `refs/tags/${candidate.tag}^{}`,
  );
  const tagLines = tags ? tags.split('\n') : [];
  const remoteTag = tagLines.find((line) => line.endsWith('^{}')) ?? tagLines[0];
  if (remoteTag)
    assert.equal(
      remoteTag.split(/\s/)[0],
      candidate.commit,
      'Remote release tag conflicts with candidate',
    );
  return !remoteTag;
}

// Wait for ordinary CI on the merged commit. Dispatching CI on a temporary
// branch cannot replace the protected-branch merge process.
export async function validateReleaseCi(ctx, { repository, wait = delay, attempts = 80 }) {
  clean(ctx);
  const candidate = verify(ctx);
  assert.equal(candidate.repository, repository);
  assert.equal(git(ctx, 'rev-parse', 'HEAD'), candidate.commit);
  checkRemote(ctx, candidate);
  const endpoint = `repos/${repository}/actions/workflows/build.yml/runs?head_sha=${candidate.commit}&event=push&per_page=100`;
  const runs = () => JSON.parse(ctx.run('gh', ['api', endpoint])).workflow_runs;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const run = runs().find(
      (item) =>
        item.head_sha === candidate.commit && item.head_branch === 'main' && item.event === 'push',
    );
    if (run?.status === 'completed') {
      assert.equal(run.conclusion, 'success', `Merged release CI failed: ${run.html_url}`);
      const { jobs } = JSON.parse(
        ctx.run('gh', ['api', `repos/${repository}/actions/runs/${run.id}/jobs?per_page=100`]),
      );
      for (const name of ['validate (22.x)', 'validate (24.x)', 'docs']) {
        assert.ok(
          jobs.some(
            (job) =>
              job.name === name &&
              job.head_sha === candidate.commit &&
              job.conclusion === 'success',
          ),
          `Merged release CI must pass ${name}`,
        );
      }
      console.log(`Merged release CI passed: ${run.html_url}`);
      return;
    }
    await wait(15_000);
  }
  throw new Error(
    'Timed out waiting for merged release CI; nothing was published. Retry recovery with the original run ID.',
  );
}

export async function publish(ctx, { repository, packageLookup, releaseLookup }) {
  clean(ctx);
  const candidate = verify(ctx);
  assert.equal(candidate.repository, repository);
  assert.equal(git(ctx, 'rev-parse', 'HEAD'), candidate.commit);
  const needsTag = checkRemote(ctx, candidate);
  const published = await packageLookup(candidate);
  const release = await releaseLookup(candidate);
  if (release) {
    assert.equal(release.tag_name, candidate.tag);
    assert.equal(release.draft, false, 'Existing GitHub release is still a draft');
    assert.equal(release.prerelease, false);
    assert.ok(published, 'GitHub release exists but npm version is missing; inspect manually');
  }
  if (published) {
    assert.equal(published.name, candidate.name);
    assert.equal(published.version, candidate.version);
    assert.equal(
      published.dist?.integrity,
      candidate.integrity,
      'Published npm version differs from saved tarball; refusing to reuse version',
    );
    console.log(`${candidate.tag} already published with matching integrity`);
  }
  // Main already contains the release commit. Accept the tag before publishing
  // so a rejected Git push cannot leave npm ahead of the repository.
  if (needsTag) git(ctx, 'push', 'origin', `refs/tags/${candidate.tag}`);
  if (!published) {
    ctx.run('npm', [
      'publish',
      join(ctx.artifactDir, 'package.tgz'),
      '--registry',
      registry,
      '--provenance',
      '--access',
      'public',
    ]);
  }
  if (!release)
    ctx.run('gh', [
      'release',
      'create',
      candidate.tag,
      '--repo',
      repository,
      '--verify-tag',
      '--title',
      candidate.tag,
      '--generate-notes',
    ]);
}

function active(value) {
  if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `RELEASE_ACTIVE=${value}\n`);
  console.log(value ? 'Release candidate ready' : 'No publishing changesets; skipping release');
}

async function main() {
  const operation = process.argv[2];
  const ctx = context(process.cwd(), resolve(process.env.RELEASE_DIR ?? '.tmp/release-candidate'));
  const repository = process.env.GITHUB_REPOSITORY;
  const githubHeaders = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${process.env.GH_TOKEN}`,
  };
  switch (operation) {
    case 'mode': {
      const current = json(join(ctx.cwd, 'package.json')).version;
      const before = process.env.BEFORE_SHA;
      const previous =
        before && !/^0+$/.test(before)
          ? JSON.parse(git(ctx, 'show', `${before}:package.json`)).version
          : current;
      const mode = releaseMode({
        previous,
        current,
        hasChangesets: pending(ctx.cwd),
        recovery: process.env.RECOVERY_RUN_ID,
        publishExisting: process.env.PUBLISH_EXISTING === 'true',
      });
      if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `RELEASE_MODE=${mode}\n`);
      active(mode !== 'prepare');
      console.log(`Release mode: ${mode}`);
      break;
    }
    case 'pending': {
      const value = pending(ctx.cwd);
      if (process.env.GITHUB_OUTPUT)
        appendFileSync(process.env.GITHUB_OUTPUT, `has_changesets=${value}\n`);
      console.log(`Pending changesets: ${value}`);
      break;
    }
    case 'prepare':
      active(await prepare(ctx));
      break;
    case 'stage':
      if (process.env.GITHUB_SHA)
        assert.equal(
          git(ctx, 'rev-parse', process.env.RELEASE_MODE === 'prepare' ? 'HEAD^' : 'HEAD'),
          process.env.GITHUB_SHA,
        );
      stage(ctx, { repository, runId: process.env.GITHUB_RUN_ID });
      break;
    case 'prepare-pr': {
      assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
      const url = prepareReleasePullRequest(ctx, repository);
      console.log(`Open and merge the release PR after CI passes: ${url}`);
      if (process.env.GITHUB_STEP_SUMMARY)
        appendFileSync(
          process.env.GITHUB_STEP_SUMMARY,
          `[Open the release pull request](${url}). Merge it after CI passes to publish to npm.\n`,
        );
      break;
    }
    case 'recover':
      await recover(ctx, repository, process.env.RECOVERY_RUN_ID, githubHeaders);
      active(true);
      break;
    case 'validate-ci':
      assert.equal(process.env.GITHUB_ACTIONS, 'true');
      assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
      await validateReleaseCi(ctx, { repository });
      break;
    case 'publish':
      assert.equal(
        process.env.GITHUB_ACTIONS,
        'true',
        'Publishing is only allowed in GitHub Actions',
      );
      assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
      assert.ok(existsSync(join(ctx.artifactDir, 'release.bundle')));
      await publish(ctx, {
        repository,
        packageLookup: (candidate) => lookup(`${registry}/${candidate.name}/${candidate.version}`),
        releaseLookup: (candidate) =>
          lookup(
            `https://api.github.com/repos/${repository}/releases/tags/${encodeURIComponent(candidate.tag)}`,
            githubHeaders,
          ),
      });
      break;
    default:
      throw new Error(
        'Use mode, pending, prepare, prepare-pr, stage, recover, validate-ci, or publish',
      );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
