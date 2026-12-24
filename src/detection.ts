import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { gitPath } from './git';
import { t } from './l10n';
import { Stash } from './model';

const exec = promisify(execFile);
export type Target = 'prod' | 'test' | 'branch';
/** `upstream` is set for the current branch when the changes are already in the branch it pushes to. */
export type Match = { status: Target; ref: string; upstream?: string };
type Tree = Map<string, string>;

async function git(repo: string, args: string[]): Promise<string> {
  return (await exec(await gitPath(), args, { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30000, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })).stdout;
}

function parseTree(raw: string): Tree {
  const tree = new Map<string, string>();
  for (const entry of raw.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    if (tab < 0) throw new Error(t('Unexpected Git tree output'));
    tree.set(entry.slice(tab + 1), entry.slice(0, tab));
  }
  return tree;
}

async function treeAt(repo: string, ref: string): Promise<Tree> {
  return parseTree(await git(repo, ['ls-tree', '-r', '-z', '--full-tree', ref]));
}

/** Empty when Git cannot answer, for example a repository without a remote. */
async function optional(repo: string, args: string[]): Promise<string> {
  try { return (await git(repo, args)).trim(); } catch { return ''; }
}

/** The main branch of the remote, used as production when the setting is empty. */
async function defaultProduction(repo: string): Promise<string> {
  const head = await optional(repo, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  for (const ref of [head, 'origin/main', 'origin/master']) {
    if (ref && await optional(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])) return ref;
  }
  return '';
}

/** The result only depends on the three blobs, so it can be kept between refreshes. */
const merged = new Map<string, boolean>();

async function blob(repo: string, oid: string): Promise<Buffer> {
  return (await exec(await gitPath(), ['cat-file', 'blob', oid], { cwd: repo, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, timeout: 30000, windowsHide: true })).stdout;
}

/**
 * True when the branch already contains what the stash changes in a file, even if the file has other edits:
 * merging the stash into the branch version leaves it untouched. Works on temporary copies only.
 */
async function includes(repo: string, base: string | undefined, stashed: string | undefined, target: string | undefined): Promise<boolean> {
  if (stashed === target) return true;
  if (!base || !stashed || !target || base === target) return false;
  const [b, s, c] = [base, stashed, target].map(entry => entry.split(' '));
  if (!b[0].startsWith('100') || b[0] !== s[0] || b[0] !== c[0]) return false;
  const key = `${b[2]}:${s[2]}:${c[2]}`;
  const known = merged.get(key);
  if (known !== undefined) return known;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stash-status-merge-'));
  let result = false;
  try {
    const [ours, ancestor, theirs] = ['ours', 'base', 'theirs'].map(name => path.join(dir, name));
    const current = await blob(repo, c[2]);
    await fs.writeFile(ours, current);
    await fs.writeFile(ancestor, await blob(repo, b[2]));
    await fs.writeFile(theirs, await blob(repo, s[2]));
    // A conflict or a binary file makes Git exit with an error, which counts as not included.
    const output = (await exec(await gitPath(), ['merge-file', '-p', '--quiet', ours, ancestor, theirs], { cwd: dir, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, timeout: 30000, windowsHide: true })).stdout;
    result = output.equals(current);
  } catch { /* not included */ } finally { await fs.rm(dir, { recursive: true, force: true }); }
  merged.set(key, result);
  return result;
}

async function containsAll(repo: string, names: string[], base: Tree, expected: Tree, target: Tree): Promise<boolean> {
  for (const name of names) {
    if (!await includes(repo, base.get(name), expected.get(name), target.get(name))) return false;
  }
  return true;
}

export async function detect(repo: string, stashes: Stash[], productionRef: string, testRef: string): Promise<{ matches: Map<string, Match>; errors: string[] }> {
  const matches = new Map<string, Match>();
  const errors: string[] = [];
  if (!stashes.length) return { matches, errors };
  const targets: { status: Target; ref: string; tree: Tree }[] = [];
  const production = productionRef || await defaultProduction(repo);
  for (const [status, ref] of [['prod', production], ['test', testRef]] as const) {
    if (!ref) continue;
    try {
      if (ref.startsWith('-')) throw new Error(t('Invalid reference'));
      const commit = (await git(repo, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])).trim();
      if (!/^[0-9a-f]{40,64}$/i.test(commit)) throw new Error(t('Invalid reference'));
      targets.push({ status, ref, tree: await treeAt(repo, commit) });
    } catch { errors.push(status === 'prod' ? t('Cannot read the production reference: {0}', ref) : t('Cannot read the testing reference: {0}', ref)); }
  }
  // The checked out branch; a repository without commits has none.
  const head = await optional(repo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  let upstream: { ref: string; tree: Tree } | undefined;
  if (head) {
    const name = await optional(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']) || 'HEAD';
    targets.push({ status: 'branch', ref: name, tree: await treeAt(repo, head) });
    const remote = await optional(repo, ['rev-parse', '--abbrev-ref', '@{upstream}']);
    if (remote) upstream = { ref: remote, tree: await treeAt(repo, '@{upstream}') };
  }
  for (const stash of stashes) {
    try {
      const changed = (await git(repo, ['diff-tree', '-r', '--no-renames', '--name-only', '-z', `${stash.hash}^1`, stash.hash])).split('\0').filter(Boolean);
      const expected = await treeAt(repo, stash.hash);
      // Stashes created with -u/-a keep untracked files in their optional third parent.
      let third: string | undefined;
      try { third = (await git(repo, ['rev-parse', '--verify', `${stash.hash}^3`])).trim(); } catch { /* no untracked parent */ }
      if (third && /^[0-9a-f]{40,64}$/i.test(third)) {
        for (const [name, value] of await treeAt(repo, third)) {
          if (changed.includes(name) || expected.has(name)) throw new Error(t('Overlapping paths'));
          changed.push(name);
          expected.set(name, value);
        }
      }
      if (!changed.length) continue;
      const base = await treeAt(repo, `${stash.hash}^1`);
      for (const target of targets) {
        if (!await containsAll(repo, changed, base, expected, target.tree)) continue;
        const pushed = target.status === 'branch' && upstream && await containsAll(repo, changed, base, expected, upstream.tree);
        matches.set(stash.hash, { status: target.status, ref: target.ref, ...(pushed && upstream ? { upstream: upstream.ref } : {}) });
        break;
      }
    } catch { errors.push(t('Could not compare stash {0}', stash.ref)); }
  }
  return { matches, errors };
}
