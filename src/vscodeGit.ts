import * as vscode from 'vscode';

/** The parts of the API of VS Code's built-in Git extension that are used here. */
type Repository = {
  rootUri: vscode.Uri;
  state: { remotes: { name: string }[] };
  fetch(remote: string): Promise<void>;
  push(remote: string, refspec: string, setUpstream: boolean): Promise<void>;
};
type GitApi = {
  git: { path: string };
  repositories: Repository[];
  onDidOpenRepository: vscode.Event<Repository>;
  onDidCloseRepository: vscode.Event<Repository>;
};
type GitExtension = { enabled: boolean; getAPI(version: 1): GitApi };

/** Undefined when the built-in Git extension is disabled; scanning the folders still works then. */
async function api(): Promise<GitApi | undefined> {
  try {
    const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');
    const git = extension && await extension.activate();
    return git?.enabled ? git.getAPI(1) : undefined;
  } catch { return undefined; }
}

/** The Git that VS Code found or that the user set in "git.path". */
export async function vsCodeGitPath(): Promise<string | undefined> { return (await api())?.git.path; }

export async function knownRepositories(): Promise<string[]> {
  return (await api())?.repositories.filter(r => r.rootUri.scheme === 'file').map(r => r.rootUri.fsPath) || [];
}

export async function onRepositoriesChanged(listener: () => void): Promise<vscode.Disposable> {
  const git = await api();
  return git ? vscode.Disposable.from(git.onDidOpenRepository(listener), git.onDidCloseRepository(listener)) : new vscode.Disposable(() => {});
}

/** False when VS Code does not have this repository open, so the caller has to fetch by itself. */
export async function fetchWithVsCode(path: string, only?: string): Promise<boolean> {
  const repo = (await api())?.repositories.find(r => r.rootUri.fsPath === path);
  if (!repo) return false;
  for (const name of only ? [only] : repo.state.remotes.map(r => r.name)) await repo.fetch(name);
  return true;
}

/** Like fetching: VS Code can ask for credentials. False when it does not have the repository open. */
export async function pushWithVsCode(path: string, remote: string, refspec: string, setUpstream: boolean): Promise<boolean> {
  const repo = (await api())?.repositories.find(r => r.rootUri.fsPath === path);
  if (!repo) return false;
  await repo.push(remote, refspec, setUpstream);
  return true;
}
