const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { describe, it } = require('node:test');
require('./support/compile_cache.cjs');

const { changedReviewPaths } = require('../dist/app/pr_gate.js');
const { gitChangedPathsSync } = require('../dist/local_review_evidence.js');
const { activeLocalReviewFocusesForConfig } = require('../dist/review_focus.js');

function git(repo, args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function write(repo, path, content) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
}

function commit(repo, path, content, message) {
  write(repo, path, content);
  git(repo, ['add', path]);
  git(repo, ['commit', '-m', message]);
}

// A repository whose committed policy is tracked at .qube/aie/config.json, like a repository that commits its QUBE policy.
function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), 'aie-lane-selection-'));
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'executor@example.invalid']);
  git(repo, ['config', 'user.name', 'Executor Test']);
  commit(repo, '.qube/aie/config.json', '{ "version": 1 }\n', 'policy');
  commit(repo, 'packages/packs/vitest.config.ts', 'export default {};\n', 'base');
  git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  git(repo, ['checkout', '-b', 'feature']);
  commit(repo, 'packages/packs/vitest.config.ts', 'export default { test: {} };\n', 'pull request change');
  return repo;
}

const config = { baseRemote: 'origin', baseBranch: 'main' };

describe('review lane selection paths', () => {
  it('reads only the pull request diff, not uncommitted or staged working-tree edits', async () => {
    const repo = makeRepo();
    // A local review-host setup edits the tracked policy file and stages another file.
    write(repo, '.qube/aie/config.json', '{ "version": 1, "policy": { "reviews": { "mode": "host" } } }\n');
    write(repo, 'package.json', '{ "name": "staged" }\n');
    git(repo, ['add', 'package.json']);
    assert.deepEqual(await changedReviewPaths(config, repo), ['packages/packs/vitest.config.ts']);
  });

  it('gives the PR gate and lane publishing the same paths when the working tree has local edits', async () => {
    const repo = makeRepo();
    write(repo, '.qube/aie/config.json', '{ "version": 1, "local": true }\n');
    const gatePaths = await changedReviewPaths(config, repo);
    const publishPaths = gitChangedPathsSync(repo, 'origin/main', 'HEAD');
    assert.deepEqual(gatePaths, publishPaths);
  });

  it('counts a committed change to the QUBE policy file, which is part of the pull request', async () => {
    const repo = makeRepo();
    commit(repo, '.qube/aie/config.json', '{ "version": 2 }\n', 'policy change in the pull request');
    assert.deepEqual(await changedReviewPaths(config, repo), ['.qube/aie/config.json', 'packages/packs/vitest.config.ts']);
  });

  it('does not activate a path-matched lane from a local review-host config edit', async () => {
    const repo = makeRepo();
    write(repo, '.qube/aie/config.json', '{ "version": 1, "local": true }\n');
    const lanes = [
      { id: 'code-quality', required: 'always', match: [] },
      { id: 'security', required: 'when-matched', match: ['.qube/**', 'package.json'] },
    ];
    const reviewConfig = { reviewLanes: lanes };
    const withLocalEdit = activeLocalReviewFocusesForConfig(reviewConfig, await changedReviewPaths(config, repo));
    assert.deepEqual([...withLocalEdit], ['code-quality']);
  });
});
