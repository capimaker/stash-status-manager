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
    assert.equal(await ops.fastForward(dir, 'main'), 'diverged');
    await ops.switchBranch(dir, await branch('origin/shared'));
    assert.equal(run(dir, 'branch', '--show-current'), 'shared');
    await ops.switchBranch(dir, await branch('origin/shared'));
    await ops.createBranch(dir, 'feature/new', (await branch('origin/shared')).ref);
    assert.equal((await branch('feature/new')).upstream, undefined);
    assert.equal(await ops.isBranchName(dir, 'bad name'), false);
    assert.equal(await ops.isBranchName(dir, '-x'), false);
    await ops.switchBranch(dir, await branch('shared'));
    commit(other, 'd.txt', 'more'); run(other, 'push', '-q', 'origin', 'main:shared');
    await ops.fetchAll(dir);
    assert.equal(await ops.fastForward(dir, 'shared'), 'updated');
    assert.equal((await branch('shared')).behind, 0);
    fs.writeFileSync(path.join(dir, 'd.txt'), 'unsaved work\n');
    await assert.rejects(ops.switchBranch(dir, await branch('main')));
    assert.equal(fs.readFileSync(path.join(dir, 'd.txt'), 'utf8'), 'unsaved work\n');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('comparing branches lists what the other one changes since they split', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stash-compare-test-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const commit = (file) => { fs.writeFileSync(path.join(dir, file), file); git('add', file); git('commit', '-qm', file); };
  try {
    git('init', '-q', '-b', 'main'); git('config', 'user.name', 'T'); git('config', 'user.email', 't@t');
    commit('base'); git('switch', '-qc', 'feature'); commit('only-feature');
    git('switch', '-q', 'main'); commit('only-main');
    const { files } = await ops.compareFiles(dir, 'refs/heads/main', 'refs/heads/feature');
    assert.deepEqual(files, [{ status: 'A', path: 'only-feature' }]);
    assert.deepEqual((await ops.listCommits(dir, 'refs/heads/main..refs/heads/feature', 10)).map(c => c.subject), ['only-feature']);
    git('switch', '-q', '--orphan', 'unrelated'); commit('alone');
    assert.ok((await ops.compareFiles(dir, 'refs/heads/main', 'refs/heads/unrelated')).files.some(f => f.path === 'alone'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('merge, rebase, conflicts, delete and restore, rename, tags, push and web pages', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stash-actions-test-')));
  const remote = path.join(root, 'remote.git'), dir = path.join(root, 'work');
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (file, text) => { fs.writeFileSync(path.join(dir, file), text + '\n'); git('add', file); git('commit', '-qm', text); };
  try {
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]); execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    git('config', 'user.name', 'T'); git('config', 'user.email', 't@t'); git('remote', 'add', 'origin', remote);
    commit('a.txt', 'base'); await ops.push(dir, 'origin', 'main:main', true);
    git('switch', '-qc', 'side'); commit('a.txt', 'from side'); git('switch', '-q', 'main'); commit('a.txt', 'from main');
    const head = git('rev-parse', 'HEAD');
    for (const [kind, start] of [['merge', ops.mergeBranch], ['rebase', ops.rebaseOnto]]) {
      assert.equal(await start(dir, 'refs/heads/side'), 'conflict');
      assert.equal(await ops.inProgress(dir), kind);
      // Continuing with unresolved files just stays stopped.
      assert.equal(await ops.continueOperation(dir, kind), 'conflict');
      await ops.abortOperation(dir, kind);
      assert.equal(await ops.inProgress(dir), undefined);
      assert.equal(git('rev-parse', 'HEAD'), head);
    }
    assert.equal(await ops.rebaseOnto(dir, 'refs/heads/side'), 'conflict');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'resolved\n'); git('add', 'a.txt');
    assert.equal(await ops.continueOperation(dir, 'rebase'), 'ok');
    assert.equal(await ops.inProgress(dir), undefined);
    assert.equal(await ops.countUnpushed(dir, 'refs/heads/side', 'refs/heads/main', 'origin/main'), 1);

    git('switch', '-qc', 'lonely'); commit('b.txt', 'only here'); git('switch', '-q', 'main');
    assert.equal(await ops.commitsOnlyIn(dir, 'refs/heads/lonely'), 1);
    assert.equal(await ops.commitsOnlyIn(dir, 'refs/heads/side'), 0);
    const hash = await ops.deleteBranch(dir, 'lonely');
    await ops.restoreBranch(dir, 'lonely', hash);
    assert.equal(git('rev-parse', 'lonely'), hash);
    assert.equal(await ops.mergeBranch(dir, 'refs/heads/lonely'), 'ok');

    await ops.renameBranch(dir, 'lonely', 'renamed');
    await ops.createTag(dir, 'v1', 'refs/heads/renamed');
    assert.equal(git('tag'), 'v1');
    assert.equal(await ops.isTagName(dir, 'bad tag'), false);
    const main = (await ops.listBranches(dir)).find(b => b.name === 'main');
    assert.deepEqual([main.remoteName, main.remoteRef], ['origin', 'refs/heads/main']);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'unsaved\n');
    assert.equal(await ops.hasUncommitted(dir), true);
    assert.deepEqual(await ops.workingChanges(dir, 'refs/heads/side'), [{ status: 'M', path: 'a.txt' }, { status: 'A', path: 'b.txt' }]);

    assert.equal(ops.webPages('git@github.com:me/app.git', 'feature/x').pullRequest, 'https://github.com/me/app/compare/feature/x?expand=1');
    assert.equal(ops.webPages('https://gitlab.com/g/s/app', 'main').branch, 'https://gitlab.com/g/s/app/-/tree/main');
    assert.equal(ops.webPages('/some/folder.git', 'main'), undefined);
    assert.equal(ops.webPages('https://github.com.example.org/me/app', 'main'), undefined);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('reset keeps uncommitted work, can be undone, and commits can be reverted and cherry-picked', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stash-reset-test-')));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const file = name => fs.readFileSync(path.join(dir, name), 'utf8');
  const write = (name, text) => fs.writeFileSync(path.join(dir, name), text);
  const commit = (name, text) => { write(name, text); git('add', name); git('commit', '-qm', text); return git('rev-parse', 'HEAD'); };
  try {
    git('init', '-q', '-b', 'main'); git('config', 'user.name', 'T'); git('config', 'user.email', 't@t');
    const first = commit('a.txt', 'one'), second = commit('a.txt', 'two');
    for (const mode of ['soft', 'mixed', 'hard']) {
      const done = await ops.reset(dir, first, mode, 'safety');
      assert.equal(git('rev-parse', 'HEAD'), first);
      assert.equal(file('a.txt'), mode === 'hard' ? 'one' : 'two');
      assert.equal(await ops.undoReset(dir, 'refs/heads/main', first, done.previous, mode), true);
      assert.equal(git('rev-parse', 'HEAD'), second);
      assert.equal(git('status', '--porcelain'), '');
    }
    write('a.txt', 'unsaved'); write('keep.txt', 'untracked');
    assert.equal((await ops.reset(dir, first, 'hard', 'safety')).stashed, true);
    assert.equal(file('keep.txt'), 'untracked');
    assert.equal(git('show', 'stash@{0}:a.txt'), 'unsaved');
    git('switch', '-qc', 'elsewhere');
    assert.equal(await ops.undoReset(dir, 'refs/heads/main', first, second, 'hard'), false);
    git('switch', '-q', 'main');
    // An untracked file that the target would overwrite goes into the stash too.
    const third = commit('new.txt', 'tracked');
    git('reset', '-q', '--hard', first); write('new.txt', 'mine');
    assert.equal((await ops.reset(dir, third, 'hard', 'safety')).stashed, true);
    assert.equal(git('show', 'stash@{0}^3:new.txt'), 'mine');

    const picked = { hash: second };
    git('reset', '-q', '--hard', first);
    assert.equal(await ops.cherryPick(dir, picked), 'ok');
    assert.equal(file('a.txt'), 'two');
    assert.equal(await ops.revertCommit(dir, { hash: git('rev-parse', 'HEAD') }), 'ok');
    assert.equal(file('a.txt'), 'one');
    commit('a.txt', 'three');
    assert.equal(await ops.cherryPick(dir, picked), 'conflict');
    assert.equal(await ops.inProgress(dir), 'cherry-pick');
    await ops.abortOperation(dir, 'cherry-pick');
    assert.equal(await ops.inProgress(dir), undefined);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a branch is brought up to its upstream without switching, and only forward', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stash-update-test-')));
  const remote = path.join(root, 'remote.git'), dir = path.join(root, 'work');
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = text => { git('commit', '-q', '--allow-empty', '-m', text); return git('rev-parse', 'HEAD'); };
  try {
    execFileSync('git', ['init', '-q', '--bare', remote]); execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    git('config', 'user.name', 'T'); git('config', 'user.email', 't@t'); git('remote', 'add', 'origin', remote);
    const first = commit('one'), second = commit('two');
    git('push', '-qu', 'origin', 'main'); git('reset', '-q', '--hard', first); git('switch', '-qc', 'work');
    await ops.fetchRemote(dir, 'origin');
    assert.equal(await ops.fastForward(dir, 'main'), 'updated');
    assert.equal(git('rev-parse', 'main'), second);
    assert.equal(git('branch', '--show-current'), 'work');
    assert.equal(await ops.fastForward(dir, 'main'), 'same');
    assert.equal(await ops.fastForward(dir, 'work'), 'gone');
    git('switch', '-q', 'main'); git('reset', '-q', '--hard', first);
    assert.equal(await ops.fastForward(dir, 'main'), 'updated');
    git('reset', '-q', '--hard', first); const own = commit('mine'); git('switch', '-q', 'work');
    assert.equal(await ops.fastForward(dir, 'main'), 'diverged');
    assert.equal(git('rev-parse', 'main'), own);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('branches are grouped in folders and commits have a web page', () => {
  const show = (names, prefix) => ops.groupByFolder(names, n => n, prefix).map(e => 'item' in e ? e.label : [e.folder, e.label, e.items.length]);
  assert.deepEqual(show(['main', 'feature/a', 'fix/x', 'feature/b/c']), ['main', ['feature/', 'feature', 2], 'fix/x']);
  assert.deepEqual(show(['feature/a', 'feature/b/c'], 'feature/'), ['a', 'b/c']);
  assert.deepEqual(show(['team/web/a', 'team/web/b']), [['team/web/', 'team/web', 2]]);
  assert.deepEqual(ops.webPages('https://me@bitbucket.org/team/app.git', 'feature/x', 'abc'), {
    branch: 'https://bitbucket.org/team/app/branch/feature/x', pullRequest: 'https://bitbucket.org/team/app/pull-requests/new?source=feature%2Fx', commit: 'https://bitbucket.org/team/app/commits/abc'
  });
  assert.equal(ops.webPages('git@github.com:me/app.git', 'main', 'abc').commit, 'https://github.com/me/app/commit/abc');
});
