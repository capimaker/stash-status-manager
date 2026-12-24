import * as vscode from 'vscode';
import * as path from 'path';
import * as ops from './operations';
import { BlockedNode, blockedItem } from './blocked';
import { fileUri } from './fileUri';
import { fetchWithVsCode, pushWithVsCode } from './vscodeGit';

const t = vscode.l10n.t;
const filterKey = 'stashStatus.branchFilter.v1';
const limit = 30;

/** "auto" shows the local branches, "all" adds the remote ones, a list shows exactly those refs. */
type Filter = 'auto' | 'all' | string[];
export type BranchNode = { kind: 'branch'; repo: string; branch: ops.Branch; label?: string; toPublish?: boolean };
type FolderNode = { kind: 'folder'; repo: string; prefix: string; label: string; branches: BranchNode[] };
type RepoNode = { kind: 'repo'; path: string };
type IncomingNode = { kind: 'incoming'; parent: BranchNode };
type CommitNode = { kind: 'commit'; parent: BranchNode; commit: ops.Commit; place: 'history' | 'unpushed' | 'incoming' | 'onlyOther' | 'onlyBase'; last?: boolean };
/** A file changed between two commits; `key` tells apart the places where it can be listed. */
type FileNode = { kind: 'commitFile'; repo: string; from: string; to: string; label: string; key: unknown[]; file: ops.StashFile };
type Comparison = { repo: string; base: ops.Branch; other: ops.Branch };
type ComparisonNode = { kind: 'comparison'; comparison: Comparison };
type ProgressNode = { kind: 'progress'; repo: string; operation: ops.InProgress };
type CompareGroup = { kind: 'group'; comparison: Comparison; group: 'onlyOther' | 'onlyBase' | 'files' };
export type Node = BlockedNode | RepoNode | BranchNode | FolderNode | IncomingNode | CommitNode | FileNode | ComparisonNode | CompareGroup | ProgressNode;

export class Branches implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private view?: vscode.TreeView<Node>;
  private operations = Promise.resolve();
  private comparison?: Comparison;

  constructor(private readonly context: vscode.ExtensionContext, private readonly repositories: () => Promise<string[]>,
    private readonly blocked: () => BlockedNode[]) {}

  setView(view: vscode.TreeView<Node>) { this.view = view; this.showFilter(); }
  dispose() { this.changed.dispose(); }
  refresh() { this.changed.fire(undefined); }

  private filter(): Filter { return this.context.workspaceState.get<Filter>(filterKey, 'auto'); }
  private showFilter() {
    const filter = this.filter();
    if (this.view) this.view.description = filter === 'auto' ? undefined : filter === 'all' ? t('All') : t('Selected');
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (!vscode.workspace.isTrusted) return [];
    try {
      if (!node) {
        const repos = await this.repositories();
        const list: Node[] = repos.length === 1 ? await this.branchesOf(repos[0]) : repos.map(repo => ({ kind: 'repo', path: repo }));
        const comparison = await this.currentComparison();
        const top: Node[] = [];
        for (const repo of repos) {
          const operation = await ops.inProgress(repo);
          if (operation) top.push({ kind: 'progress', repo, operation });
        }
        if (comparison) top.push({ kind: 'comparison', comparison });
        return [...top, ...list, ...this.blocked()];
      }
      if (node.kind === 'comparison') return (['onlyOther', 'onlyBase', 'files'] as const).map(group => ({ kind: 'group', comparison: node.comparison, group }));
      if (node.kind === 'group') return await this.comparisonContent(node);
      if (node.kind === 'repo') return await this.branchesOf(node.path);
      if (node.kind === 'folder') return this.inFolders(node.repo, node.branches, node.prefix);
      if (node.kind === 'branch') return await this.historyOf(node);
      if (node.kind === 'incoming') {
        const { branch, repo } = node.parent;
        return (await ops.listCommits(repo, `${branch.ref}..${branch.name}@{upstream}`, limit)).map(commit => ({ kind: 'commit', parent: node.parent, commit, place: 'incoming' }));
      }
      if (node.kind === 'commit') {
        const { commit, parent, place } = node;
        return (await ops.commitFiles(parent.repo, commit)).map(file => ({
          kind: 'commitFile', repo: parent.repo, from: commit.parent || '', to: commit.hash, label: commit.hash.slice(0, 8),
          key: [parent.branch.ref, place, commit.hash], file
        }));
      }
      return [];
    } catch (error) {
      void vscode.window.showErrorMessage(t('Could not read the branches: {0}', message(error)));
      return [];
    }
  }

  private async branchesOf(repo: string): Promise<Node[]> {
    const filter = this.filter();
    const branches = await ops.listBranches(repo);
    const shown = branches.filter(b => filter === 'all' || (filter === 'auto' ? !b.remote : b.current || filter.includes(b.ref)));
    const hasRemote = (await ops.listRemotes(repo)).length > 0;
    const list: BranchNode[] = shown.map(branch => ({
      kind: 'branch', repo, branch,
      toPublish: hasRemote && !branch.remote && !branch.gone && !branch.upstream
    }));
    return this.inFolders(repo, list);
  }

  private inFolders(repo: string, list: BranchNode[], prefix = ''): Node[] {
    return ops.groupByFolder(list, node => node.branch.name, prefix).map(entry => 'item' in entry
      ? { ...entry.item, label: entry.label }
      : { kind: 'folder', repo, prefix: entry.folder, label: entry.label, branches: entry.items });
  }

  /** Forgets the comparison when one of its branches no longer exists. */
  private async currentComparison(): Promise<Comparison | undefined> {
    const comparison = this.comparison;
    if (!comparison) return;
    try {
      const branches = await ops.listBranches(comparison.repo);
      const find = (branch: ops.Branch) => branch.ref === 'HEAD' ? branch : branches.find(b => b.ref === branch.ref);
      const base = find(comparison.base), other = find(comparison.other);
      if (base && other) return this.comparison = { repo: comparison.repo, base, other };
    } catch { /* the repository is gone */ }
    this.comparison = undefined;
    return undefined;
  }

  private async comparisonContent({ comparison, group }: CompareGroup): Promise<Node[]> {
    const { repo, base, other } = comparison;
    if (group === 'files') {
      const { from, files } = await ops.compareFiles(repo, base.ref, other.ref);
      return files.map(file => ({ kind: 'commitFile', repo, from, to: other.ref, label: `${base.name} ↔ ${other.name}`, key: ['compare', base.ref, other.ref], file }));
    }
    const [branch, range] = group === 'onlyOther' ? [other, `${base.ref}..${other.ref}`] : [base, `${other.ref}..${base.ref}`];
    const parent: BranchNode = { kind: 'branch', repo, branch };
    return (await ops.listCommits(repo, range, limit)).map(commit => ({ kind: 'commit', parent, commit, place: group }));
  }

  private async historyOf(node: BranchNode): Promise<Node[]> {
    const { repo, branch } = node;
    const unpushed = new Set<string>(branch.ahead ? (await ops.listCommits(repo, `${branch.name}@{upstream}..${branch.ref}`, limit)).map(c => c.hash) : []);
    const commits: Node[] = (await ops.listCommits(repo, branch.ref, limit)).map((commit, i) => ({ kind: 'commit', parent: node, commit, place: unpushed.has(commit.hash) ? 'unpushed' : 'history', last: branch.current && i === 0 }));
    return branch.behind ? [{ kind: 'incoming', parent: node }, ...commits] : commits;
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === 'blocked') return blockedItem(node);
    if (node.kind === 'progress') {
      const label = { merge: t('Merge in progress'), rebase: t('Rebase in progress'), 'cherry-pick': t('Cherry-pick in progress'), revert: t('Revert in progress') }[node.operation];
      const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
      item.id = JSON.stringify([node.repo, 'progress']);
      item.description = `${path.basename(node.repo)} · ${t('resolve the conflicts, then continue')}`;
      item.tooltip = t('Resolve the conflicted files in Source Control and stage them. Then continue, or cancel to go back to how it was.');
      item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('charts.yellow'));
      item.contextValue = 'progress';
      return item;
    }
    if (node.kind === 'comparison') {
      const { repo, base, other } = node.comparison;
      const item = new vscode.TreeItem(`${other.name} ↔ ${base.name}`, vscode.TreeItemCollapsibleState.Expanded);
      item.id = JSON.stringify([repo, 'compare', base.ref, other.ref]);
      item.description = t('comparison');
      item.tooltip = `${t('What "{0}" has compared with "{1}"', other.name, base.name)}\n${repo}`;
      item.iconPath = new vscode.ThemeIcon('git-compare', new vscode.ThemeColor('charts.blue'));
      item.contextValue = 'comparison';
      return item;
    }
    if (node.kind === 'group') {
      const { repo, base, other } = node.comparison;
      const label = node.group === 'files' ? t('Changed files') : t('Commits only in {0}', node.group === 'onlyOther' ? other.name : base.name);
      const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.Collapsed);
      item.id = JSON.stringify([repo, 'compare', base.ref, other.ref, node.group]);
      item.iconPath = new vscode.ThemeIcon(node.group === 'files' ? 'files' : 'git-commit');
      return item;
    }
    if (node.kind === 'repo') {
      const item = new vscode.TreeItem(path.basename(node.path) || node.path, vscode.TreeItemCollapsibleState.Expanded);
      item.id = 'repo:' + node.path;
      item.tooltip = node.path;
      item.iconPath = new vscode.ThemeIcon('repo');
      return item;
    }
    if (node.kind === 'folder') {
      const { branches } = node;
      const state = vscode.TreeItemCollapsibleState;
      const item = new vscode.TreeItem(node.label, branches.some(b => b.branch.current) ? state.Expanded : state.Collapsed);
      item.id = JSON.stringify([node.repo, 'folder', node.prefix]);
      item.description = String(branches.length);
      item.iconPath = new vscode.ThemeIcon('folder');
      // A closed folder must not hide that something inside needs a pull.
      item.resourceUri = branchUri(node.prefix, branches.some(b => !b.branch.remote && b.branch.behind) ? 'behind' : undefined);
      item.contextValue = 'folder';
      return item;
    }
    if (node.kind === 'branch') {
      const { branch } = node;
      const item = new vscode.TreeItem(node.label || branch.name, vscode.TreeItemCollapsibleState.Collapsed);
      item.id = JSON.stringify([node.repo, branch.ref]);
      const counts = [branch.ahead ? `↑${branch.ahead}` : '', branch.behind ? `↓${branch.behind}` : ''].filter(Boolean).join(' ');
      const state = branch.remote ? '' : branch.gone ? t('remote branch deleted') : !branch.upstream ? t('not published') : counts || t('up to date');
      item.description = [state, branch.age].filter(Boolean).join(' · ');
      item.tooltip = [branch.name, branch.current ? t('Current branch') : '', branch.upstream ? `⇄ ${branch.upstream}` : '', branch.ahead ? t('{0} commit(s) to push', branch.ahead) : '', branch.behind ? t('{0} commit(s) to pull', branch.behind) : ''].filter(Boolean).join('\n');
      item.iconPath = branch.current ? new vscode.ThemeIcon('check', new vscode.ThemeColor('gitDecoration.addedResourceForeground')) : new vscode.ThemeIcon(branch.remote ? 'cloud' : 'git-branch');
      item.resourceUri = branchUri(branch.name, branchState(branch));
      // The menu shows each action according to these words.
      item.contextValue = ['branch', branch.current ? 'current' : 'other', branch.remote ? 'remote' : 'local',
        branch.remote || (branch.upstream && !branch.gone) ? 'published' : '', !branch.remote && branch.behind ? 'behind' : '',
        // With commits on both sides the remote would reject a push.
        !branch.remote && branch.ahead && !branch.behind ? 'push' : '', node.toPublish ? 'publish' : ''].filter(Boolean).join(' ');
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
      item.id = JSON.stringify([parent.repo, parent.branch.ref, place, commit.hash]);
      item.description = `${commit.author} · ${commit.age}`;
      item.tooltip = `${commit.subject}\n${commit.author} · ${commit.age}\n${commit.hash}${place === 'unpushed' ? `\n${t('Only on this computer, not pushed')}` : ''}`;
      item.iconPath = place === 'unpushed' ? new vscode.ThemeIcon('arrow-up', new vscode.ThemeColor('charts.purple')) : new vscode.ThemeIcon('git-commit');
      const { branch } = parent;
      const tracked = !!branch.upstream && !branch.gone && branch.remoteName !== '.';
      const onRemote = branch.remote || place === 'incoming' || (tracked && (place === 'history' || (place !== 'unpushed' && !branch.ahead)));
      item.contextValue = ['commit', node.last && commit.parent && !commit.merge ? 'last' : '', onRemote ? 'web' : ''].filter(Boolean).join(' ');
      return item;
    }
    const { file, repo, from, to } = node;
    const folder = path.posix.dirname(file.path);
    const item = new vscode.TreeItem(path.posix.basename(file.path), vscode.TreeItemCollapsibleState.None);
    item.id = JSON.stringify([repo, ...node.key, file.path]);
    item.resourceUri = fileUri(repo, to, file.path, file.status);
    item.iconPath = vscode.ThemeIcon.File;
    item.description = folder === '.' ? '' : folder;
    const before = fileUri(repo, file.status === 'A' || !from ? '' : from, file.oldPath || file.path);
    const after = fileUri(repo, file.status === 'D' ? '' : to, file.path);
    item.command = { command: 'vscode.diff', title: t('View changes'), arguments: [before, after, `${path.posix.basename(file.path)} (${node.label})`, { preview: true }] };
    return item;
  }

  async chooseFilter() {
    const mode = await vscode.window.showQuickPick([
      { label: t('Local'), description: t('Your local branches'), value: 'auto' },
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

  /** Gets what the remote has for one branch, without switching to it. */
  async update(node: Node | undefined) {
    if (node?.kind !== 'branch') return;
    const { repo, branch } = node;
    await this.operate(t('Could not update the branch'), async () => {
      const remote = branch.remote ? (await ops.listRemotes(repo)).find(r => branch.name.startsWith(r + '/')) : branch.remoteName;
      // "." means the branch follows another local one, so there is nothing to download.
      if (remote && remote !== '.' && !await fetchWithVsCode(repo, remote)) await ops.fetchRemote(repo, remote);
      if (branch.remote) { void vscode.window.showInformationMessage(t('"{0}" is up to date.', branch.name)); return; }
      const result = await ops.fastForward(repo, branch.name);
      if (result === 'diverged') void vscode.window.showWarningMessage(t('"{0}" has its own commits and the remote has others, so it was left as it is. Switch to it and use merge or rebase.', branch.name));
      else if (result === 'gone') void vscode.window.showInformationMessage(t('"{0}" has no branch on the remote to update from.', branch.name));
      else void vscode.window.showInformationMessage(result === 'updated' ? t('"{0}" updated.', branch.name) : t('"{0}" is up to date.', branch.name));
    });
  }

  async switchTo(node: Node | undefined) {
    if (node?.kind !== 'branch') return;
    await this.operate(t('Could not switch branches'), () => ops.switchBranch(node.repo, node.branch));
  }

  /** Actions that work the same from a branch or from one of its commits. */
  private target(node: Node | undefined): { repo: string; ref: string; name: string } | undefined {
    if (node?.kind === 'branch') return { repo: node.repo, ref: node.branch.ref, name: node.branch.name };
    if (node?.kind === 'commit') return { repo: node.parent.repo, ref: node.commit.hash, name: node.commit.hash.slice(0, 8) };
  }

  async createFrom(node: Node | undefined) {
    const from = this.target(node);
    if (!from) return;
    const name = await vscode.window.showInputBox({
      title: t('New branch from "{0}"', from.name), prompt: t('You will be switched to the new branch.'),
      validateInput: async value => !value || await ops.isBranchName(from.repo, value) ? undefined : t('This is not a valid branch name.')
    });
    if (!name) return;
    await this.operate(t('Could not create the branch'), () => ops.createBranch(from.repo, name, from.ref));
  }

  async compareWithCurrent(node: Node | undefined) {
    if (node?.kind !== 'branch') return;
    const current = (await ops.listBranches(node.repo)).find(b => b.current)
      // No branch checked out: compare with the commit itself.
      || { ref: 'HEAD', name: 'HEAD', remote: false, current: true, gone: false, ahead: 0, behind: 0, age: '' };
    this.show({ repo: node.repo, base: current, other: node.branch });
  }

  async compareWith(node: Node | undefined) {
    if (node?.kind !== 'branch') return;
    const items = (await ops.listBranches(node.repo)).filter(b => b.ref !== node.branch.ref)
      .map(branch => ({ label: branch.name, description: branch.current ? t('Current branch') : branch.remote ? t('remote') : '', branch }));
    const choice = await vscode.window.showQuickPick(items, { title: t('Compare "{0}" with…', node.branch.name) });
    if (choice) this.show({ repo: node.repo, base: choice.branch, other: node.branch });
  }

  swapComparison() {
    if (this.comparison) this.show({ repo: this.comparison.repo, base: this.comparison.other, other: this.comparison.base });
  }

  closeComparison() {
    this.comparison = undefined;
    this.refresh();
  }

  private show(comparison: Comparison) {
    this.comparison = comparison;
    this.refresh();
  }

  /** Merge and rebase start only from a clean state, so they never mix with unsaved work. */
  private async ready(repo: string): Promise<ops.Branch | undefined> {
    const problem = vscode.workspace.textDocuments.some(d => d.isDirty && d.uri.scheme === 'file') ? t('Save your files first.')
      : await ops.inProgress(repo) ? t('Finish or cancel the operation in progress first.')
        : await ops.hasUncommitted(repo) ? t('You have uncommitted changes. Commit them or create a stash first.') : '';
    const current = problem ? undefined : (await ops.listBranches(repo)).find(b => b.current);
    if (!current) void vscode.window.showWarningMessage(problem || t('No branch is checked out.'));
    return current;
  }

  private report(result: ops.ApplyResult, done: string) {
    if (result === 'ok') void vscode.window.showInformationMessage(done);
    else void vscode.window.showWarningMessage(t('There are conflicts. Resolve them in Source Control and press Continue in Branches, or Cancel to go back.'));
  }

  async merge(node: Node | undefined) {
    if (node?.kind !== 'branch') return;
    const { repo, branch } = node;
    await this.operate(t('Could not merge'), async () => {
      const current = await this.ready(repo);
      if (!current) return;
      const count = await ops.countCommits(repo, `${current.ref}..${branch.ref}`);
      if (!count) { void vscode.window.showInformationMessage(t('"{0}" already has everything in "{1}".', current.name, branch.name)); return; }
      if (!await confirm(t('Merge: bring "{0}" into "{1}"?', branch.name, current.name), t('{0} commit(s) will be added to "{1}". If there are conflicts you can cancel and go back.', count, current.name), t('Merge'))) return;
      this.report(await ops.mergeBranch(repo, branch.ref), t('Merged "{0}" into "{1}".', branch.name, current.name));
    });
  }

  /** From the current branch, merge and rebase first ask which other branch. */
  private async pickOther(node: Node | undefined, title: (current: string) => string): Promise<BranchNode | undefined> {
    if (node?.kind !== 'branch') return;
    const items = (await ops.listBranches(node.repo)).filter(b => !b.current)
      .map(branch => ({ label: branch.name, description: branch.remote ? t('remote') : '', branch }));
    if (!items.length) { void vscode.window.showInformationMessage(t('There is no other branch yet. Create one first.')); return; }
    const choice = await vscode.window.showQuickPick(items, { title: title(node.branch.name) });
    return choice && { kind: 'branch', repo: node.repo, branch: choice.branch };
  }

  async mergeFrom(node: Node | undefined) {
    await this.merge(await this.pickOther(node, current => t('Bring into "{0}" the branch…', current)));
  }

  async rebaseFrom(node: Node | undefined) {
    await this.rebase(await this.pickOther(node, current => t('Move "{0}" on top of the branch…', current)));
  }

  async rebase(node: Node | undefined) {
    if (node?.kind !== 'branch') return;
    const { repo, branch } = node;
    await this.operate(t('Could not rebase'), async () => {
      const current = await this.ready(repo);
      if (!current) return;
      const moved = await ops.countCommits(repo, `${branch.ref}..${current.ref}`);
      // Commits the upstream already has are rewritten too, and publishing them again needs a forced push.
      const published = current.upstream && !current.gone ? moved - await ops.countUnpushed(repo, branch.ref, current.ref, current.upstream) : 0;
      const warning = published > 0 ? `\n\n${t('Warning: commits of this branch are already pushed. After rebasing, publishing them needs a forced push, which this extension never does.')}` : '';
      if (!await confirm(t('Rebase: move "{0}" on top of "{1}"?', current.name, branch.name), t('The {0} commit(s) of "{1}" are written again on top of "{2}". If there are conflicts you can cancel and go back.', moved, current.name, branch.name) + warning, t('Rebase'))) return;
      this.report(await ops.rebaseOnto(repo, branch.ref), t('Rebased "{0}" onto "{1}".', current.name, branch.name));
    });
  }

  async continueOperation(node: Node | undefined) {
    if (node?.kind !== 'progress') return;
    await this.operate(t('Could not continue. Resolve and stage every conflicted file first'), async () => {
      this.report(await ops.continueOperation(node.repo, node.operation), t('Done.'));
    });
  }

  async abortOperation(node: Node | undefined) {
    if (node?.kind !== 'progress') return;
    if (!await confirm(t('Cancel the {0} in progress?', node.operation), t('You go back to how it was before. The conflicts you already resolved are lost.'), t('Go back'))) return;
    await this.operate(t('Could not cancel'), () => ops.abortOperation(node.repo, node.operation));
  }

  async deleteBranch(node: Node | undefined) {
    if (node?.kind !== 'branch' || node.branch.remote || node.branch.current) return;
    const { repo, branch } = node;
    await this.operate(t('Could not delete the branch'), async () => {
      if (!await confirm(t('Delete the branch "{0}"?', branch.name), t('Only the branch on this computer is deleted, not the one on the remote.'), t('Delete'))) return;
      const lost = await ops.commitsOnlyIn(repo, branch.ref);
      if (lost && !await confirm(t('"{0}" has {1} commit(s) that are nowhere else', branch.name, lost), t('Deleting it loses that work unless you undo now.'), t('Delete anyway'))) return;
      const hash = await ops.deleteBranch(repo, branch.name);
      void vscode.window.showInformationMessage(t('Branch "{0}" deleted (it was at {1}).', branch.name, hash.slice(0, 8)), t('Undo')).then(choice => {
        if (choice) void this.operate(t('Could not restore the branch'), () => ops.restoreBranch(repo, branch.name, hash));
      });
    });
  }

  async rename(node: Node | undefined) {
    if (node?.kind !== 'branch' || node.branch.remote) return;
    const { repo, branch } = node;
    const name = await vscode.window.showInputBox({
      title: t('Rename "{0}"', branch.name), value: branch.name, prompt: t('The branch on the remote keeps its name.'),
      validateInput: async value => !value || value === branch.name || await ops.isBranchName(repo, value) ? undefined : t('This is not a valid branch name.')
    });
    if (!name || name === branch.name) return;
    await this.operate(t('Could not rename the branch'), () => ops.renameBranch(repo, branch.name, name));
  }

  async push(node: Node | undefined) {
    if (node?.kind !== 'branch' || node.branch.remote) return;
    const { repo, branch } = node;
    await this.operate(t('Could not push'), async () => {
      const tracked = !branch.gone && branch.remoteName && branch.remoteName !== '.' && branch.remoteRef;
      let remote = tracked ? branch.remoteName! : '';
      if (!remote) {
        const remotes = await ops.listRemotes(repo);
        if (!remotes.length) throw new Error(t('This repository has no remote to push to.'));
        const chosen = remotes.length === 1 ? remotes[0] : await vscode.window.showQuickPick(remotes, { title: t('Publish "{0}" to…', branch.name) });
        if (!chosen) return;
        remote = chosen;
      }
      const target = tracked ? branch.remoteRef!.replace(/^refs\/heads\//, '') : branch.name;
      if (!await confirm(tracked ? t('Push "{0}" to "{1}"?', branch.name, `${remote}/${target}`) : t('Publish "{0}" to "{1}"?', branch.name, remote), t('Others will be able to see these commits. The push is never forced.'), tracked ? t('Push') : t('Publish'))) return;
      const refspec = `${branch.name}:${target}`;
      if (!await pushWithVsCode(repo, remote, refspec, !tracked)) await ops.push(repo, remote, refspec, !tracked);
      void vscode.window.showInformationMessage(t('Pushed to {0}', `${remote}/${target}`));
    });
  }

  async compareWithUpstream(node: Node | undefined) {
    if (node?.kind !== 'branch' || !node.branch.upstream) return;
    const upstream = (await ops.listBranches(node.repo)).find(b => b.name === node.branch.upstream);
    if (upstream) this.show({ repo: node.repo, base: upstream, other: node.branch });
  }

  async compareWithWorking(node: Node | undefined) {
    if (node?.kind !== 'branch') return;
    const { repo, branch } = node;
    const files = await ops.workingChanges(repo, branch.ref);
    if (!files.length) { void vscode.window.showInformationMessage(t('Your files are the same as in "{0}".', branch.name)); return; }
    const choice = await vscode.window.showQuickPick(files.map(file => ({ label: path.posix.basename(file.path), description: file.path, detail: file.status, file })),
      { title: t('Files that differ from "{0}"', branch.name), matchOnDescription: true });
    if (!choice) return;
    const { file } = choice;
    const before = fileUri(repo, file.status === 'A' ? '' : branch.ref, file.oldPath || file.path);
    const after = file.status === 'D' ? fileUri(repo, '', file.path) : vscode.Uri.file(path.join(repo, file.path));
    await vscode.commands.executeCommand('vscode.diff', before, after, t('{0} ({1} ↔ current)', path.posix.basename(file.path), branch.name), { preview: true });
  }

  private async openWeb(node: Node | undefined, page: 'branch' | 'pullRequest' | 'commit') {
    if (node?.kind !== 'branch' && node?.kind !== 'commit') return;
    const { repo, branch } = node.kind === 'commit' ? node.parent : node;
    try {
      const remote = branch.remote ? (await ops.listRemotes(repo)).find(r => branch.name.startsWith(r + '/')) : branch.remoteName;
      if (!remote) return;
      const name = branch.remote ? branch.name.slice(remote.length + 1) : (branch.remoteRef || '').replace(/^refs\/heads\//, '');
      const pages = ops.webPages(await ops.remoteUrl(repo, remote), name, node.kind === 'commit' ? node.commit.hash : '');
      if (!pages) { void vscode.window.showInformationMessage(t('Only GitHub, GitLab and Bitbucket pages can be opened.')); return; }
      await vscode.env.openExternal(vscode.Uri.parse(pages[page], true));
    } catch (error) { void vscode.window.showErrorMessage(t('Could not open the page: {0}', message(error))); }
  }
  openOnRemote(node: Node | undefined) { return this.openWeb(node, 'branch'); }
  openCommit(node: Node | undefined) { return this.openWeb(node, 'commit'); }
  createPullRequest(node: Node | undefined) { return this.openWeb(node, 'pullRequest'); }

  async createTag(node: Node | undefined) {
    const on = this.target(node);
    if (!on) return;
    const name = await vscode.window.showInputBox({
      title: t('New tag on "{0}"', on.name), prompt: t('The tag stays on this computer until you push it.'),
      validateInput: async value => !value || await ops.isTagName(on.repo, value) ? undefined : t('This is not a valid tag name.')
    });
    if (!name) return;
    await this.operate(t('Could not create the tag'), async () => {
      await ops.createTag(on.repo, name, on.ref);
      void vscode.window.showInformationMessage(t('Tag "{0}" created.', name));
    });
  }

  private async resetTo(repo: string, ref: string, name: string) {
    await this.operate(t('Could not reset'), async () => {
      if (await ops.inProgress(repo)) { void vscode.window.showWarningMessage(t('Finish or cancel the operation in progress first.')); return; }
      if (vscode.workspace.textDocuments.some(d => d.isDirty && d.uri.scheme === 'file')) { void vscode.window.showWarningMessage(t('Save your files first.')); return; }
      const current = (await ops.listBranches(repo)).find(b => b.current);
      if (!current) { void vscode.window.showWarningMessage(t('No branch is checked out.')); return; }
      const mode = (await vscode.window.showQuickPick([
        { label: t('Soft'), description: t('Keeps your changes, ready to commit'), mode: 'soft' as ops.ResetMode },
        { label: t('Mixed'), description: t('Keeps your changes, not staged'), mode: 'mixed' as ops.ResetMode },
        { label: t('Hard'), description: t('Leaves your files as in the target. Uncommitted changes are stashed first'), mode: 'hard' as ops.ResetMode }
      ], { title: t('Reset "{0}" to "{1}"', current.name, name) }))?.mode;
      if (!mode) return;
      const removed = await ops.countCommits(repo, `${ref}..${current.ref}`);
      const published = current.upstream && !current.gone ? await ops.countCommits(repo, `${ref}..${current.upstream}`) : 0;
      const warning = published ? `\n\n${t('Warning: {0} of them are already pushed. Publishing the branch again would need a forced push, which this extension never does.', published)}` : '';
      if (!await confirm(t('Reset "{0}" to "{1}"?', current.name, name), t('{0} commit(s) leave the branch. You can undo it from the notification.', removed) + warning, t('Reset'))) return;
      // The name of a branch can move later, so remember the commit itself.
      const target = await ops.resolveCommit(repo, ref);
      const done = await ops.reset(repo, target, mode, t('Before reset of {0}', current.name));
      const text = done.stashed ? t('"{0}" reset. Your uncommitted changes are in a new stash.', current.name) : t('"{0}" reset.', current.name);
      void vscode.window.showInformationMessage(text, t('Undo')).then(choice => {
        if (choice) void this.operate(t('Could not undo the reset'), async () => {
          if (!await ops.undoReset(repo, current.ref, target, done.previous, mode)) void vscode.window.showWarningMessage(t('The branch has moved since the reset, so it was left as it is. It was at {0}.', done.previous.slice(0, 8)));
        });
      });
    });
  }

  /** Takes the last commit out of the current branch and leaves its changes staged. */
  async undoCommit(node: Node | undefined) {
    if (node?.kind !== 'commit' || !node.last || !node.commit.parent) return;
    const { commit, parent: { repo, branch }, place } = node;
    const target = node.commit.parent;
    await this.operate(t('Could not undo the commit'), async () => {
      if (await ops.inProgress(repo)) { void vscode.window.showWarningMessage(t('Finish or cancel the operation in progress first.')); return; }
      const current = (await ops.listBranches(repo)).find(b => b.current);
      if (current?.ref !== branch.ref || await ops.headCommit(repo) !== commit.hash) { void vscode.window.showWarningMessage(t('This is no longer the last commit of the current branch.')); return; }
      const pushed = place === 'history' && branch.upstream && !branch.gone;
      if (pushed && !await confirm(t('Undo "{0}", which is already pushed?', commit.subject), t('It stays on the remote. To undo it for everyone, use Revert instead.'), t('Undo commit'))) return;
      const done = await ops.reset(repo, target, 'soft', '');
      void vscode.window.showInformationMessage(t('Commit undone. Its changes are staged.'), t('Restore commit')).then(choice => {
        if (choice) void this.operate(t('Could not restore the commit'), async () => {
          if (!await ops.undoReset(repo, branch.ref, target, done.previous, 'soft')) void vscode.window.showWarningMessage(t('The branch has moved since the reset, so it was left as it is. It was at {0}.', done.previous.slice(0, 8)));
        });
      });
    });
  }

  /** From another branch or a commit: move the current branch there. */
  async resetHere(node: Node | undefined) {
    const to = this.target(node);
    if (to) await this.resetTo(to.repo, to.ref, to.name);
  }

  /** From the current branch: choose where to move it. */
  async resetFrom(node: Node | undefined) {
    if (node?.kind !== 'branch') return;
    const { repo, branch } = node;
    const items = [
      ...(await ops.listBranches(repo)).filter(b => !b.current).map(b => ({ label: b.name, description: b.name === branch.upstream ? t('what is pushed') : b.remote ? t('remote') : '', ref: b.ref })),
      ...(await ops.listCommits(repo, branch.ref, limit)).slice(1).map(c => ({ label: c.subject, description: `${c.hash.slice(0, 8)} · ${c.age}`, ref: c.hash }))
    ];
    const choice = await vscode.window.showQuickPick(items, { title: t('Reset "{0}" to…', branch.name), matchOnDescription: true });
    if (choice) await this.resetTo(repo, choice.ref, choice.label);
  }

  private async applyCommit(node: Node | undefined, kind: 'cherry-pick' | 'revert') {
    if (node?.kind !== 'commit') return;
    const { commit } = node;
    const repo = node.parent.repo;
    await this.operate(kind === 'revert' ? t('Could not revert') : t('Could not cherry-pick'), async () => {
      const current = await this.ready(repo);
      if (!current) return;
      if (kind === 'cherry-pick' && !await ops.countCommits(repo, `${current.ref}..${commit.hash}`)) { void vscode.window.showInformationMessage(t('"{0}" already has this commit.', current.name)); return; }
      const question = kind === 'revert' ? t('Revert "{0}" in "{1}"?', commit.subject, current.name) : t('Cherry-pick "{0}" into "{1}"?', commit.subject, current.name);
      const detail = kind === 'revert' ? t('A new commit undoes its changes. History is not rewritten.') : t('A copy of this commit is added to the current branch.');
      if (!await confirm(question, detail, kind === 'revert' ? t('Revert') : t('Cherry-pick'))) return;
      this.report(await (kind === 'revert' ? ops.revertCommit(repo, commit) : ops.cherryPick(repo, commit)), t('Done.'));
    });
  }
  cherryPick(node: Node | undefined) { return this.applyCommit(node, 'cherry-pick'); }
  revert(node: Node | undefined) { return this.applyCommit(node, 'revert'); }

  async rebaseOntoUpstream(node: Node | undefined) {
    if (node?.kind !== 'branch' || !node.branch.upstream) return;
    const upstream = (await ops.listBranches(node.repo)).find(b => b.name === node.branch.upstream);
    if (upstream) await this.rebase({ kind: 'branch', repo: node.repo, branch: upstream });
  }

  async changeUpstream(node: Node | undefined) {
    if (node?.kind !== 'branch' || node.branch.remote) return;
    const { repo, branch } = node;
    const remotes = (await ops.listBranches(repo)).filter(b => b.remote).map(b => ({ label: b.name, description: b.name === branch.upstream ? t('current one') : '' }));
    if (!remotes.length) { void vscode.window.showInformationMessage(t('There are no remote branches. Publish the branch first.')); return; }
    const choice = await vscode.window.showQuickPick(remotes, { title: t('Remote branch that "{0}" follows', branch.name) });
    if (choice) await this.operate(t('Could not change the upstream'), () => ops.setUpstream(repo, branch.name, choice.label));
  }

  async copyName(node: Node | undefined) {
    if (node?.kind === 'branch') await vscode.env.clipboard.writeText(node.branch.name);
    if (node?.kind === 'commit') await vscode.env.clipboard.writeText(node.commit.hash);
  }
}

async function confirm(question: string, detail: string, action: string): Promise<boolean> {
  return await vscode.window.showWarningMessage(question, { modal: true, detail }, action) === action;
}
/** The state travels in the address, so a branch that changes state gets a new color by itself. */
const branchScheme = 'stash-status-branch';
type BranchState = 'behind' | 'ahead' | 'diverged' | 'gone';
const stateColor: Record<BranchState, string> = { behind: 'charts.orange', ahead: 'charts.green', diverged: 'charts.yellow', gone: 'charts.red' };

function branchUri(name: string, state: BranchState | undefined): vscode.Uri {
  return vscode.Uri.from({ scheme: branchScheme, path: '/' + name, query: state || '' });
}

function branchState(branch: ops.Branch): BranchState | undefined {
  if (branch.remote) return;
  if (branch.gone) return 'gone';
  return branch.ahead && branch.behind ? 'diverged' : branch.behind ? 'behind' : branch.ahead ? 'ahead' : undefined;
}

export const branchColors: vscode.FileDecorationProvider = {
  provideFileDecoration(uri) {
    const color = uri.scheme === branchScheme && stateColor[uri.query as BranchState];
    return color ? { color: new vscode.ThemeColor(color) } : undefined;
  }
};

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
