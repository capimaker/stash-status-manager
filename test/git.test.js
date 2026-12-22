const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseStashes, stateKey } = require('../out/model');

test('Git real: el hash identifica el stash tras crear otro y permite ver el patch', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stash-status-test-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const list = () => parseStashes(git('stash', 'list', '-z', '--format=format:%H%x00%gd%x00%cr%x00%gs'));
  try {
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    fs.writeFileSync(path.join(dir, 'file.txt'), 'original\n');
    git('add', 'file.txt');
    git('commit', '-qm', 'initial');
    fs.writeFileSync(path.join(dir, 'file.txt'), 'primero\n');
    git('stash', 'push', '-qm', 'primero | ñ');
    const first = list()[0];
    const state = { [stateKey(dir, first.hash)]: 'prod' };
    fs.writeFileSync(path.join(dir, 'file.txt'), 'segundo\n');
    git('stash', 'push', '-qm', 'segundo');
    const after = list();
    assert.equal(after.length, 2);
    assert.equal(after[1].ref, 'stash@{1}');
    assert.match(after[1].subject, /primero \| ñ/);
    assert.equal(state[stateKey(dir, after[1].hash)], 'prod');
    assert.match(git('stash', 'show', '-p', '--include-untracked', after[1].hash), /\+primero/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
