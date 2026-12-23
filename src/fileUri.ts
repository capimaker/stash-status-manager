import * as vscode from 'vscode';
import type { StashFile } from './operations';

export const fileScheme = 'stash-status-file';

/** An empty ref stands for a side of the comparison where the file does not exist. */
export function fileUri(repo: string, ref: string, file: string, status?: StashFile['status']): vscode.Uri {
  return vscode.Uri.from({ scheme: fileScheme, path: '/' + file, query: JSON.stringify({ repo, ref, status }) });
}
