const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ops = require('../out/operations');

test('branches: list, commits, files, switch, create, fetch and fast-forward pull', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stash-branches-test-')));
  const remote = path.join(root, 'remote.git'), dir = path.join(root, 'work'), other = path.join(root, 'other');
  const run = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (cwd, file, message) => {
    fs.writeFileSync(path.join(cwd, file), message + '\n'); run(cwd, 'add', file);
    run(cwd, '-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-qm', message);
  };
  const branch = async (name) => (await ops.listBranches(dir)).find(b => b.name === name);
  try {
    run(root, 'init', '-q', '--bare', '-b', 'main', remote); run(root, 'clone', '-q', remote, dir);
    commit(dir, 'a.txt', 'first'); run(dir, 'push', '-qu', 'origin', 'main'); run(dir, 'remote', 'set-head', 'origin', 'main');
    run(root, 'clone', '-q', remote, other); commit(other, 'b.txt', 'from another'); run(other, 'push', '-q'); run(other, 'push', '-q', 'origin', 'main:shared');
    commit(dir, 'c.txt', 'local only');
    await ops.fetchAll(dir);
    assert.deepEqual((await ops.listBranches(dir)).map(b => b.name), ['main', 'origin/main', 'origin/shared']);
    const main = await branch('main');
    assert.deepEqual([main.current, main.upstream, main.ahead, main.behind], [true, 'origin/main', 1, 1]);
    const commits = await ops.listCommits(dir, main.ref, 10);
    assert.deepEqual(commits.map(c => c.subject), ['local only', 'first']);
    assert.deepEqual(await ops.commitFiles(dir, commits[0]), [{ status: 'A', path: 'c.txt' }]);
    assert.deepEqual(await ops.commitFiles(dir, commits[1]), [{ status: 'A', path: 'a.txt' }]);
    await assert.rejects(ops.pullCurrent(dir));
    await ops.switchBranch(dir, await branch('origin/shared'));
    assert.equal(run(dir, 'branch', '--show-current'), 'shared');
    await ops.switchBranch(dir, await branch('origin/shared'));
    await ops.createBranch(dir, 'feature/new', await branch('origin/shared'));
    assert.equal((await branch('feature/new')).upstream, undefined);
    assert.equal(await ops.isBranchName(dir, 'bad name'), false);
    assert.equal(await ops.isBranchName(dir, '-x'), false);
    await ops.switchBranch(dir, await branch('shared'));
    commit(other, 'd.txt', 'more'); run(other, 'push', '-q', 'origin', 'main:shared');
    await ops.fetchAll(dir);
    await ops.pullCurrent(dir);
    assert.equal((await branch('shared')).behind, 0);
    fs.writeFileSync(path.join(dir, 'd.txt'), 'unsaved work\n');
    await assert.rejects(ops.switchBranch(dir, await branch('main')));
    assert.equal(fs.readFileSync(path.join(dir, 'd.txt'), 'utf8'), 'unsaved work\n');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
