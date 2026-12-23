import * as vscode from 'vscode';
import * as path from 'path';
import * as ops from './operations';
import { fileUri } from './fileUri';
import { fetchWithVsCode } from './vscodeGit';

const t = vscode.l10n.t;
const filterKey = 'stashStatus.branchFilter.v1';
const limit = 30;

/** "auto" shows the local branches, "all" adds the remote ones, a list shows exactly those refs. */
type Filter = 'auto' | 'all' | string[];
export type BranchNode = { kind: 'branch'; repo: string; branch: ops.Branch };
type RepoNode = { kind: 'repo'; path: string };
type IncomingNode = { kind: 'incoming'; parent: BranchNode };
type CommitNode = { kind: 'commit'; parent: BranchNode; commit: ops.Commit; place: 'history' | 'unpushed' | 'incoming' };
type FileNode = { kind: 'commitFile'; parent: CommitNode; file: ops.StashFile };
export type Node = RepoNode | BranchNode | IncomingNode | CommitNode | FileNode;

export class Branches implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private view?: vscode.TreeView<Node>;
  private operations = Promise.resolve();

  constructor(private readonly context: vscode.ExtensionContext, private readonly repositories: () => Promise<string[]>) {}

  setView(view: vscode.TreeView<Node>) { this.view = view; this.showFilter(); }
  dispose() { this.changed.dispose(); }
  refresh() { this.changed.fire(undefined); }

  private filter(): Filter { return this.context.workspaceState.get<Filter>(filterKey, 'auto'); }
  private showFilter() {
    const filter = this.filter();
    if (this.view) this.view.description = filter === 'auto' ? t('Auto') : filter === 'all' ? t('All') : t('Selected');
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (!vscode.workspace.isTrusted) return [];
    try {
      if (!node) {
        const repos = await this.repositories();
        return repos.length === 1 ? this.branchesOf(repos[0]) : repos.map(repo => ({ kind: 'repo', path: repo }));
      }
      if (node.kind === 'repo') return await this.branchesOf(node.path);
      if (node.kind === 'branch') return await this.historyOf(node);
      if (node.kind === 'incoming') {
        const { branch, repo } = node.parent;
        return (await ops.listCommits(repo, `${branch.ref}..${branch.name}@{upstream}`, limit)).map(commit => ({ kind: 'commit', parent: node.parent, commit, place: 'incoming' }));
      }
      if (node.kind === 'commit') return (await ops.commitFiles(node.parent.repo, node.commit)).map(file => ({ kind: 'commitFile', parent: node, file }));
      return [];
    } catch (error) {
      void vscode.window.showErrorMessage(t('Could not read the branches: {0}', message(error)));
      return [];
    }
  }

  private async branchesOf(repo: string): Promise<BranchNode[]> {
    const filter = this.filter();
    const branches = await ops.listBranches(repo);
    const shown = branches.filter(b => filter === 'all' || (filter === 'auto' ? !b.remote : b.current || filter.includes(b.ref)));
    return shown.map(branch => ({ kind: 'branch', repo, branch }));
  }

  private async historyOf(node: BranchNode): Promise<Node[]> {
    const { repo, branch } = node;
    const unpushed = new Set<string>(branch.ahead ? (await ops.listCommits(repo, `${branch.name}@{upstream}..${branch.ref}`, limit)).map(c => c.hash) : []);
    const commits: Node[] = (await ops.listCommits(repo, branch.ref, limit)).map(commit => ({ kind: 'commit', parent: node, commit, place: unpushed.has(commit.hash) ? 'unpushed' : 'history' }));
    return branch.behind ? [{ kind: 'incoming', parent: node }, ...commits] : commits;
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === 'repo') {
      const item = new vscode.TreeItem(path.basename(node.path) || node.path, vscode.TreeItemCollapsibleState.Expanded);
      item.id = 'repo:' + node.path;
      item.tooltip = node.path;
      item.iconPath = new vscode.ThemeIcon('repo');
      return item;
    }
    if (node.kind === 'branch') {
      const { branch } = node;
      const item = new vscode.TreeItem(branch.name, vscode.TreeItemCollapsibleState.Collapsed);
      item.id = JSON.stringify([node.repo, branch.ref]);
      const counts = [branch.ahead ? `↑${branch.ahead}` : '', branch.behind ? `↓${branch.behind}` : ''].filter(Boolean).join(' ');
      const state = branch.remote ? '' : branch.gone ? t('remote branch deleted') : !branch.upstream ? t('not published') : counts || t('up to date');
      item.description = [state, branch.age].filter(Boolean).join(' · ');
      item.tooltip = [branch.name, branch.current ? t('Current branch') : '', branch.upstream ? `⇄ ${branch.upstream}` : '', branch.ahead ? t('{0} commit(s) to push', branch.ahead) : '', branch.behind ? t('{0} commit(s) to pull', branch.behind) : ''].filter(Boolean).join('\n');
      item.iconPath = branch.current ? new vscode.ThemeIcon('check', new vscode.ThemeColor('gitDecoration.addedResourceForeground')) : new vscode.ThemeIcon(branch.remote ? 'cloud' : 'git-branch');
      // The menu shows each action according to these words.
      item.contextValue = ['branch', branch.current ? 'current' : 'other', branch.current && branch.behind ? 'behind' : ''].filter(Boolean).join(' ');
      return item;
    }
    if (node.kind === 'incoming') {
      const item = new vscode.TreeItem(t('{0} commit(s) to pull', node.parent.branch.behind), vscode.TreeItemCollapsibleState.Collapsed);
      item.id = JSON.stringify([node.parent.repo, node.parent.branch.ref, 'incoming']);
      item.iconPath = new vscode.ThemeIcon('arrow-down', new vscode.ThemeColor('charts.blue'));
      return item;
    }
    if (node.kind === 'commit') {
      const { commit, parent, place } = node;
      const item = new vscode.TreeItem(commit.subject || commit.hash.slice(0, 8), vscode.TreeItemCollapsibleState.Collapsed);
      item.id = JSON.stringify([parent.repo, parent.branch.ref, place === 'incoming', commit.hash]);
      item.description = `${commit.author} · ${commit.age}`;
      item.tooltip = `${commit.subject}\n${commit.author} · ${commit.age}\n${commit.hash}${place === 'unpushed' ? `\n${t('Only on this computer, not pushed')}` : ''}`;
      item.iconPath = place === 'unpushed' ? new vscode.ThemeIcon('arrow-up', new vscode.ThemeColor('charts.purple')) : new vscode.ThemeIcon('git-commit');
      item.contextValue = 'commit';
      return item;
    }
    const { file, parent } = node;
    const { commit } = parent;
    const repo = parent.parent.repo;
    const folder = path.posix.dirname(file.path);
    const item = new vscode.TreeItem(path.posix.basename(file.path), vscode.TreeItemCollapsibleState.None);
    item.id = JSON.stringify([repo, parent.parent.branch.ref, parent.place === 'incoming', commit.hash, file.path]);
    item.resourceUri = fileUri(repo, commit.hash, file.path, file.status);
    item.iconPath = vscode.ThemeIcon.File;
    item.description = folder === '.' ? '' : folder;
    const before = fileUri(repo, file.status === 'A' || !commit.parent ? '' : commit.parent, file.oldPath || file.path);
    const after = fileUri(repo, file.status === 'D' ? '' : commit.hash, file.path);
    item.command = { command: 'vscode.diff', title: t('View changes'), arguments: [before, after, `${path.posix.basename(file.path)} (${commit.hash.slice(0, 8)})`, { preview: true }] };
    return item;
  }

  async chooseFilter() {
    const mode = await vscode.window.showQuickPick([
      { label: t('Auto'), description: t('Your local branches'), value: 'auto' },
      { label: t('All'), description: t('Local and remote branches'), value: 'all' },
      { label: t('Choose branches…'), description: t('Only the ones you mark, plus the current one'), value: 'choose' }
    ], { title: t('Branches to show') });
    if (!mode) return;
    let filter: Filter = mode.value === 'all' ? 'all' : 'auto';
    if (mode.value === 'choose') {
      const current = this.filter();
      const refs = new Map<string, ops.Branch>();
      for (const repo of await this.repositories()) for (const branch of await ops.listBranches(repo)) refs.set(branch.ref, branch);
      const picked = await vscode.window.showQuickPick(
        [...refs.values()].map(b => ({ label: b.name, description: b.remote ? t('remote') : '', ref: b.ref, picked: Array.isArray(current) ? current.includes(b.ref) : !b.remote })),
        { title: t('Choose branches…'), canPickMany: true });
      if (!picked) return;
      filter = picked.map(p => p.ref);
    }
    await this.context.workspaceState.update(filterKey, filter);
    this.showFilter();
    this.refresh();
  }

  private operate(title: string, action: () => Promise<void>): Promise<void> {
    this.operations = this.operations.then(async () => {
      try { await vscode.window.withProgress({ location: { viewId: 'stashStatus.branches' } }, action); }
      catch (error) { void vscode.window.showErrorMessage(`${title}: ${message(error)}`); }
      this.refresh();
    });
    return this.operations;
  }

  async fetch() {
    await this.operate(t('Could not fetch'), async () => {
      const failed: string[] = [];
      for (const repo of await this.repositories()) {
        // VS Code can ask for credentials; a plain Git process cannot.
        try { if (!await fetchWithVsCode(repo)) await ops.fetchAll(repo); }
        catch (error) { failed.push(`${path.basename(repo)}: ${message(error)}`); }
      }
      if (failed.length) throw new Error(failed.join('\n'));
    });
  }

  async switchTo(node: Node | undefined) {
    if (node?.kind !== 'branch') return;
    await this.operate(t('Could not switch branches'), () => ops.switchBranch(node.repo, node.branch));
  }

  async createFrom(node: Node | undefined) {
    if (node?.kind !== 'branch') return;
    const name = await vscode.window.showInputBox({
      title: t('New branch from "{0}"', node.branch.name), prompt: t('You will be switched to the new branch.'),
      validateInput: async value => !value || await ops.isBranchName(node.repo, value) ? undefined : t('This is not a valid branch name.')
    });
    if (!name) return;
    await this.operate(t('Could not create the branch'), () => ops.createBranch(node.repo, name, node.branch));
  }

  async pull(node: Node | undefined) {
    if (node?.kind !== 'branch' || !node.branch.current) return;
    await this.operate(t('Could not pull'), () => ops.pullCurrent(node.repo));
  }

  async copyName(node: Node | undefined) {
    if (node?.kind === 'branch') await vscode.env.clipboard.writeText(node.branch.name);
    if (node?.kind === 'commit') await vscode.env.clipboard.writeText(node.commit.hash);
  }
}

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
