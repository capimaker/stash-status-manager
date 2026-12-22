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
