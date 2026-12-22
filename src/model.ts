import { t } from './l10n';

export type Status = 'pending' | 'prod' | 'discarded';
export interface Stash { hash: string; ref: string; age: string; subject: string }

/** Git emits four NUL-separated fields per entry, with a NUL between entries. */
export function parseStashes(raw: string): Stash[] {
  if (!raw) return [];
  const fields = raw.split('\0');
  if (fields[fields.length - 1] === '') fields.pop();
  if (fields.length % 4 !== 0) throw new Error(t('Unexpected Git output while reading stashes.'));
  const result: Stash[] = [];
  for (let i = 0; i < fields.length; i += 4) {
    const [hash, ref, age, subject] = fields.slice(i, i + 4);
    if (!/^[0-9a-f]{40,64}$/i.test(hash) || !/^stash@\{\d+\}$/.test(ref)) {
      throw new Error(t('Invalid stash identifier in Git output.'));
    }
    result.push({ hash, ref, age, subject });
  }
  return result;
}
export function stateKey(repo: string, hash: string): string {
  return JSON.stringify([repo, hash]);
}
