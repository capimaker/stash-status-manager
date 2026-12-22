import * as vscode from 'vscode';
import * as path from 'path';
import { promises as fs } from 'fs';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { parseStashes, stateKey, Stash, Status } from './model';
import { detect, Match } from './detection';
import * as ops from './operations';
import { setTranslator } from './l10n';

const exec = promisify(execFile);
const t = vscode.l10n.t;
const scheme = 'stash-status';
const patchScheme = 'stash-status-patch';
const fileScheme = 'stash-status-file';
const storage = 'stashStatus.states.v1';
const droppedStorage = 'stashStatus.dropped.v1';
const skipped = new Set(['.git', 'node_modules', '.svn', '.hg', 'vendor', 'dist', 'build', 'out', '.venv', 'venv']);
const info: Record<Status, { text: string; badge: string; color: string }> = {
  pending: { text: t('Pending'), badge: 'PD', color: 'gitDecoration.modifiedResourceForeground' },
  prod: { text: t('In production'), badge: 'PR', color: 'gitDecoration.addedResourceForeground' },
  discarded: { text: t('Discarded'), badge: 'XX', color: 'gitDecoration.deletedResourceForeground' }
};
const automaticInfo = {
  prod: { text: t('Matches production'), badge: 'PR', color: 'gitDecoration.addedResourceForeground' },
  test: { text: t('Matches testing'), badge: 'TS', color: 'charts.blue' }
};

const fileInfo: Record<ops.StashFile['status'], { text: string; color: string }> = {
  A: { text: t('Added'), color: 'gitDecoration.addedResourceForeground' },
  M: { text: t('Modified'), color: 'gitDecoration.modifiedResourceForeground' },
  D: { text: t('Deleted'), color: 'gitDecoration.deletedResourceForeground' },
  R: { text: t('Renamed'), color: 'gitDecoration.renamedResourceForeground' },
  U: { text: t('Untracked'), color: 'gitDecoration.untrackedResourceForeground' }
};

async function git(repo: string, args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30000, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return stdout;
}

type RepoNode = { kind: 'repo'; path: string; stashes: Stash[]; error?: string };
type StashNode = { kind: 'stash'; repo: string; stash: Stash; duplicate: number };
type Dropped = { repo: string; hash: string; subject: string; date: number };
type FileNode = { kind: 'file'; parent: StashNode; file: ops.StashFile };
type Node = RepoNode | StashNode | FileNode;

/** An empty ref stands for a side of the comparison where the file does not exist. */
function fileUri(repo: string, ref: string, file: string, status?: ops.StashFile['status']): vscode.Uri {
  return vscode.Uri.from({ scheme: fileScheme, path: '/' + file, query: JSON.stringify({ repo, ref, status }) });
}
function sides(repo: string, hash: string, file: ops.StashFile): { before: vscode.Uri; after: vscode.Uri } {
  const added = file.status === 'A' || file.status === 'U';
  return {
    before: fileUri(repo, added ? '' : `${hash}^1`, file.oldPath || file.path),
    after: fileUri(repo, file.status === 'D' ? '' : file.status === 'U' ? `${hash}^3` : hash, file.path)
  };
}

class StashFiles implements vscode.FileSystemProvider {
  private readonly changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changed.event;
  watch() { return new vscode.Disposable(() => {}); }
  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const { repo, ref } = JSON.parse(uri.query) as { repo: string; ref: string };
    if (!ref) return new Uint8Array();
    try { return await ops.contentAt(repo, ref, uri.path.slice(1)); } catch { throw vscode.FileSystemError.FileNotFound(uri); }
  }
  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    return { type: vscode.FileType.File, ctime: 0, mtime: 0, size: (await this.readFile(uri)).byteLength };
  }
  readDirectory(): never { throw vscode.FileSystemError.NoPermissions(); }
  createDirectory(): never { throw vscode.FileSystemError.NoPermissions(); }
  writeFile(): never { throw vscode.FileSystemError.NoPermissions(); }
  delete(): never { throw vscode.FileSystemError.NoPermissions(); }
  rename(): never { throw vscode.FileSystemError.NoPermissions(); }
}

class Manager implements vscode.TreeDataProvider<Node>, vscode.FileDecorationProvider, vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly treeChanged = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.treeChanged.event;
  private readonly decorationsChanged = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this.decorationsChanged.event;
  private repositories: RepoNode[] = [];
  private view?: vscode.TreeView<Node>;
  private busy = false;
  private queued = false;
  private timer?: ReturnType<typeof setInterval>;
  private states: Record<string, Status>;
  private matches = new Map<string, Match>();
  private writes = Promise.resolve();
  private readonly patches = new Map<string, string>();
  private readonly files = new Map<string, ops.StashFile[]>();
  private operations = Promise.resolve();
  private readonly watchers = new Map<string, vscode.Disposable>();
  private external?: ReturnType<typeof setTimeout>;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.states = context.workspaceState.get<Record<string, Status>>(storage, {});
  }
  setView(view: vscode.TreeView<Node>) { this.view = view; }
  startTimer() {
    if (this.timer) clearInterval(this.timer);
    const seconds = vscode.workspace.getConfiguration('stashStatus').get<number>('refreshSeconds', 30);
    this.timer = setInterval(() => { if (this.view?.visible) void this.refresh(); }, Math.max(10, seconds) * 1000);
  }
  /** Picks up stashes created or removed by VS Code, a terminal or any other extension. */
  private async watchStashes(repos: string[]) {
    for (const [repo, watcher] of this.watchers) if (!repos.includes(repo)) { watcher.dispose(); this.watchers.delete(repo); }
    for (const repo of repos) {
      if (this.watchers.has(repo)) continue;
      try {
        const log = path.resolve(repo, (await git(repo, ['rev-parse', '--git-path', 'logs/refs/stash'])).trim());
        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(path.dirname(log)), 'stash'));
        const changed = () => {
          clearTimeout(this.external);
          this.external = setTimeout(() => { if (this.view?.visible) void this.refresh(); }, 300);
        };
        watcher.onDidChange(changed); watcher.onDidCreate(changed); watcher.onDidDelete(changed);
        this.watchers.set(repo, watcher);
      } catch { /* the periodic refresh still covers this repository */ }
    }
  }
  dispose() { clearTimeout(this.external); for (const watcher of this.watchers.values()) watcher.dispose(); if (this.timer) clearInterval(this.timer); this.treeChanged.dispose(); this.decorationsChanged.dispose(); }
  private uri(node: StashNode): vscode.Uri {
    return vscode.Uri.from({ scheme, authority: 'stash', path: '/' + encodeURIComponent(node.repo) + '/' + node.stash.hash });
  }
  private status(node: StashNode): Status { return this.states[stateKey(node.repo, node.stash.hash)] || 'pending'; }
  private presentation(repo: string, hash: string) {
    const match = this.matches.get(stateKey(repo, hash));
    return match ? automaticInfo[match.status] : info[this.states[stateKey(repo, hash)] || 'pending'];
  }
  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === 'repo') {
      const item = new vscode.TreeItem(path.basename(node.path) || node.path, vscode.TreeItemCollapsibleState.Expanded);
      item.id = 'repo:' + node.path;
      item.description = node.error ? t('{0} stash(es) · Check settings', node.stashes.length) : t('{0} stash(es)', node.stashes.length);
      item.tooltip = node.error ? `${node.path}\n${node.error}` : node.path;
      item.contextValue = 'repo';
      item.iconPath = new vscode.ThemeIcon('repo');
      return item;
    }
    if (node.kind === 'file') {
      const { file, parent } = node;
      const item = new vscode.TreeItem(path.posix.basename(file.path), vscode.TreeItemCollapsibleState.None);
      const folder = path.posix.dirname(file.path);
      item.id = JSON.stringify([parent.repo, parent.stash.hash, parent.duplicate, file.path]);
      item.contextValue = file.status === 'D' ? 'stashFileDeleted' : 'stashFile';
      item.resourceUri = fileUri(parent.repo, parent.stash.hash, file.path, file.status);
      item.iconPath = vscode.ThemeIcon.File;
      item.description = folder === '.' ? '' : folder;
      item.tooltip = `${file.oldPath ? `${file.oldPath} → ` : ''}${file.path}\n${fileInfo[file.status].text}`;
      item.command = { command: 'stashStatus.openFileChanges', title: t('View changes'), arguments: [node] };
      return item;
    }
    const status = this.presentation(node.repo, node.stash.hash);
    const match = this.matches.get(stateKey(node.repo, node.stash.hash));
    const { prefix, text } = ops.splitSubject(node.stash.subject);
    const branch = /^On (.+): $/.exec(prefix)?.[1];
    const item = new vscode.TreeItem(text, vscode.TreeItemCollapsibleState.Collapsed);
    item.id = JSON.stringify([node.repo, node.stash.hash, node.duplicate]);
    item.contextValue = 'stash';
    item.resourceUri = this.uri(node);
    item.iconPath = new vscode.ThemeIcon('git-stash', new vscode.ThemeColor(status.color));
    item.description = [status.text, branch, node.stash.ref, node.stash.age].filter(Boolean).join(' · ');
    item.tooltip = `${node.stash.subject}\n${status.text}${match ? ` ${t('{0} (whole-file comparison, deployment not verified)\nManual status: {1}', `(${match.ref})`, info[this.status(node)].text)}` : ' (manual)'}\n${node.stash.ref}\n${node.stash.hash}\n${node.repo}`;
    return item;
  }
  async getChildren(node?: Node): Promise<Node[]> {
    if (!node) return this.repositories;
    if (node.kind === 'repo') return node.stashes.map((stash, i) => ({ kind: 'stash', repo: node.path, stash, duplicate: node.stashes.slice(0, i).filter(s => s.hash === stash.hash).length }));
    if (node.kind === 'file') return [];
    try { return (await this.filesOf(node)).map(file => ({ kind: 'file', parent: node, file })); }
    catch (error) { void vscode.window.showErrorMessage(t('Could not read the files in the stash: {0}', message(error))); return []; }
  }
  private async filesOf(node: StashNode): Promise<ops.StashFile[]> {
    const key = stateKey(node.repo, node.stash.hash);
    let files = this.files.get(key);
    if (!files) { files = await ops.listFiles(node.repo, node.stash.hash); this.files.set(key, files); }
    return files;
  }
  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme === fileScheme) {
      const { status } = JSON.parse(uri.query) as { status?: ops.StashFile['status'] };
      return status && { badge: status, color: new vscode.ThemeColor(fileInfo[status].color), tooltip: fileInfo[status].text };
    }
    if (uri.scheme !== scheme || uri.authority !== 'stash') return;
    const parts = uri.path.split('/');
    if (parts.length !== 3) return;
    const repo = decodeURIComponent(parts[1]);
    const data = this.presentation(repo, parts[2]);
    return { badge: data.badge, color: new vscode.ThemeColor(data.color), tooltip: data.text };
  }
  provideTextDocumentContent(uri: vscode.Uri): string { return this.patches.get(uri.toString()) || t('This content is no longer available. Open the stash again.'); }
  async setStatus(node: StashNode | undefined, status: Status) {
    if (!node || node.kind !== 'stash') return;
    this.states[stateKey(node.repo, node.stash.hash)] = status;
    const snapshot = { ...this.states };
    this.writes = this.writes.catch(() => {}).then(() => this.context.workspaceState.update(storage, snapshot));
    try { await this.writes; } catch (error) { void vscode.window.showErrorMessage(t('Could not save the status: {0}', message(error))); }
    this.decorationsChanged.fire(this.uri(node));
    this.treeChanged.fire(undefined);
  }
  private operate(title: string, action: () => Promise<void>): Promise<void> {
    this.operations = this.operations.then(async () => {
      try { await vscode.window.withProgress({ location: { viewId: 'stashStatus.view' } }, action); }
      catch (error) { void vscode.window.showErrorMessage(`${title}: ${message(error)}`); }
      void this.refresh();
    });
    return this.operations;
  }
  async applyOrPop(node: StashNode | undefined) {
    if (node?.kind !== 'stash') return;
    const choice = await vscode.window.showQuickPick([
      { label: t('Apply'), description: t('Keeps the stash in the list'), remove: false },
      { label: t('Apply and remove (pop)'), description: t('Removes it from the list, unless there are conflicts'), remove: true }
    ], { title: t('Apply "{0}"', ops.splitSubject(node.stash.subject).text) });
    if (choice) await this.apply(node, choice.remove, true);
  }
  async apply(node: StashNode | undefined, remove: boolean, confirmed = false) {
    if (node?.kind !== 'stash') return;
    if (remove && !confirmed && !await confirm(t('Apply "{0}" and remove it from the list?', node.stash.subject), t('If there are conflicts, the stash is kept.'), t('Apply and remove'))) return;
    if (!await saveDocuments()) return;
    await this.operate(t('Could not apply the stash'), async () => {
      const result = remove ? await ops.pop(node.repo, node.stash) : await ops.apply(node.repo, node.stash);
      if (result === 'conflict') void vscode.window.showWarningMessage(t('The stash was applied with conflicts. Resolve them in Source Control; the stash is still in the list.'));
      else void vscode.window.showInformationMessage(remove ? t('Stash applied and removed from the list.') : t('Stash applied.'));
    });
  }
  async drop(node: StashNode | undefined) {
    if (node?.kind !== 'stash') return;
    if (!await confirm(t('Delete "{0}"?', node.stash.subject), t('Its changes will not be applied. You can undo this from the notification or with "Recover Deleted Stash…" in the view menu.'), t('Delete'))) return;
    await this.operate(t('Could not delete the stash'), async () => {
      await ops.drop(node.repo, node.stash);
      const { hash, subject } = node.stash;
      await this.context.workspaceState.update(droppedStorage, [{ repo: node.repo, hash, subject, date: Date.now() }, ...this.dropped().filter(d => d.hash !== hash || d.repo !== node.repo)].slice(0, 30));
      void vscode.window.showInformationMessage(t('Stash deleted: {0}', node.stash.subject), t('Undo')).then(choice => {
        if (choice) void this.recover(node.repo, node.stash.hash, node.stash.subject);
      });
    });
  }
  private dropped(): Dropped[] { return this.context.workspaceState.get<Dropped[]>(droppedStorage, []); }
  private recover(repo: string, hash: string, subject: string): Promise<void> {
    return this.operate(t('Could not recover the stash'), async () => {
      await ops.store(repo, hash, subject);
      await this.context.workspaceState.update(droppedStorage, this.dropped().filter(d => d.hash !== hash || d.repo !== repo));
    });
  }
  async recoverDropped() {
    const items = this.dropped().map(d => ({ label: ops.splitSubject(d.subject).text, description: `${path.basename(d.repo)} · ${new Date(d.date).toLocaleString(vscode.env.language)}`, dropped: d }));
    if (!items.length) { void vscode.window.showInformationMessage(t('No stashes have been deleted from this view.')); return; }
    const choice = await vscode.window.showQuickPick(items, { title: t('Recover deleted stash'), placeHolder: t('Git removes them for good after a while') });
    if (choice) await this.recover(choice.dropped.repo, choice.dropped.hash, choice.dropped.subject);
  }
  async rename(node: StashNode | undefined) {
    if (node?.kind !== 'stash') return;
    const { text } = ops.splitSubject(node.stash.subject);
    const value = (await vscode.window.showInputBox({ title: t('Rename stash'), prompt: t('The stash will move to the top of the list.'), value: text, validateInput: v => v.trim() ? undefined : t('Type a name.') }))?.trim();
    if (!value || value === text) return;
    await this.operate(t('Could not rename the stash'), () => ops.rename(node.repo, node.stash, value));
  }
  async create(target?: Node | vscode.SourceControl) {
    if (!vscode.workspace.isTrusted) { void vscode.window.showWarningMessage(t('Trust this workspace to use Git.')); return; }
    const repo = !target ? await this.pickRepository() : 'kind' in target ? (target.kind === 'repo' ? target.path : undefined) : target.rootUri?.fsPath;
    if (!repo) return;
    const modes: (vscode.QuickPickItem & { mode: ops.CreateMode })[] = [
      { mode: 'all', label: t('All changes'), description: t('Includes new files') },
      { mode: 'tracked', label: t('Tracked files only'), description: t('Leaves new files as they are') },
      { mode: 'staged', label: t('Staged changes only'), description: t('What is in Staged Changes') },
      { mode: 'keepIndex', label: t('All changes, keeping staged ones'), description: t('Staged changes also stay in your project') }
    ];
    const choice = await vscode.window.showQuickPick(modes, { title: t('Create stash in {0}', path.basename(repo)), placeHolder: t('What do you want to stash?') });
    if (choice) await this.push(repo, choice.mode);
  }
  async createFromGroup(group: vscode.SourceControlResourceGroup | undefined) {
    if (group) await this.createFromFiles(group.resourceStates, group.id === 'index');
  }
  async createFromFiles(resources: vscode.SourceControlResourceState[], staged: boolean) {
    const files = resources.filter(r => r?.resourceUri?.scheme === 'file').map(r => r.resourceUri.fsPath);
    if (!files.length) return;
    let located: { repo: string; path: string }[];
    try { located = await ops.locateAll(files); }
    catch (error) { void vscode.window.showErrorMessage(t('Could not create the stash: {0}', message(error))); return; }
    if (located.some(f => f.repo !== located[0].repo)) { void vscode.window.showWarningMessage(t('Select files from a single repository.')); return; }
    await this.push(located[0].repo, staged ? 'staged' : 'all', located.map(f => f.path));
  }
  private async push(repo: string, mode: ops.CreateMode, files: string[] = []) {
    const text = await vscode.window.showInputBox({ title: !files.length ? t('Create stash') : mode === 'staged' ? t('Create stash with {0} file(s), staged changes only', files.length) : t('Create stash with {0} file(s)', files.length), prompt: t('Stash name (optional)') });
    if (text === undefined || !await saveDocuments()) return;
    await this.operate(t('Could not create the stash'), async () => {
      if (!await ops.create(repo, text.trim(), mode, files)) void vscode.window.showInformationMessage(t('There are no changes to stash.'));
    });
  }
  private async pickRepository(): Promise<string | undefined> {
    let repos = this.repositories.map(r => r.path);
    if (!repos.length) {
      try { repos = await discoverRepositories(); } catch (error) { void vscode.window.showErrorMessage(message(error)); return; }
    }
    if (!repos.length) void vscode.window.showInformationMessage(t('No Git repositories found.'));
    if (repos.length < 2) return repos[0];
    return (await vscode.window.showQuickPick(repos.map(repo => ({ label: path.basename(repo), description: repo })), { placeHolder: t('Choose a repository') }))?.description;
  }
  async openFileChanges(node: FileNode | undefined) {
    if (node?.kind !== 'file') return;
    const { before, after } = sides(node.parent.repo, node.parent.stash.hash, node.file);
    await vscode.commands.executeCommand('vscode.diff', before, after, `${path.posix.basename(node.file.path)} (${node.parent.stash.ref})`, { preview: true });
  }
  async compareWithWorking(node: FileNode | undefined) {
    if (node?.kind !== 'file') return;
    const { repo, stash } = node.parent;
    const working = workingUri(node);
    const right = await exists(working) ? working : fileUri(repo, '', node.file.path);
    await vscode.commands.executeCommand('vscode.diff', sides(repo, stash.hash, node.file).after, right, t('{0} ({1} ↔ current)', path.posix.basename(node.file.path), stash.ref), { preview: true });
  }
  async openWorkingFile(node: FileNode | undefined) {
    if (node?.kind !== 'file') return;
    const uri = workingUri(node);
    if (await exists(uri)) await vscode.commands.executeCommand('vscode.open', uri);
    else void vscode.window.showInformationMessage(t('The file does not currently exist in the project.'));
  }
  async restoreFile(node: FileNode | undefined) {
    if (node?.kind !== 'file') return;
    if (!await confirm(t('Restore "{0}" from the stash?', node.file.path), t('The current version of the file will be replaced, including any uncommitted changes.'), t('Replace file'))) return;
    if (!await saveDocuments()) return;
    await this.operate(t('Could not restore the file'), () => ops.restoreFile(node.parent.repo, node.parent.stash.hash, node.file));
  }
  async copy(node: StashNode | undefined, what: 'message' | 'hash') {
    if (node?.kind === 'stash') await vscode.env.clipboard.writeText(what === 'hash' ? node.stash.hash : ops.splitSubject(node.stash.subject).text);
  }
  async openAll(node: StashNode | undefined) {
    if (node?.kind !== 'stash') return;
    try {
      const resources = (await this.filesOf(node)).map(file => {
        const { before, after } = sides(node.repo, node.stash.hash, file);
        return [workingUri({ kind: 'file', parent: node, file }), before, after];
      });
      // The multi-file editor is missing in the oldest supported versions of VS Code.
      if ((await vscode.commands.getCommands(true)).includes('vscode.changes')) await vscode.commands.executeCommand('vscode.changes', node.stash.subject, resources);
      else await this.open(node);
    } catch (error) { void vscode.window.showErrorMessage(t('Could not open the stash: {0}', message(error))); }
  }
  async open(node: StashNode | undefined) {
    if (node?.kind !== 'stash') return;
    try {
      const patch = await git(node.repo, ['stash', 'show', '-p', '--include-untracked', node.stash.hash]);
      const uri = vscode.Uri.from({ scheme: patchScheme, authority: 'stash', path: `/${node.stash.hash}.diff`, query: encodeURIComponent(node.repo) });
      this.patches.set(uri.toString(), patch || t('This stash has no text differences.'));
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.languages.setTextDocumentLanguage(doc, 'diff');
      await vscode.window.showTextDocument(doc, { preview: true });
    } catch (error) { void vscode.window.showErrorMessage(t('Could not open the stash: {0}', message(error))); }
  }
  async refresh() {
    if (this.busy) { this.queued = true; return; }
    if (!vscode.workspace.isTrusted) {
      this.repositories = [];
      if (this.view) this.view.message = t('Trust this workspace to query Git.');
      this.treeChanged.fire(undefined);
      return;
    }
    this.busy = true;
    try {
      // The message pushes the list down, so showing it on every refresh would move buttons under the pointer.
      if (this.view && !this.repositories.length) this.view.message = t('Looking for repositories…');
      const repos = await discoverRepositories();
      await this.watchStashes(repos);
      const newMatches = new Map<string, Match>();
      this.repositories = await Promise.all(repos.map(async repo => {
        try {
          const output = await git(repo, ['-c', 'color.ui=false', 'stash', 'list', '-z', '--format=format:%H%x00%gd%x00%cr%x00%gs']);
          const stashes = parseStashes(output);
          const config = vscode.workspace.getConfiguration('stashStatus', vscode.Uri.file(repo));
          const result = await detect(repo, stashes, config.get<string>('productionRef', '').trim(), config.get<string>('testRef', '').trim());
          for (const [hash, match] of result.matches) newMatches.set(stateKey(repo, hash), match);
          return { kind: 'repo' as const, path: repo, stashes, error: result.errors.length ? result.errors.join('\n') : undefined };
        } catch (error) { return { kind: 'repo' as const, path: repo, stashes: [], error: message(error) }; }
      }));
      this.matches = newMatches;
      this.decorationsChanged.fire(undefined);
      if (this.view) this.view.message = repos.length ? undefined : t('No Git repositories found. Check Git and your open folders.');
      this.treeChanged.fire(undefined);
    } catch (error) {
      if (this.view) this.view.message = t('Could not look for repositories: {0}', message(error));
      this.treeChanged.fire(undefined);
    } finally {
      this.busy = false;
      if (this.queued) { this.queued = false; void this.refresh(); }
    }
  }
}

function workingUri(node: FileNode): vscode.Uri { return vscode.Uri.file(path.join(node.parent.repo, node.file.path)); }
async function exists(uri: vscode.Uri): Promise<boolean> {
  try { await vscode.workspace.fs.stat(uri); return true; } catch { return false; }
}
async function confirm(question: string, detail: string, action: string): Promise<boolean> {
  return await vscode.window.showWarningMessage(question, { modal: true, detail }, action) === action;
}
/** Git only sees what is on disk. */
async function saveDocuments(): Promise<boolean> {
  if (!vscode.workspace.textDocuments.some(doc => doc.isDirty && doc.uri.scheme === 'file')) return true;
  if (!await confirm(t('There are unsaved files.'), t('Git only sees what is saved to disk.'), t('Save all and continue'))) return false;
  return vscode.workspace.saveAll(false);
}
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }

async function discoverRepositories(): Promise<string[]> {
  const roots = (vscode.workspace.workspaceFolders || []).filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath);
  if (!roots.length) return [];
  // Distinguish an unavailable Git executable from a folder that is not a repository.
  await exec('git', ['--version'], { timeout: 10000, windowsHide: true });
  const found = new Set<string>();
  const maxDepth = Math.min(12, Math.max(0, vscode.workspace.getConfiguration('stashStatus').get<number>('scanDepth', 5)));
  async function addRepo(dir: string) {
    try { found.add(path.resolve((await git(dir, ['rev-parse', '--show-toplevel'])).trim())); } catch { /* not a repository */ }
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
  return [...found].sort((a, b) => a.localeCompare(b));
}

export function activate(context: vscode.ExtensionContext) {
  setTranslator(t);
  const manager = new Manager(context);
  const view = vscode.window.createTreeView('stashStatus.view', { treeDataProvider: manager, showCollapseAll: true });
  manager.setView(view);
  manager.startTimer();
  context.subscriptions.push(manager, view,
    vscode.window.registerFileDecorationProvider(manager),
    vscode.workspace.registerTextDocumentContentProvider(patchScheme, manager),
    vscode.commands.registerCommand('stashStatus.refresh', () => manager.refresh()),
    vscode.workspace.registerFileSystemProvider(fileScheme, new StashFiles(), { isReadonly: true, isCaseSensitive: true }),
    vscode.commands.registerCommand('stashStatus.open', (node?: StashNode) => manager.open(node)),
    vscode.commands.registerCommand('stashStatus.openAll', (node?: StashNode) => manager.openAll(node)),
    vscode.commands.registerCommand('stashStatus.create', (target?: Node | vscode.SourceControl) => manager.create(target)),
    vscode.commands.registerCommand('stashStatus.applyOrPop', (node?: StashNode) => manager.applyOrPop(node)),
    vscode.commands.registerCommand('stashStatus.recover', () => manager.recoverDropped()),
    vscode.commands.registerCommand('stashStatus.createFromFiles', (...resources: vscode.SourceControlResourceState[]) => manager.createFromFiles(resources, false)),
    vscode.commands.registerCommand('stashStatus.createFromStaged', (...resources: vscode.SourceControlResourceState[]) => manager.createFromFiles(resources, true)),
    vscode.commands.registerCommand('stashStatus.createFromGroup', (group?: vscode.SourceControlResourceGroup) => manager.createFromGroup(group)),
    vscode.commands.registerCommand('stashStatus.apply', (node?: StashNode) => manager.apply(node, false)),
    vscode.commands.registerCommand('stashStatus.pop', (node?: StashNode) => manager.apply(node, true)),
    vscode.commands.registerCommand('stashStatus.drop', (node?: StashNode) => manager.drop(node)),
    vscode.commands.registerCommand('stashStatus.rename', (node?: StashNode) => manager.rename(node)),
    vscode.commands.registerCommand('stashStatus.copyMessage', (node?: StashNode) => manager.copy(node, 'message')),
    vscode.commands.registerCommand('stashStatus.copyHash', (node?: StashNode) => manager.copy(node, 'hash')),
    vscode.commands.registerCommand('stashStatus.openFileChanges', (node?: FileNode) => manager.openFileChanges(node)),
    vscode.commands.registerCommand('stashStatus.compareWithWorking', (node?: FileNode) => manager.compareWithWorking(node)),
    vscode.commands.registerCommand('stashStatus.openWorkingFile', (node?: FileNode) => manager.openWorkingFile(node)),
    vscode.commands.registerCommand('stashStatus.restoreFile', (node?: FileNode) => manager.restoreFile(node)),
    ...(['pending', 'prod', 'discarded'] as Status[]).map(status => vscode.commands.registerCommand(`stashStatus.${status}`, (node: StashNode) => manager.setStatus(node, status))),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void manager.refresh()),
    vscode.workspace.onDidGrantWorkspaceTrust(() => void manager.refresh()),
    vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('stashStatus')) { manager.startTimer(); void manager.refresh(); } }),
    view.onDidChangeVisibility(e => { if (e.visible) void manager.refresh(); })
  );
  void manager.refresh();
}
