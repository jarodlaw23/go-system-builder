import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { assertDescendant } from '../integrations/git.js';
import { withWorktree } from '../integrations/worktree.js';
import { withCancellation, withLease, type Lease } from './lease.js';
import { FileStateStore } from './store.js';

const sha = /^[a-f0-9]{40}$/;
const id = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const matches = (pattern: RegExp, value: unknown): value is string =>
  typeof value === 'string' && pattern.exec(value)?.[0] === value;
const key = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const store = async (repo: string) => new FileStateStore(await realpath(repo));

export interface TestRequest {
  project: string;
  issue: string;
  request_id: string;
  candidate_sha: string;
  spec_revision: string;
  profile: string;
}
export interface TestNote { note_id: string; actor: string; body: string; request: TestRequest }
export interface DispatchOptions {
  repo: string;
  project: string;
  dispatcherHost: string;
  allowedActors: readonly string[];
  allowedProfiles: readonly string[];
}
export type DispatchOutcome = {
  state: 'consumed' | 'duplicate' | 'rejected' | 'ignored';
  requestId?: string;
  noteId?: string;
};
type Fence = Pick<Lease, 'assertCurrent' | 'fenced'>;
export type Consume = (request: Readonly<TestRequest>, context: Fence & {
  cwd: string; fencingToken: string; signal: AbortSignal;
}) => Promise<void>;

export function parseTestCommand(body: string): { profile?: string } | undefined {
  if (typeof body !== 'string' || /<!--\s*workflow-dispatcher:reply\b/i.test(body)) return;
  let fence: { char: string; length: number } | undefined;
  let command: { profile?: string } | undefined;
  let comment = false;
  let codeTag: string | undefined;
  for (const raw of body.split(/\r?\n/u)) {
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(raw)?.[1];
      if (close?.[0] === fence.char && close.length >= fence.length) fence = undefined;
      continue;
    }
    if (comment || raw.includes('<!--')) {
      comment = raw.lastIndexOf('<!--') > raw.lastIndexOf('-->') || (comment && !raw.includes('-->'));
      continue;
    }
    const tag = codeTag ?? /^ {0,3}<(pre|code)\b/i.exec(raw)?.[1]?.toLowerCase();
    if (tag) {
      codeTag = raw.toLowerCase().includes('</' + tag + '>') ? undefined : tag;
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(raw);
    if (open?.[1] && (open[1][0] !== '`' || !open[2]?.includes('`'))) {
      fence = { char: open[1][0]!, length: open[1].length };
      continue;
    }
    const match = /^ {0,3}\/agent[ \t]+test(?:[ \t]+profile=([A-Za-z0-9][A-Za-z0-9_.-]{0,127}))?[ \t]*$/u.exec(raw);
    if (match?.[0] !== raw) continue;
    if (command) return;
    command = { profile: match[1] };
  }
  return command;
}

function canonical(options: DispatchOptions, value: TestRequest): Readonly<TestRequest> | undefined {
  if (!value || typeof value !== 'object' || value.project !== options.project ||
      typeof value.project !== 'string' || !value.project.trim() || /[\u0000-\u001f]/u.test(value.project) ||
      !matches(id, value.issue) || !matches(id, value.request_id) ||
      !matches(sha, value.candidate_sha) || !matches(sha, value.spec_revision) ||
      !matches(id, value.profile) || !options.allowedProfiles.includes(value.profile)) return;
  const { project, issue, request_id, candidate_sha, spec_revision, profile } = value;
  return Object.freeze({ project, issue, request_id, candidate_sha, spec_revision, profile });
}

interface Claims {
  notes: Record<string, string>;
  requests: Record<string, Readonly<TestRequest>>;
}

async function claimAndConsume(
  options: DispatchOptions, state: FileStateStore, value: TestRequest, actor: string,
  consume: Consume, lease: Lease, noteId?: string,
): Promise<DispatchOutcome> {
  const request = canonical(options, value);
  const names = { requestId: request?.request_id, noteId };
  if (!request || !options.allowedActors.includes(actor) || (noteId !== undefined && !matches(id, noteId))) {
    return { state: 'rejected', ...names };
  }
  const ledgerId = 'test-claims-' + key(options.project);
  const result = await lease.fenced(async (): Promise<DispatchOutcome['state']> => {
    const ledger = await state.readState<Claims>(ledgerId) ?? { notes: {}, requests: {} };
    if (noteId && Object.hasOwn(ledger.notes, noteId)) {
      return ledger.notes[noteId] === request.request_id &&
        JSON.stringify(ledger.requests[request.request_id]) === JSON.stringify(request) ? 'duplicate' : 'rejected';
    }
    if (Object.hasOwn(ledger.requests, request.request_id)) {
      if (JSON.stringify(ledger.requests[request.request_id]) !== JSON.stringify(request)) return 'rejected';
      if (noteId) {
        ledger.notes[noteId] = request.request_id;
        await state.writeState(ledgerId, ledger);
      }
      return 'duplicate';
    }
    try {
      await assertDescendant(options.repo, request.spec_revision, request.candidate_sha);
    } catch {
      return 'rejected';
    }
    ledger.requests[request.request_id] = request;
    if (noteId) ledger.notes[noteId] = request.request_id;
    await state.writeState(ledgerId, ledger);
    return 'consumed';
  });
  if (result === 'consumed') {
    await withCancellation(lease, signal => withWorktree(
      options.repo, 'qa-' + key(options.project, request.request_id), request.candidate_sha, async cwd => {
        const assertCurrent = async () => {
          await lease.assertCurrent();
          signal.throwIfAborted();
        };
        await assertCurrent();
        await consume(request, {
          cwd, signal, fencingToken: lease.fencing_token, assertCurrent,
          fenced: write => lease.fenced(async () => { signal.throwIfAborted(); return write(); }),
        });
        await assertCurrent();
      },
    ));
  }
  return { state: result, ...names };
}

export async function consumeTestRequest(
  options: DispatchOptions, request: TestRequest, actor: string, consume: Consume, noteId?: string,
): Promise<DispatchOutcome> {
  const state = await store(options.repo);
  return withLease(options.repo, 'test-dispatch', lease =>
    claimAndConsume(options, state, request, actor, consume, lease, noteId), { dispatcherHost: options.dispatcherHost });
}

export async function dispatchOnce(
  options: DispatchOptions, notes: readonly TestNote[], consume: Consume,
): Promise<DispatchOutcome[]> {
  const state = await store(options.repo);
  return withLease(options.repo, 'test-dispatch', async lease => {
    const outcomes: DispatchOutcome[] = [];
    for (const note of notes) {
      if (!note || typeof note !== 'object' || !matches(id, note.note_id)) {
        outcomes.push({ state: 'rejected' });
        continue;
      }
      const command = parseTestCommand(note.body);
      if (!command) {
        outcomes.push({ state: 'ignored', noteId: note.note_id });
      } else if (command.profile !== undefined && command.profile !== note.request?.profile) {
        outcomes.push({ state: 'rejected', noteId: note.note_id });
      } else {
        outcomes.push(await claimAndConsume(options, state, note.request, note.actor, consume, lease, note.note_id));
      }
    }
    return outcomes;
  }, { dispatcherHost: options.dispatcherHost });
}

export interface RemoteIntentRequest {
  candidateSha: string;
  commandId: string;
  clientRequestId?: string;
  stage: 'SelfChecking' | 'Testing';
  resumePaused?: boolean;
}
export interface RemoteIdentity { candidateSha: string; commandId: string; clientRequestId: string }
type IdentityEcho = Pick<RemoteIdentity, 'candidateSha' | 'clientRequestId'>;
export type RemoteIntentObservation = IdentityEcho & (
  | { state: 'running'; jobId?: string }
  | { state: 'completed'; jobId?: string; exitCode: number; evidenceRef?: string }
  | { state: 'unknown'; reason?: string }
  | { state: 'not_found' }
);
export interface RemoteIntentTransport {
  launch(identity: RemoteIdentity): Promise<RemoteIntentObservation>;
  query(identity: RemoteIdentity, jobId?: string): Promise<RemoteIntentObservation>;
  cancel?(identity: RemoteIdentity, jobId?: string): Promise<boolean>;
}
export interface RemoteIntent extends RemoteIdentity {
  stage: RemoteIntentRequest['stage'];
  status: 'dispatching' | 'running' | 'completed' | 'paused';
  remoteJobId: string | null;
  attempts: number;
  exitCode?: number;
  evidenceRef?: string;
  paused_from_stage?: RemoteIntentRequest['stage'];
  reason?: string;
}

function intentId(runId: string, request: RemoteIntentRequest): string {
  if (!matches(id, runId) || !matches(id, request.commandId) || !matches(sha, request.candidateSha) ||
      (request.clientRequestId !== undefined && !matches(id, request.clientRequestId)) ||
      (request.stage !== 'Testing' && request.stage !== 'SelfChecking')) {
    throw new Error('Invalid remote intent identity');
  }
  return 'remote-' + key(runId, request.stage, request.commandId, request.candidateSha);
}

export async function readRemoteIntent(repo: string, runId: string, request: RemoteIntentRequest) {
  const state = await store(repo);
  return state.readState<RemoteIntent>(intentId(runId, request));
}

export async function cancelRemoteIntent(
  repo: string, runId: string, request: RemoteIntentRequest, transport: Pick<RemoteIntentTransport, 'cancel'>,
): Promise<boolean> {
  const previous = await readRemoteIntent(repo, runId, request);
  if (!previous || previous.status === 'completed' || !transport.cancel ||
      (request.clientRequestId !== undefined && request.clientRequestId !== previous.clientRequestId)) return false;
  try {
    const { candidateSha, commandId, clientRequestId } = previous;
    return await transport.cancel({ candidateSha, commandId, clientRequestId }, previous.remoteJobId ?? undefined);
  } catch {
    return false;
  }
}

async function advanceRemote(
  state: FileStateStore, ledgerId: string, request: RemoteIntentRequest,
  transport: RemoteIntentTransport, fence: Fence,
): Promise<RemoteIntent> {
  let previous = await state.readState<RemoteIntent>(ledgerId);
  if (previous && request.clientRequestId !== undefined && previous.clientRequestId !== request.clientRequestId) {
    throw new Error('Remote client request ID is already fixed');
  }
  if (previous?.status === 'completed' || (previous?.status === 'paused' && !request.resumePaused)) return previous;
  const { candidateSha, commandId, stage } = request;
  const current = previous ?? {
    candidateSha, commandId, stage, clientRequestId: request.clientRequestId ?? randomUUID(),
    status: 'dispatching', attempts: 0, remoteJobId: null,
  };
  const identity = Object.freeze({ candidateSha, commandId, clientRequestId: current.clientRequestId });
  const write = (status: RemoteIntent['status'], details: Partial<RemoteIntent> = {}) =>
    fence.fenced(async () => {
      const updated = {
        ...current, status, reason: undefined, paused_from_stage: undefined, ...details,
      };
      await state.writeState(ledgerId, updated);
      return updated;
    });
  const pause = (reason: string) => write('paused', { paused_from_stage: stage, reason });
  const start = async () => {
    // This atomic write intentionally precedes both the remote send and any known job ID.
    previous = await write('dispatching', { attempts: current.attempts + 1 });
    await fence.assertCurrent();
    return transport.launch(identity);
  };
  let reply: RemoteIntentObservation;
  if (previous) {
    await fence.assertCurrent();
    try {
      reply = await transport.query(identity, current.remoteJobId ?? undefined);
    } catch {
      return pause('Remote query failed; manual reconciliation required');
    }
    if (reply?.state === 'not_found' && reply.candidateSha === candidateSha &&
        reply.clientRequestId === identity.clientRequestId && current.remoteJobId === null && current.attempts < 2) {
      reply = await start();
    }
  } else {
    reply = await start();
  }
  const attempts = previous?.attempts ?? current.attempts;
  if (!reply || reply.candidateSha !== candidateSha || reply.clientRequestId !== identity.clientRequestId) {
    return write('paused', { attempts, paused_from_stage: stage, reason: 'Remote response identity mismatch' });
  }
  if (reply.state === 'running' || reply.state === 'completed') {
    if (reply.jobId !== undefined && (!matches(id, reply.jobId) ||
        (current.remoteJobId !== null && current.remoteJobId !== reply.jobId))) {
      return write('paused', { attempts, paused_from_stage: stage, reason: 'Remote job ID mismatch' });
    }
    const remoteJobId = reply.jobId ?? current.remoteJobId;
    if (reply.state === 'running') return write('running', { attempts, remoteJobId });
    if (Number.isInteger(reply.exitCode) && reply.exitCode >= 0 && reply.exitCode <= 255) {
      return write('completed', { attempts, remoteJobId, exitCode: reply.exitCode, evidenceRef: reply.evidenceRef });
    }
  }
  return write('paused', { attempts, paused_from_stage: stage, reason: 'Remote status unknown; manual reconciliation required' });
}

export async function runRemoteIntent(
  repo: string, runId: string, request: RemoteIntentRequest, transport: RemoteIntentTransport, externalFence?: Fence,
): Promise<RemoteIntent> {
  const state = await store(repo);
  const ledgerId = intentId(runId, request);
  if (externalFence) return advanceRemote(state, ledgerId, request, transport, externalFence);
  return withLease(repo, ledgerId, lease => advanceRemote(state, ledgerId, request, transport, lease));
}
