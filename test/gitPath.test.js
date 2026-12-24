const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { gitPath, setGitFinder } = require('../out/git');

test('uses the Git of VS Code, and another one when it does not run', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stash-git-test-'));
  const script = (name, code) => { const file = path.join(dir, name); fs.writeFileSync(file, `#!/bin/sh\nexit ${code}\n`, { mode: 0o755 }); return file; };
  try {
    const good = script('good', 0), broken = script('broken', 1);
    setGitFinder(async () => good);
    assert.equal(await gitPath(), good);
    setGitFinder(async () => broken);
    assert.equal(await gitPath(), 'git');
    setGitFinder(async () => { throw new Error('the Git extension is off'); });
    assert.equal(await gitPath(), 'git');
  } finally { setGitFinder(async () => undefined); fs.rmSync(dir, { recursive: true, force: true }); }
});
