const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { blockedDirectory, discoverRepositories } = require('../out/discovery');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stash-discovery-')));
function repo(name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}
const opened = repo('opened');
const outside = repo('outside');
const ignored = repo('opened/build/inner');
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('the scan finds only repositories inside the open folders, skipping build folders', async () => {
  assert.deepStrictEqual(await discoverRepositories([opened], [], 5), [opened]);
});

test('adds the repositories VS Code already knows, without duplicates', async () => {
  assert.deepStrictEqual(await discoverRepositories([opened], [opened, outside, ignored], 5), [opened, ignored, outside]);
});

test('works with no folder open', async () => {
  assert.deepStrictEqual(await discoverRepositories([], [outside], 5), [outside]);
  assert.deepStrictEqual(await discoverRepositories([], [], 5), []);
});

test('a repository that belongs to another user is reported as blocked', async () => {
  const dir = repo("it's mine");
  process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1';
  try {
    const blocked = new Set();
    assert.deepEqual(await discoverRepositories([dir], [], 1, blocked), []);
    assert.deepEqual([...blocked], [dir]);
  } finally { delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER; }
  assert.equal(blockedDirectory("\tgit config --global --add safe.directory 'E:/work/app'\r\n"), 'E:/work/app');
  assert.equal(blockedDirectory('fatal: not a git repository'), undefined);
});
