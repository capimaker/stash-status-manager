import { execFile } from 'child_process';
import { promisify } from 'util';
import { t } from './l10n';

const exec = promisify(execFile);
type Finder = () => Promise<string | undefined>;

let finder: Finder = async () => undefined;
let found: Promise<string> | undefined;

/** The Git that VS Code already uses, when it has one. */
export function setGitFinder(next: Finder): void { finder = next; found = undefined; }

/** The Git to run. A failure is not remembered, so installing Git is enough to recover. */
export function gitPath(): Promise<string> {
  if (!found) {
    const search = findGit();
    found = search;
    search.catch(() => { if (found === search) found = undefined; });
  }
  return found;
}

// The first Git on the PATH may not run at all: on a Mac with Apple silicon it can be one
// left over from an Intel Mac, which fails with "Unknown system error -86".
async function findGit(): Promise<string> {
  const first = await finder().catch(() => undefined);
  let failure: unknown;
  for (const candidate of new Set([...(first ? [first] : []), 'git'])) {
    try { await runs(candidate); return candidate; } catch (error) { failure = error; }
  }
  if (process.platform === 'darwin') {
    for (const candidate of ['/opt/homebrew/bin/git', '/usr/local/bin/git']) {
      try { await runs(candidate); return candidate; } catch { /* try the next one */ }
    }
    // Without the developer tools, Apple's Git does not run: it opens a window asking to install them.
    try { await exec('/usr/bin/xcode-select', ['-p'], { timeout: 10000 }); await runs('/usr/bin/git'); return '/usr/bin/git'; } catch { /* not installed */ }
  }
  throw new Error(t('No Git that works on this computer was found. Install Git, or set "git.path" in the settings. ({0})', failure instanceof Error ? failure.message : String(failure)));
}

async function runs(candidate: string): Promise<void> { await exec(candidate, ['--version'], { timeout: 10000, windowsHide: true }); }
