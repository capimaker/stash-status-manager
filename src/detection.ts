import { execFile } from 'child_process';
import { promisify } from 'util';
import { t } from './l10n';
import { Stash } from './model';

const exec = promisify(execFile);
export type Match = { status: 'prod' | 'test'; ref: string };
type Tree = Map<string, string>;

async function git(repo: string, args: string[]): Promise<string> {
  return (await exec('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30000, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })).stdout;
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

export async function detect(repo: string, stashes: Stash[], productionRef: string, testRef: string): Promise<{ matches: Map<string, Match>; errors: string[] }> {
  const matches = new Map<string, Match>();
  const errors: string[] = [];
  if (!stashes.length || (!productionRef && !testRef)) return { matches, errors };
  const targets: { status: 'prod' | 'test'; ref: string; tree: Tree }[] = [];
  for (const [status, ref] of [['prod', productionRef], ['test', testRef]] as const) {
    if (!ref) continue;
    try {
      if (ref.startsWith('-')) throw new Error(t('Invalid reference'));
      const commit = (await git(repo, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])).trim();
      if (!/^[0-9a-f]{40,64}$/i.test(commit)) throw new Error(t('Invalid reference'));
      targets.push({ status, ref, tree: await treeAt(repo, commit) });
    } catch { errors.push(status === 'prod' ? t('Cannot read the production reference: {0}', ref) : t('Cannot read the testing reference: {0}', ref)); }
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
      for (const target of targets) {
        if (changed.every(name => expected.get(name) === target.tree.get(name))) {
          matches.set(stash.hash, { status: target.status, ref: target.ref });
          break;
        }
      }
    } catch { errors.push(t('Could not compare stash {0}', stash.ref)); }
  }
  return { matches, errors };
}
