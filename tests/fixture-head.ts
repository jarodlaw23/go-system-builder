import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/** Read the real checkout identity of a detached Git fixture without spawning Git per probe. */
export async function fixtureHead(worktree: string): Promise<string> {
  const pointer = /^gitdir: (.+)\r?\n$/.exec(await readFile(join(worktree, '.git'), 'utf8'));
  assert(pointer?.[1], 'Expected a linked fixture worktree');
  const sha = (await readFile(resolve(worktree, pointer[1], 'HEAD'), 'utf8')).trim();
  assert.match(sha, /^[a-f0-9]{40}$/);
  return sha;
}
