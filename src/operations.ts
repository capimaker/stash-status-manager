import { execFile } from 'child_process';
import { existsSync, promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { t } from './l10n';
import { Stash } from './model';

export type StashFile = { path: string; oldPath?: string; status: 'A' | 'M' | 'D' | 'R' | 'U' };
export type ApplyResult = 'ok' | 'conflict';
export type CreateMode = 'all' | 'tracked' | 'staged' | 'keepIndex';

class GitError extends Error {
  constructor(message: string, readonly output: string) { super(message); }
}

type Extra = { input?: string | Buffer; env?: Record<string, string> };

function run(repo: string, args: string[], timeout: number, extra: Extra = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // Error messages are matched below, so Git must answer in English.
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'en_US.UTF-8', LANG: 'en_US.UTF-8', LANGUAGE: 'en', ...extra.env };
    const child = execFile('git', args, { cwd: repo, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout, windowsHide: true, env }, (error, stdout, stderr) => {
      if (!error) { resolve(stdout); return; }
      const err = stderr.toString('utf8').trim();
      reject(new GitError(err || error.message, `${stdout.toString('utf8')}\n${err}`));
    });
    // Git may exit before reading everything; its exit code already reports the failure.
    child.stdin?.on('error', () => {});
    child.stdin?.end(extra.input);
  });
}
async function read(repo: string, args: string[]): Promise<string> { return (await run(repo, args, 30000)).toString('utf8'); }
// No timeout: killing Git halfway through a write could leave the working tree half updated.
async function write(repo: string, args: string[], extra?: Extra): Promise<string> { return (await run(repo, args, 0, extra)).toString('utf8'); }

export function parseNameStatus(raw: string): StashFile[] {
  const fields = raw.split('\0');
  const files: StashFile[] = [];
  for (let i = 0; i < fields.length && fields[i];) {
    const code = fields[i++][0];
    if (code === 'R' || code === 'C') {
      const oldPath = fields[i++];
      files.push(code === 'R' ? { status: 'R', oldPath, path: fields[i++] } : { status: 'A', path: fields[i++] });
    } else files.push({ status: code === 'A' || code === 'D' ? code : 'M', path: fields[i++] });
  }
  return files;
}

export async function listFiles(repo: string, hash: string): Promise<StashFile[]> {
  const files = parseNameStatus(await read(repo, ['diff-tree', '-r', '-M', '--name-status', '-z', `${hash}^1`, hash]));
  const parents = (await read(repo, ['rev-list', '--parents', '-n', '1', hash])).trim().split(' ');
  if (parents.length > 3) {
    const untracked = await read(repo, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', parents[3]]);
    for (const name of untracked.split('\0')) if (name) files.push({ status: 'U', path: name });
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

export function contentAt(repo: string, ref: string, file: string): Promise<Buffer> {
  return run(repo, ['cat-file', 'blob', `${ref}:${file}`], 30000);
}

/** Positions shift whenever a stash is added or removed, so look the hash up right before using one. */
async function currentRef(repo: string, stash: Stash): Promise<string> {
  const fields = (await read(repo, ['stash', 'list', '-z', '--format=format:%H%x00%gd'])).split('\0');
  const refs: string[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) if (fields[i] === stash.hash) refs.push(fields[i + 1]);
  if (!refs.length) throw new Error(t('The stash no longer exists. Refresh the view.'));
  return refs.includes(stash.ref) ? stash.ref : refs[0];
}

async function restore(repo: string, action: 'apply' | 'pop', target: string): Promise<ApplyResult> {
  try {
    try { await write(repo, ['stash', action, '--index', target]); }
    catch (error) {
      if (!(error instanceof GitError) || !/without --index/i.test(error.output)) throw error;
      await write(repo, ['stash', action, target]);
    }
    return 'ok';
  } catch (error) {
    if (error instanceof GitError && /^CONFLICT /m.test(error.output)) return 'conflict';
    throw error;
  }
}
export function apply(repo: string, stash: Stash): Promise<ApplyResult> { return restore(repo, 'apply', stash.hash); }
export async function pop(repo: string, stash: Stash): Promise<ApplyResult> { return restore(repo, 'pop', await currentRef(repo, stash)); }

export async function drop(repo: string, stash: Stash): Promise<void> {
  await write(repo, ['stash', 'drop', await currentRef(repo, stash)]);
}
export async function store(repo: string, hash: string, subject: string): Promise<void> {
  await write(repo, ['stash', 'store', '-m', subject, hash]);
}

export function splitSubject(subject: string): { prefix: string; text: string } {
  const found = /^(?:WIP on|On) (\(no branch\)|[^:]+): /.exec(subject);
  return found ? { prefix: `On ${found[1]}: `, text: subject.slice(found[0].length) } : { prefix: '', text: subject };
}
/** Git cannot rename a stash: the same commit is stored again, which moves it to the top of the list. */
export async function rename(repo: string, stash: Stash, text: string): Promise<void> {
  await drop(repo, stash);
  try { await store(repo, stash.hash, splitSubject(stash.subject).prefix + text); }
  catch (error) {
    try { await store(repo, stash.hash, stash.subject); }
    catch { throw new Error(t('The stash left the list and could not be stored again. Recover it with: git stash store {0}', stash.hash)); }
    throw error;
  }
}

// --literal-pathspecs would also reach the cleanup Git runs internally and leave untracked files behind.
function literal(file: string): string { return `:(literal)${file}`; }
async function top(repo: string): Promise<string> {
  try { return (await read(repo, ['rev-parse', '--verify', '--quiet', 'refs/stash'])).trim(); } catch { return ''; }
}
/** Returns false when there was nothing to stash. */
export async function create(repo: string, text: string, mode: CreateMode, files: string[] = []): Promise<boolean> {
  if (mode === 'staged') return createStaged(repo, text, files);
  const before = await top(repo);
  const args = ['stash', 'push'];
  if (mode === 'all') args.push('--include-untracked');
  if (mode === 'keepIndex') args.push('--keep-index');
  if (text) args.push('-m', text);
  if (files.length) await write(repo, [...args, ...fromStdin], { input: (await preparePaths(repo, files)).join('\0') });
  else await write(repo, args);
  return await top(repo) !== before;
}
const fromStdin = ['--pathspec-from-file=-', '--pathspec-file-nul'];

/**
 * Stashes what is staged, for some files or all of them. `git stash push --staged` is not used because it saves every
 * staged file even when given paths, and leaves the stash half done if a file also has unstaged changes nearby.
 */
async function createStaged(repo: string, text: string, files: string[]): Promise<boolean> {
  const head = (await read(repo, ['rev-parse', '--verify', 'HEAD'])).trim();
  const wanted = new Set(files);
  for (const file of parseNameStatus(await read(repo, ['diff-index', '--cached', '-M', '--name-status', '-z', head]))) if (file.oldPath && wanted.has(file.path)) wanted.add(file.oldPath);
  const raw = (await read(repo, ['diff-index', '--cached', '--raw', '--no-abbrev', '--no-renames', '-z', head])).split('\0');
  const paths: string[] = [];
  let entries = '';
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [, mode, , hash, status] = raw[i].split(' ');
    const name = raw[i + 1];
    if (files.length && !wanted.has(name)) continue;
    if (status === 'U') throw new Error(t('There are unresolved conflicts.'));
    paths.push(name);
    entries += `${status === 'D' ? '0' : mode} ${hash}\t${name}\0`;
  }
  if (!paths.length) return false;

  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'stash-status-'));
  let tree: string;
  try {
    const env = { GIT_INDEX_FILE: path.join(temp, 'index') };
    await write(repo, ['read-tree', head], { env });
    await write(repo, ['update-index', '-z', '--index-info'], { env, input: entries });
    tree = (await write(repo, ['write-tree'], { env })).trim();
  } finally { await fs.rm(temp, { recursive: true, force: true }); }

  const patch = await run(repo, ['diff-tree', '-p', '-U3', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', head, tree], 0);
  const undo = ['apply', '-R', '--whitespace=nowarn'];
  try { await write(repo, [...undo, '--check', '-'], { input: patch }); }
  catch (error) { throw new Error(t('A file also has unstaged changes that overlap the staged ones. Stage them too, or stash all its changes. Nothing was modified.\n{0}', error instanceof Error ? error.message : String(error))); }

  let branch = '(no branch)';
  try { branch = (await read(repo, ['symbolic-ref', '--short', '-q', 'HEAD'])).trim(); } catch { /* detached HEAD */ }
  const base = `${branch}: ${(await read(repo, ['log', '-1', '--no-show-signature', '--format=%h %s', head])).trim()}`;
  const subject = text ? `On ${branch}: ${text}` : `WIP on ${base}`;
  const env = await identity(repo);
  const index = (await write(repo, ['commit-tree', tree, '-p', head], { env, input: `index on ${base}\n` })).trim();
  const stash = (await write(repo, ['commit-tree', tree, '-p', head, '-p', index], { env, input: `${subject}\n` })).trim();
  await store(repo, stash, subject);
  await write(repo, [...undo, '-'], { input: patch });
  await write(repo, ['reset', '-q', ...fromStdin], { input: paths.map(literal).join('\0') });
  return true;
}
/** Like `git stash`, works even when the user has not configured a name and email. */
async function identity(repo: string): Promise<Record<string, string>> {
  try { await read(repo, ['var', 'GIT_COMMITTER_IDENT']); await read(repo, ['var', 'GIT_AUTHOR_IDENT']); return {}; }
  catch { return { GIT_AUTHOR_NAME: 'git stash', GIT_AUTHOR_EMAIL: 'git@stash', GIT_COMMITTER_NAME: 'git stash', GIT_COMMITTER_EMAIL: 'git@stash' }; }
}

/** Adds the old names of renamed files, and unstages deletions because Git refuses to stash paths missing from its index. */
async function preparePaths(repo: string, files: string[]): Promise<string[]> {
  const result = new Set(files);
  const missing: string[] = [];
  const fields = (await read(repo, ['status', '--porcelain=v1', '-z'])).split('\0');
  for (let i = 0; i < fields.length; i++) {
    const code = fields[i].slice(0, 2), name = fields[i].slice(3);
    const source = /[RC]/.test(code) ? fields[++i] : undefined;
    if (!result.has(name)) continue;
    if (code[0] === 'D') missing.push(name);
    if (source && code.includes('R')) { result.add(source); missing.push(source); }
  }
  if (missing.length) await write(repo, ['reset', '-q', ...fromStdin], { input: missing.map(literal).join('\0') });
  return [...result].map(literal);
}

export async function restoreFile(repo: string, hash: string, file: StashFile): Promise<void> {
  await write(repo, ['--literal-pathspecs', 'restore', `--source=${file.status === 'U' ? `${hash}^3` : hash}`, '--worktree', '--', file.path]);
}

/** Finds the repository of a file that may already have been deleted, along with its path inside it. */
export async function locate(file: string): Promise<{ repo: string; path: string }> {
  let dir = path.dirname(file);
  while (!existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  const [repo, prefix] = (await read(dir, ['rev-parse', '--show-toplevel', '--show-prefix'])).split(/\r?\n/);
  return { repo: path.resolve(repo), path: prefix + path.relative(dir, file).split(path.sep).join('/') };
}
export async function locateAll(files: string[]): Promise<{ repo: string; path: string }[]> {
  const folders = new Map<string, Promise<{ repo: string; path: string }>>();
  return Promise.all(files.map(async file => {
    const folder = path.dirname(file);
    let first = folders.get(folder);
    if (!first) { first = locate(file); folders.set(folder, first); }
    const found = await first;
    return { repo: found.repo, path: path.posix.join(path.posix.dirname(found.path), path.basename(file)) };
  }));
}
