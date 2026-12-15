import assert from 'node:assert/strict';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  checkRemote,
  command,
  context,
  lookup,
  pending,
  prepare,
  prepareReleasePullRequest,
  publish,
  releaseMode,
  recover,
  restore,
  stage,
  verify,
  validateReleaseCi,
} from '../scripts/release.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const repository = 'AllyMurray/comic-vine';

await test('release modes separate preparation, merged versions and recovery', () => {
  const input = { previous: '0.5.5', current: '0.5.5', hasChangesets: false };
  assert.equal(releaseMode(input), 'prepare');
  assert.equal(releaseMode({ ...input, hasChangesets: true }), 'prepare');
  assert.equal(releaseMode({ ...input, current: '0.5.6' }), 'publish');
  assert.equal(releaseMode({ ...input, current: '0.6.0' }), 'publish');
  assert.equal(releaseMode({ ...input, publishExisting: true }), 'publish');
  assert.equal(releaseMode({ ...input, recovery: '123' }), 'recover');
  assert.throws(() => releaseMode({ ...input, current: '0.5.4' }), /must increase/);
  assert.throws(
    () => releaseMode({ ...input, current: '0.5.6', hasChangesets: true }),
    /consume all pending/,
  );
  assert.throws(
    () => releaseMode({ ...input, publishExisting: true, hasChangesets: true }),
    /Consume pending/,
  );
  assert.throws(
    () => releaseMode({ ...input, recovery: '123', publishExisting: true }),
    /Choose recovery/,
  );
});

// Real Changesets, Bun packing, Git bundles, tags and bare remotes; only npm
// publication and GitHub release creation are replaced. No registry writes or
// live API credentials are used by this suite.
await test('release preparation and recovery', async (t) => {
  const temporary = mkdtempSync(join(tmpdir(), 'comic-vine-release-test-'));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const seed = join(temporary, 'seed');
  const artifactDir = join(temporary, 'candidate');
  mkdirSync(seed);
  for (const file of [
    'package.json',
    'bun.lock',
    'bunfig.toml',
    'patches',
    'scripts/release-age-scanner.mjs',
    '.gitignore',
    '.changeset/config.json',
    '.changeset/README.md',
    'CHANGELOG.md',
    'README.md',
    'lib',
  ]) {
    cpSync(join(root, file), join(seed, file), { recursive: true });
  }
  symlinkSync(join(root, 'node_modules'), join(seed, 'node_modules'), 'dir');
  // A directory-only ignore does not cover the fixture's node_modules symlink.
  writeFileSync(
    join(seed, '.gitignore'),
    `${readFileSync(join(seed, '.gitignore'), 'utf8')}\nnode_modules\n`,
  );
  const seedCtx = context(seed, artifactDir);
  const seedGit = (...args) => seedCtx.run('git', args);
  seedGit('init', '--initial-branch=main');
  seedGit('config', 'user.name', 'Release test');
  seedGit('config', 'user.email', 'release-test@example.invalid');
  seedGit('add', '.');
  seedGit('commit', '-m', 'fixture');
  const original = JSON.parse(readFileSync(join(seed, 'package.json'), 'utf8'));
  seedGit('tag', `${original.name}@${original.version}`);

  await t.test('no changesets skips versioning, including empty changesets', async () => {
    assert.equal(pending(seed), false);
    assert.equal(await prepare(seedCtx), false);
    writeFileSync(join(seed, '.changeset/empty.md'), '---\n{}\n---\n');
    seedGit('add', '.changeset');
    seedGit('commit', '-m', 'empty changeset');
    const before = seedGit('rev-parse', 'HEAD');
    assert.equal(await prepare(seedCtx), false);
    assert.equal(seedGit('rev-parse', 'HEAD'), before);
  });

  writeFileSync(
    join(seed, '.changeset/release-test.md'),
    '---\n"comic-vine-sdk": patch\n---\n\nRelease test fixture.\n',
  );
  seedGit('add', '.changeset');
  seedGit('commit', '-m', 'patch changeset');
  let candidate;
  await t.test('Changesets v3 produces a versioned tarball, commit and explicit tag', async () => {
    assert.equal(await prepare(seedCtx), true);
    candidate = stage(seedCtx, { repository, runId: '123' });
    const parts = original.version.split('.').map(Number);
    assert.equal(candidate.version, `${parts[0]}.${parts[1]}.${parts[2] + 1}`);
    assert.equal(seedGit('rev-parse', `refs/tags/${candidate.tag}`), candidate.commit);
    assert.equal(seedGit('status', '--porcelain'), '');
    const packed = JSON.parse(
      seedCtx.run('tar', ['-xOf', join(artifactDir, 'package.tgz'), 'package/package.json']),
    );
    assert.equal(packed.engines.node, '>=22.0.0');
    assert.ok(!JSON.stringify(packed).includes('catalog:'), 'Bun must resolve catalog references');
    const entries = seedCtx.run('tar', ['-tf', join(artifactDir, 'package.tgz')]);
    assert.ok(entries.includes('package/lib/index.js'));
    assert.ok(entries.includes('package/lib/index.d.ts'));
    assert.ok(!entries.includes('.env'));
  });

  await t.test(
    'automatic runtime changes use one recoverable version commit and do not repeat',
    async () => {
      const checkout = join(temporary, 'automatic');
      seedGit('clone', seed, checkout);
      symlinkSync(join(root, 'node_modules'), join(checkout, 'node_modules'), 'dir');
      cpSync(join(root, 'lib'), join(checkout, 'lib'), { recursive: true });
      const ctx = context(checkout, join(temporary, 'automatic-candidate'));
      const git = (...args) => ctx.run('git', args);
      git('config', 'user.name', 'Release test');
      git('config', 'user.email', 'release-test@example.invalid');
      const manifest = JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8'));
      manifest.dependencies.zod = `^${manifest.dependencies.zod}`;
      writeFileSync(join(checkout, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
      git('add', 'package.json');
      git('commit', '-m', 'Update runtime dependency range without a manual Changeset');
      const base = git('rev-parse', 'HEAD');
      assert.equal(pending(checkout), false);
      assert.equal(await prepare(ctx), true);
      const automatic = stage(ctx, { repository, runId: '456' });
      assert.equal(automatic.base, base, 'Recovery must retain the original triggering commit');
      assert.equal(pending(checkout), false, 'Versioning consumes the generated Changeset');
      assert.match(
        readFileSync(join(checkout, 'CHANGELOG.md'), 'utf8'),
        /Update runtime dependencies/,
      );
      assert.equal(await prepare(ctx), false, 'The new release tag becomes the baseline');
      assert.equal(git('status', '--porcelain'), '');
      writeFileSync(join(checkout, 'README.md'), 'Uncommitted work');
      await assert.rejects(prepare(ctx), /Release checkout must be clean/);
    },
  );

  let index = 0;
  function scenario({ merged = true } = {}) {
    const remote = join(temporary, `remote-${index}.git`);
    const checkout = join(temporary, `checkout-${index++}`);
    seedGit('init', '--bare', '--initial-branch=main', remote);
    seedGit('push', remote, `${merged ? candidate.commit : candidate.base}:refs/heads/main`);
    seedGit('clone', remote, checkout);
    const state = {
      published: null,
      release: null,
      mutations: [],
      failPush: false,
      failRelease: false,
    };
    const ctx = context(checkout, artifactDir, (cwd, exe, args) => {
      if (exe === 'npm' || exe === 'gh') {
        state.mutations.push([exe, ...args]);
        if (exe === 'npm') {
          assert.deepEqual(args.slice(0, 2), ['publish', join(artifactDir, 'package.tgz')]);
          assert.ok(args.includes('--provenance'));
          state.published = {
            name: candidate.name,
            version: candidate.version,
            dist: { integrity: candidate.integrity },
          };
        } else {
          if (state.failRelease) throw new Error('Simulated GitHub release failure');
          state.release = { tag_name: candidate.tag, draft: false, prerelease: false };
        }
        if (exe === 'npm' && state.afterPublish) state.afterPublish();
        return '';
      }
      if (exe === 'git' && args[0] === 'push') {
        state.mutations.push([exe, ...args]);
        assert.ok(!args.some((arg) => arg.includes(':main') || arg.includes(':refs/heads/main')));
        if (state.failPush) throw new Error('Simulated push failure');
      }
      return command(cwd, exe, args);
    });
    restore(ctx, candidate);
    const options = {
      repository,
      packageLookup: async () => state.published,
      releaseLookup: async () => state.release,
    };
    return { ctx, state, options, remote };
  }

  await t.test('success accepts the tag before publishing and leaves main unchanged', async () => {
    const { ctx, state, options } = scenario();
    await publish(ctx, options);
    assert.equal(checkRemote(ctx, candidate), false);
    assert.deepEqual(
      state.mutations.map(([exe]) => exe),
      ['git', 'npm', 'gh'],
    );
    assert.deepEqual(state.mutations[0], ['git', 'push', 'origin', `refs/tags/${candidate.tag}`]);
    assert.equal(ctx.run('git', ['rev-parse', 'origin/main']), candidate.commit);
    await publish(ctx, options);
    assert.equal(state.mutations.length, 3, 'Complete release is idempotent');
  });

  await t.test('a rejected tag push prevents npm publication and can be retried', async () => {
    const { ctx, state, options } = scenario();
    state.failPush = true;
    await assert.rejects(publish(ctx, options), /Simulated push failure/);
    assert.equal(state.published, null);
    assert.equal(checkRemote(ctx, candidate), true);
    state.failPush = false;
    await publish(ctx, options);
    assert.deepEqual(
      state.mutations.map(([exe]) => exe),
      ['git', 'git', 'npm', 'gh'],
    );
  });

  await t.test('missing GitHub release is repaired even after main advances', async () => {
    const { ctx, state, options } = scenario();
    state.failRelease = true;
    await assert.rejects(publish(ctx, options), /Simulated GitHub release failure/);
    ctx.run('git', ['config', 'user.name', 'Release test']);
    ctx.run('git', ['config', 'user.email', 'release-test@example.invalid']);
    ctx.run('git', ['commit', '--allow-empty', '-m', 'later main work']);
    command(ctx.cwd, 'git', ['push', 'origin', 'HEAD:main']);
    ctx.run('git', ['checkout', '--detach', candidate.commit]);
    state.failRelease = false;
    await publish(ctx, options);
    assert.equal(state.mutations.filter(([exe]) => exe === 'npm').length, 1);
    assert.ok(state.release);
  });

  await t.test('existing npm version with different integrity is rejected', async () => {
    const { ctx, state, options } = scenario();
    state.published = {
      name: candidate.name,
      version: candidate.version,
      dist: { integrity: 'sha512-different' },
    };
    await assert.rejects(publish(ctx, options), /differs from saved tarball/);
    assert.equal(state.mutations.length, 0);
  });

  await t.test('lookup outages cannot cause publication', async () => {
    const { ctx, state, options } = scenario();
    await assert.rejects(
      publish(ctx, {
        ...options,
        packageLookup: async () => {
          throw new Error('registry unavailable');
        },
      }),
      /registry unavailable/,
    );
    await assert.rejects(
      publish(ctx, {
        ...options,
        releaseLookup: async () => {
          throw new Error('GitHub unavailable');
        },
      }),
      /GitHub unavailable/,
    );
    assert.equal(state.mutations.length, 0);
  });

  await t.test('an unmerged release commit cannot publish or create remote tags', async () => {
    const { ctx, state, options } = scenario({ merged: false });
    await assert.rejects(publish(ctx, options), /must be merged into main/);
    assert.equal(state.mutations.length, 0);
    assert.equal(ctx.run('git', ['ls-remote', 'origin', `refs/tags/${candidate.tag}`]), '');
  });

  await t.test('main can advance after the release merge without being overwritten', async () => {
    const { ctx, state, options, remote } = scenario();
    const other = join(temporary, 'concurrent-main');
    command(seed, 'git', ['clone', remote, other]);
    command(other, 'git', ['config', 'user.name', 'Release test']);
    command(other, 'git', ['config', 'user.email', 'release-test@example.invalid']);
    command(other, 'git', ['commit', '--allow-empty', '-m', 'concurrent main work']);
    command(other, 'git', ['push', 'origin', 'main']);
    const main = command(other, 'git', ['rev-parse', 'HEAD']);
    await publish(ctx, options);
    assert.ok(ctx.run('git', ['ls-remote', 'origin', 'refs/heads/main']).startsWith(main));
    assert.ok(state.published);
  });

  await t.test('conflicting remote tag is rejected before publication', async () => {
    const { ctx, state, options, remote } = scenario();
    seedGit('push', remote, `${candidate.base}:refs/tags/${candidate.tag}`);
    await assert.rejects(publish(ctx, options), /Remote release tag conflicts/);
    assert.equal(state.mutations.length, 0);
  });

  await t.test('an ambiguous npm failure resumes from registry state', async () => {
    const { ctx, state, options } = scenario();
    state.afterPublish = () => {
      throw new Error('connection lost after upload');
    };
    await assert.rejects(publish(ctx, options), /connection lost after upload/);
    assert.equal(checkRemote(ctx, candidate), false);
    state.afterPublish = undefined;
    await publish(ctx, options);
    assert.equal(state.mutations.filter(([exe]) => exe === 'npm').length, 1);
  });

  await t.test('a concurrent main push during publication is preserved', async () => {
    const { ctx, state, options, remote } = scenario();
    state.afterPublish = () => {
      const other = join(temporary, 'racing-main');
      command(seed, 'git', ['clone', remote, other]);
      command(other, 'git', ['config', 'user.name', 'Release test']);
      command(other, 'git', ['config', 'user.email', 'release-test@example.invalid']);
      command(other, 'git', ['commit', '--allow-empty', '-m', 'main raced publication']);
      command(other, 'git', ['push', 'origin', 'main']);
    };
    await publish(ctx, options);
    assert.ok(
      ctx
        .run('git', ['ls-remote', 'origin', `refs/tags/${candidate.tag}`])
        .startsWith(candidate.commit),
    );
    assert.ok(state.published);
    assert.ok(state.release);
    assert.notEqual(checkRemote(ctx, candidate), true);
  });

  await t.test('recovery accepts only the original completed main release run', async () => {
    const { ctx } = scenario();
    ctx.run('git', ['checkout', '--detach', candidate.base]);
    let downloads = 0;
    const recoveryCtx = context(ctx.cwd, artifactDir, (cwd, exe, args) => {
      if (exe === 'gh') {
        assert.deepEqual(args, [
          'run',
          'download',
          '123',
          '--repo',
          repository,
          '--name',
          'release-candidate',
          '--dir',
          artifactDir,
        ]);
        downloads++;
        return '';
      }
      return command(cwd, exe, args);
    });
    const source = {
      path: '.github/workflows/release.yml',
      head_branch: 'main',
      head_sha: candidate.commit,
      event: 'push',
      status: 'completed',
      repository: { full_name: repository },
    };
    const fetchRun =
      (changes = {}) =>
      async () =>
        new Response(JSON.stringify({ ...source, ...changes }), { status: 200 });
    for (const changes of [
      { path: '.github/workflows/build.yml' },
      { head_branch: 'feature' },
      { event: 'pull_request' },
      { status: 'in_progress' },
      { repository: { full_name: 'other/repo' } },
    ]) {
      await assert.rejects(recover(recoveryCtx, repository, '123', {}, fetchRun(changes)));
    }
    assert.equal(downloads, 0);
    await assert.rejects(
      recover(recoveryCtx, repository, '123', {}, fetchRun({ head_sha: candidate.base })),
      /Candidate must be the merged commit/,
    );
    await recover(recoveryCtx, repository, '123', {}, fetchRun());
    assert.equal(ctx.run('git', ['rev-parse', 'HEAD']), candidate.commit);
  });

  await t.test('release preparation pushes only a branch and provides a repeatable PR link', () => {
    const { ctx, state } = scenario({ merged: false });
    const url = prepareReleasePullRequest(ctx, repository);
    assert.match(url, /compare\/main\.\.\.release\/changesets-/);
    assert.equal(prepareReleasePullRequest(ctx, repository), url);
    assert.equal(state.published, null);
    assert.equal(state.mutations.length, 1, 'An unchanged retry reuses the existing branch');
    assert.ok(
      ctx.run('git', ['ls-remote', 'origin', 'refs/heads/main']).startsWith(candidate.base),
    );
    assert.equal(ctx.run('git', ['ls-remote', 'origin', `refs/tags/${candidate.tag}`]), '');
  });

  await t.test('a squash-merged release is packed and tagged at its actual main commit', () => {
    const { ctx, remote } = scenario({ merged: false });
    prepareReleasePullRequest(ctx, repository);
    const merged = join(temporary, 'squash-merge');
    command(seed, 'git', ['clone', remote, merged]);
    command(merged, 'git', ['config', 'user.name', 'Release test']);
    command(merged, 'git', ['config', 'user.email', 'release-test@example.invalid']);
    command(merged, 'git', ['merge', '--squash', `origin/release/changesets-${candidate.base}`]);
    command(merged, 'git', ['commit', '-m', 'Merge release PR']);
    command(merged, 'git', ['push', 'origin', 'main']);
    symlinkSync(join(root, 'node_modules'), join(merged, 'node_modules'), 'dir');
    cpSync(join(root, 'lib'), join(merged, 'lib'), { recursive: true });
    const mergedCtx = context(merged, join(temporary, 'merged-candidate'));
    const saved = stage(mergedCtx, { repository, runId: '789' });
    assert.notEqual(saved.commit, candidate.commit);
    assert.equal(checkRemote(mergedCtx, saved), true);
    assert.equal(saved.commit, command(merged, 'git', ['rev-parse', 'HEAD']));
  });

  await t.test(
    'ordinary main CI must validate the exact merged commit and all required jobs',
    async () => {
      const { ctx, state, options } = scenario();
      let polls = 0;
      const run = {
        id: 1,
        head_sha: candidate.commit,
        head_branch: 'main',
        event: 'push',
        status: 'completed',
        conclusion: 'success',
      };
      const ci = context(ctx.cwd, artifactDir, (cwd, exe, args) => {
        if (exe !== 'gh') return command(cwd, exe, args);
        assert.equal(args[0], 'api', 'Publishing must not dispatch a replacement for main CI');
        if (args[1].includes('/jobs?'))
          return JSON.stringify({
            jobs: ['validate (22.x)', 'validate (24.x)', 'docs'].map((name) => ({
              name,
              head_sha: candidate.commit,
              conclusion: 'success',
            })),
          });
        polls++;
        return JSON.stringify({
          workflow_runs:
            polls === 1
              ? [{ ...run, status: 'in_progress' }]
              : [{ ...run, html_url: 'https://example.invalid/ci/2' }],
        });
      });
      await validateReleaseCi(ci, { repository, wait: async () => {}, attempts: 2 });
      assert.equal(polls, 2, 'Wait until CI for the merged commit completes');
      assert.equal(state.mutations.length, 0);
      await publish(ctx, options);
      assert.equal(state.mutations.filter(([exe]) => exe === 'npm').length, 1);
    },
  );

  await t.test(
    'failed, incomplete, wrong-commit or manually dispatched CI cannot authorize publishing',
    async () => {
      const { ctx, state } = scenario();
      for (const mode of [
        'failure',
        'missing-job',
        'wrong-commit',
        'wrong-job-commit',
        'dispatch',
        'wrong-branch',
      ]) {
        const ci = context(ctx.cwd, artifactDir, (cwd, exe, args) => {
          if (exe !== 'gh') return command(cwd, exe, args);
          if (args[1].includes('/jobs?'))
            return JSON.stringify({
              jobs: ['validate (22.x)', 'validate (24.x)', 'docs']
                .filter((name) => mode !== 'missing-job' || name === 'docs')
                .map((name) => ({
                  name,
                  head_sha: mode === 'wrong-job-commit' ? candidate.base : candidate.commit,
                  conclusion: 'success',
                })),
            });
          return JSON.stringify({
            workflow_runs: [
              {
                id: 3,
                head_sha: mode === 'wrong-commit' ? candidate.base : candidate.commit,
                head_branch: mode === 'wrong-branch' ? 'feature' : 'main',
                event: mode === 'dispatch' ? 'workflow_dispatch' : 'push',
                status: 'completed',
                conclusion: mode === 'failure' ? 'failure' : 'success',
                html_url: 'https://example.invalid/ci/3',
              },
            ],
          });
        });
        await assert.rejects(
          validateReleaseCi(ci, { repository, wait: async () => {}, attempts: 1 }),
          /Merged release CI failed|must pass|Timed out/,
        );
      }
      assert.equal(state.mutations.length, 0);
    },
  );

  await t.test('tampered recovery tarball is rejected', () => {
    const copy = join(temporary, 'tampered');
    cpSync(artifactDir, copy, { recursive: true });
    writeFileSync(join(copy, 'package.tgz'), 'not the original archive');
    assert.throws(() => verify(context(seed, copy)), /integrity mismatch/);
  });

  await t.test(
    'legacy artifacts from the publish-before-merge workflow require manual reconciliation',
    () => {
      const copy = join(temporary, 'legacy');
      cpSync(artifactDir, copy, { recursive: true });
      writeFileSync(join(copy, 'release.json'), JSON.stringify({ ...candidate, format: 1 }));
      assert.throws(() => verify(context(seed, copy)), /artifact from a merged release commit/);
    },
  );
});

await test('only HTTP 404 means a package or release is absent', async () => {
  assert.equal(
    await lookup('https://example.invalid', {}, async () => new Response('', { status: 404 })),
    null,
  );
  for (const status of [401, 403, 429, 500, 503]) {
    await assert.rejects(
      lookup('https://example.invalid', {}, async () => new Response('', { status })),
      new RegExp(`HTTP ${status}`),
    );
  }
  await assert.rejects(
    lookup('https://example.invalid', {}, async () => {
      throw new Error('network failure');
    }),
    /network failure/,
  );
});
