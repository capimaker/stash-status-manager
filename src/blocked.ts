import * as path from 'path';
import * as vscode from 'vscode';
import * as ops from './operations';

const t = vscode.l10n.t;

/** A repository that Git refuses to read because the folder belongs to someone else. */
export type BlockedNode = { kind: 'blocked'; path: string };

export function blockedItem(node: BlockedNode): vscode.TreeItem {
  const item = new vscode.TreeItem(path.basename(node.path) || node.path, vscode.TreeItemCollapsibleState.None);
  item.id = 'blocked:' + node.path;
  item.description = t('blocked by Git · click to review');
  item.tooltip = `${node.path}\n${t('Git does not open this project because the folder belongs to another user.')}`;
  item.iconPath = new vscode.ThemeIcon('lock', new vscode.ThemeColor('charts.yellow'));
  item.contextValue = 'blocked';
  item.command = { command: 'stashStatus.trustFolder', title: t('Trust This Folder'), arguments: [node] };
  return item;
}

/** Returns whether the folder is trusted now. */
export async function trustFolder(node: BlockedNode | undefined): Promise<boolean> {
  if (node?.kind !== 'blocked') return false;
  const action = t('Trust This Folder');
  const detail = t('Git does not open it because the folder belongs to another user. This is common after copying a project from another computer or on an external drive.\n\nA project can make Git run programs, so trust it only if you know where it comes from. The change applies to every program that uses Git with your user, only for this folder:\n{0}', node.path);
  if (await vscode.window.showWarningMessage(t('Trust "{0}"?', path.basename(node.path) || node.path), { modal: true, detail }, action) !== action) return false;
  try { await ops.trustDirectory(node.path); }
  catch (error) {
    void vscode.window.showErrorMessage(t('Could not trust the folder: {0}', error instanceof Error ? error.message : String(error)));
    return false;
  }
  // VS Code also left it closed. It may not have its Git extension on, and this one does not need it.
  try { await vscode.commands.executeCommand('git.openRepository', node.path); } catch { /* optional */ }
  return true;
}
