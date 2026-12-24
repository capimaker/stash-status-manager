import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { gitPath } from './git';

const exec = promisify(execFile);
const skipped = new Set(['.git', 'node_modules', '.svn', '.hg', 'vendor', 'dist', 'build', 'out', '.venv', 'venv']);

/**
 * Repositories found by scanning the open folders, plus the ones already known to VS Code,
 * which may live outside those folders or in places the scan skips.
 * The ones Git refuses to open because of their owner are added to `blocked`.
 */
export async function discoverRepositories(roots: string[], known: string[], maxDepth: number, blocked = new Set<string>()): Promise<string[]> {
  if (!roots.length && !known.length) return [];
  // Distinguish an unavailable Git executable from a folder that is not a repository.
  const git = await gitPath();
  const found = new Set<string>();
  async function addRepo(dir: string) {
    try {
      const { stdout } = await exec(git, ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8', timeout: 30000, windowsHide: true, env: { ...process.env, LC_ALL: 'en_US.UTF-8', LANGUAGE: 'en' } });
      found.add(path.resolve(stdout.trim()));
    } catch (error) {
      const dir = blockedDirectory(String((error as { stderr?: string }).stderr || ''));
      if (dir) blocked.add(dir);
      // Anything else is not a repository.
    }
  }
  async function walk(dir: string, depth: number): Promise<void> {
    let entries: import('fs').Dirent[];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    if (entries.some(e => e.name === '.git' && (e.isDirectory() || e.isFile()))) await addRepo(dir);
    if (depth >= maxDepth) return;
    for (const entry of entries) {
      if (entry.isDirectory() && !skipped.has(entry.name)) await walk(path.join(dir, entry.name), depth + 1);
    }
  }
  for (const root of roots) { await addRepo(root); await walk(root, 0); }
  for (const dir of known) await addRepo(dir);
  return [...found].sort((a, b) => a.localeCompare(b));
}

/** Git suggests the command that would trust the folder, with the path exactly as it expects it. */
export function blockedDirectory(stderr: string): string | undefined {
  const found = /--add safe\.directory (.+?)\r?$/m.exec(stderr)?.[1];
  return found?.startsWith("'") ? found.slice(1, -1).replace(/'\\(.)'/g, '$1') : found;
}
