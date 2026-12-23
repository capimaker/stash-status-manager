const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { detect } = require('../out/detection');
const { parseStashes } = require('../out/model');

test('detección por contenido en ramas: adiciones, borrados, modificaciones y archivos sin seguimiento', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stash-detect-test-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
    fs.writeFileSync(path.join(dir, 'edit.txt'), 'original\n');
    fs.writeFileSync(path.join(dir, 'remove.txt'), 'delete me\n');
    git('add', '.'); git('commit', '-qm', 'base');
    git('branch', 'production'); git('branch', 'testing');
    fs.writeFileSync(path.join(dir, 'edit.txt'), 'modified\n');
    fs.unlinkSync(path.join(dir, 'remove.txt'));
    fs.writeFileSync(path.join(dir, 'new ñ.txt'), 'new\n');
    git('stash', 'push', '-u', '-qm', 'example');
    const stash = parseStashes(git('stash', 'list', '-z', '--format=format:%H%x00%gd%x00%cr%x00%gs'))[0];
    assert.equal((await detect(dir, [stash], 'production', 'testing')).matches.size, 0);
    git('switch', '-q', 'testing'); git('stash', 'apply', '-q', stash.hash); git('add', '-A'); git('commit', '-qm', 'apply');
    assert.equal((await detect(dir, [stash], 'production', 'testing')).matches.get(stash.hash).status, 'test');
    git('switch', '-q', 'production'); git('merge', '--ff-only', '-q', 'testing');
    assert.equal((await detect(dir, [stash], 'production', 'testing')).matches.get(stash.hash).status, 'prod');
    fs.writeFileSync(path.join(dir, 'edit.txt'), 'later change\n'); git('add', '.'); git('commit', '-qm', 'changed later');
    assert.equal((await detect(dir, [stash], 'production', '')).matches.size, 0);
    const invalid = await detect(dir, [stash], 'does-not-exist', '');
    assert.equal(invalid.matches.size, 0); assert.equal(invalid.errors.length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stash-included-test-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const write = (lines) => fs.writeFileSync(path.join(dir, 'file.txt'), lines.join('\n') + '\n');
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`);
  write(lines); git('add', '.'); git('commit', '-qm', 'base');
  write(lines.with(2, 'from the stash')); git('stash', 'push', '-qm', 'example');
  const stash = parseStashes(git('stash', 'list', '-z', '--format=format:%H%x00%gd%x00%cr%x00%gs'))[0];
  const match = async () => (await detect(dir, [stash], '', '')).matches.get(stash.hash);
  return { dir, git, write, lines, stash, match, commit: (content) => { write(content); git('commit', '-qam', 'change'); } };
}

test('the current branch counts when it includes the changes, even with other edits', async () => {
  const s = sandbox();
  try {
    assert.equal(await s.match(), undefined);
    s.commit(s.lines.with(15, 'unrelated'));
    assert.equal(await s.match(), undefined);
    s.commit(s.lines.with(2, 'from the stash').with(15, 'unrelated'));
    assert.deepEqual(await s.match(), { status: 'branch', ref: 'main' });
    s.commit(s.lines.with(2, 'rewritten later').with(15, 'unrelated'));
    assert.equal(await s.match(), undefined);
    s.commit(s.lines);
    assert.equal(await s.match(), undefined);
  } finally { fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('production is detected from the remote, and the branch says whether it is pushed', async () => {
  const s = sandbox();
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'stash-remote-test-'));
  try {
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    s.git('remote', 'add', 'origin', remote); s.git('push', '-qu', 'origin', 'main');
    s.git('switch', '-qc', 'feature'); s.commit(s.lines.with(2, 'from the stash'));
    assert.deepEqual(await s.match(), { status: 'branch', ref: 'feature' });
    s.git('push', '-qu', 'origin', 'feature');
    assert.deepEqual(await s.match(), { status: 'branch', ref: 'feature', upstream: 'origin/feature' });
    s.git('push', '-q', 'origin', 'feature:main');
    assert.deepEqual(await s.match(), { status: 'prod', ref: 'origin/main' });
    s.git('switch', '-q', 'main');
    assert.equal((await s.match()).status, 'prod');
  } finally { for (const dir of [s.dir, remote]) fs.rmSync(dir, { recursive: true, force: true }); }
});
