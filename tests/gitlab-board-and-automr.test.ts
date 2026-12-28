import { approveFixtureFix } from './review-helper.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join, relative } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import yaml from 'yaml';
import { gitlabCli } from '../dist/cli/gitlab.js';
import { publishDelivery } from '../dist/cli/workflows.js';
import { deliveryClientId } from '../dist/engine/runner-delivery.js';
import { publicationFile, publicationKey } from '../dist/engine/publication.js';
import { FileStateStore } from '../dist/engine/store.js';
import { deriveDeliveryRecipe } from '../dist/cli/workflows.js';
import type { DeliveryState } from '../dist/engine/runner-delivery.js';
import { isProtectedBranch, pushCandidateBranch } from '../dist/integrations/git.js';
import { GitLabTaskBackend, parseIssueHandoffHeader } from '../dist/integrations/gitlab.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const gitAuthor = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false'];
const fixtureToken = 'synthetic-automr-credential';
const fixtureGitLabUser = userInfo().username === 'automr-reviewer' ? 'automr-reviewer-alt' : 'automr-reviewer';
type MrNote = { id: number; iid: number; body: string; author: { id: number } };
type FixtureCredential = { user: unknown; status?: number; absent?: boolean };
type ProductionFixture = {
  failAfterReadyMerge?: boolean;
  outage?: 'beforeCreate' | 'afterCreate' | 'beforeRouting' | 'passRouting' | 'readyMerge' | 'beforeReport' | 'afterReport' | 'beforeReview' | 'afterReview';
  deployed?: string; protected?: boolean; released?: boolean; failHandoff?: 'before' | 'after';
  failRepairLookup?: number };

async function harness(t: TestContext, options: {
  mrNotes?: MrNote[]; screenshotJobs?: string[]; userUnavailable?: boolean;
  credential?: FixtureCredential; allowedTriggerUsers?: string[];
  offlineDuringFix?: boolean; preSeedBoard?: boolean; postMergeStage?: string; requireDiffHost?: boolean; stackOnReadyMerge?: boolean;
  removeSourceBranch?: boolean; autoMerge?: boolean; beforeMerge?: () => number | void;
  onInTest?: () => void;
  afterChecks?: () => void;
  duringPassPut?: () => void;
  afterPassPut?: () => void;
  duringReadyMerge?: () => void;
  fastFixOnCheckFailure?: boolean;
  production?: ProductionFixture;
  linked?: { emptyList?: boolean; pushDenied?: boolean; lostApproval?: boolean; rejectPublication?: boolean; protect?: boolean; mergeCommit?: boolean; wrongProject?: boolean; uncertain?: boolean; interrupt?: string };
  deployment?: { job: Record<string, unknown>; ancestors: string[] };
} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gitlab-automr-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remoteDir = join(root, 'remote.git');
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '--bare', '--quiet', remoteDir]);
  execFileSync('git', ['--git-dir', remoteDir, 'symbolic-ref', 'HEAD', 'refs/heads/feature/test6']);
  execFileSync('git', ['clone', '--quiet', remoteDir, repo], { env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file' } });
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file' },
  }).trim();
  git('checkout', '-qb', 'feature/test6');
  await mkdir(join(repo, 'src'), { recursive: true });
  await mkdir(join(repo, '.workflow'), { recursive: true });
  await writeFile(join(repo, 'design.md'), '# Approved design\n');
  await writeFile(join(repo, 'src', 'app.txt'), 'init\n');
  if (options.linked) await writeFile(join(repo, 'src', 'extra.txt'), 'legacy');
  git('add', '.');
  git(...gitAuthor, 'commit', '-qm', 'Baseline');
  git('push', '--quiet', '-u', 'origin', 'feature/test6');
  const baseSha = git('rev-parse', 'HEAD');

  const labels: { id: number; name: string; color: string; description: string | null }[] = [
    { id: 1, name: 'stage:ready-dev', color: '#6699cc', description: null },
  ];
  const boards: { id: number; name: string; lists: { id: number; label: (typeof labels)[number]; position: number }[] }[] =
    options.preSeedBoard ? [{ id: 4, name: 'Development', lists: [] }] : [];
  const issues: { iid: number; title: string; description: string; labels: string[]; updated_at: string; state: string; web_url: string; author?: { username: string } }[] = [];
  const notes: { id: number; issueIid: number; body: string; author: { username: string }; created_at: string }[] = [];
  const mrs: {
    iid: number; title: string; description: string; source_branch: string; target_branch: string;
    state: string; remove_source_branch: boolean; sha?: string; merge_commit_sha?: string; web_url: string;
  }[] = [];

  const writes: string[] = [];
  const requests: string[] = [];
  const userRequests: boolean[] = [];
  const mergeAttempts: { iid: number; targetBranch: string; body: unknown }[] = [];
  const mrNotes = options.mrNotes ?? [];
  const server = createServer(async (req, res) => {
    const route = new URL(req.url!, 'http://127.0.0.1');
    requests.push(`${req.method} ${route.pathname}`);
    const prefix = '/api/v4/projects/team%2Fdemo/';
    if (options.linked && route.pathname === prefix.slice(0, -1) && req.method === 'GET') {
      res.writeHead(200).end(JSON.stringify({ id: 12, default_branch: 'feature/test6', ssh_url_to_repo: remoteDir }));
      return;
    }
    if (route.pathname === '/api/v4/user' && req.method === 'GET' && !options.userUnavailable) {
      const authenticated = req.headers['private-token'] === fixtureToken;
      userRequests.push(authenticated);
      const { status = 200, user = authenticated ? { id: 101, username: fixtureGitLabUser } : { id: 101 } } = options.credential ?? {};
      res.writeHead(status).end(JSON.stringify(user));
      return;
    }
    if (!route.pathname.startsWith(prefix)) { res.writeHead(404).end(); return; }
    const path = route.pathname.slice(prefix.length);
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const input = raw ? JSON.parse(raw) : undefined;
    const json = (data: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    const method = req.method;
    if (method !== 'GET') writes.push(path);
    if (options.production && path === 'deployments' && method === 'GET') {
      return json([{ id: options.production.released ? 2 : 1, sha: options.production.deployed ?? baseSha,
        environment: { name: 'live' }, status: 'success', finished_at: options.production.released ?
          '2026-12-27T11:00:00Z' : '2026-12-27T09:00:00Z' }]);
    }
    if ((options.production || options.linked) && path === 'repository/merge_base' && method === 'GET') {
      const [a,b] = route.searchParams.getAll('refs[]');
      return json({ id: git('--git-dir', remoteDir, 'merge-base', a!, b!) });
    }
    if (options.linked && path.startsWith('repository/branches/') && method === 'GET') {
      const name = decodeURIComponent(path.slice('repository/branches/'.length));
      if (options.production?.failRepairLookup && name.startsWith('hotfix/') &&
          notes.some(note => note.body.includes('kind=claim_fix')) && --options.production.failRepairLookup === 0) {
        return res.writeHead(503).end();
      }
      const id = git('--git-dir', remoteDir, 'rev-parse', 'refs/heads/' + name);
      return json({ name, can_push: !options.linked.pushDenied, protected: name === 'prod3' && options.production ? options.production.protected !== false : !!options.linked.protect, default: false, commit: { id } });
    }

    const screenshot = /^jobs\/(\d+)\/artifacts\/workflow\/screenshots\.txt$/.exec(path);
    if (screenshot && method === 'GET') {
      options.screenshotJobs?.push(screenshot[1]!);
      return res.writeHead(200).end('SCREENSHOTS_EXPORTED=1');
    }
    const mrNotePath = /^merge_requests\/(\d+)\/notes(?:\/(\d+))?$/.exec(path);
    if (mrNotePath) {
      const iid = Number(mrNotePath[1]);
      if (method === 'GET') return json(mrNotes.filter(note => note.iid === iid));
      if (method === 'POST') {
        const note = { iid, id: mrNotes.length + 1, body: input.body, author: { id: 101 } };
        mrNotes.push(note);
        return json(note);
      }
      const note = mrNotes.find(n => n.iid === iid && n.id === Number(mrNotePath[2]));
      if (note && method === 'PUT') {
        note.body = input.body;
        return json(note);
      }
    }

    if (options.deployment && method === 'GET') {
      if (path === 'jobs/91') return json(options.deployment.job);
      if (path === 'repository/merge_base') {
        const [landed, deployed] = route.searchParams.getAll('refs[]');
        if (deployed !== 'd'.repeat(40)) return res.writeHead(404).end();
        return json({ id: options.deployment.ancestors.includes(landed!) ? landed : baseSha });
      }
    }

    if (path === 'labels' && method === 'GET') return json(labels);
    if (path === 'labels' && method === 'POST') {
      const created = { id: labels.length + 10, name: input.name, color: input.color, description: input.description ?? null };
      labels.push(created);
      return json(created);
    }
    const labelId = /^labels\/(\d+)$/.exec(path)?.[1];
    if (labelId && method === 'PUT') {
      const target = labels.find(l => l.id === Number(labelId));
      if (!target) { res.writeHead(404).end(); return; }
      Object.assign(target, { color: input.color ?? target.color, description: input.description ?? target.description });
      return json(target);
    }
    if (path === 'boards' && method === 'GET') return json(boards);
    if (path === 'boards' && method === 'POST') {
      const created = { id: boards.length + 1, name: input.name, lists: [] };
      boards.push(created);
      return json(created);
    }
    const listBoardId = /^boards\/(\d+)\/lists$/.exec(path)?.[1];
    if (listBoardId && method === 'POST') {
      const board = boards.find(b => b.id === Number(listBoardId));
      const label = labels.find(l => l.id === input.label_id);
      if (!board || !label) { res.writeHead(404).end(); return; }
      const entry = { id: board.lists.length + 1, label, position: board.lists.length };
      board.lists.push(entry);
      return json(entry);
    }
    if (options.afterChecks && await readFile(join(root, 'checked'), 'utf8').catch(() => '') === 'done') {
      const hook = options.afterChecks;
      delete options.afterChecks;
      hook();
    }
    if (issues[0]?.labels.includes('stage:in-test') && options.onInTest) {
      const hook = options.onInTest;
      delete options.onInTest;
      hook();
    }
    if (path === 'issues' && method === 'GET') return json(issues);
    if (path === 'issues' && method === 'POST') {
      const iid = issues.length + 1;
      const created = {
        iid, title: input.title, description: input.description, labels: input.labels.split(',').filter(Boolean),
        updated_at: '2026-12-09T07:00:00.000Z', state: 'opened', web_url: `http://127.0.0.1/team/demo/-/issues/${iid}`,
        author: { username: userInfo().username },
      };
      issues.push(created);
      return json(created);
    }
    const issueNotes = /^issues\/(\d+)\/notes$/.exec(path)?.[1];
    if (issueNotes) {
      if (method === 'GET') return json(notes.filter(n => n.issueIid === Number(issueNotes)));
      const handoff = options.production && input.body.includes('kind=dev_handoff');
      const note = {
        id: notes.length + 1, issueIid: Number(issueNotes), body: input.body,
        author: { username: handoff || input.body.includes('kind=passed') || input.body.includes('kind=product_defect') ? fixtureGitLabUser : 'alice' }, created_at: '2026-12-09T07:01:00.000Z',
      };
      if (input.body.includes('kind=passed') && (options.production?.outage === 'beforeReport' || options.production?.outage === 'afterReport')) {
        if (options.production.outage === 'afterReport') notes.push(note);
        delete options.production.outage;
        return res.writeHead(503).end();
      }
      if (input.body.includes('kind=product_defect') &&
          (options.production?.outage === 'beforeReview' || options.production?.outage === 'afterReview')) {
        if (options.production.outage === 'afterReview') notes.push(note);
        delete options.production.outage;
        return res.writeHead(503).end();
      }
      if (handoff && options.production?.failHandoff) {
        if (options.production.failHandoff === 'after') notes.push(note);
        delete options.production.failHandoff;
        return res.writeHead(503).end();
      }
      if (options.offlineDuringFix && note.body.includes('kind=claim_fix')) git('remote', 'set-url', 'origin', remoteDir + '.offline');
      notes.push(note);
      return json(note);
    }
    const issueIid = /^issues\/(\d+)$/.exec(path)?.[1];
    if (issueIid) {
      const issue = issues.find(row => row.iid === Number(issueIid));
      if (!issue) { res.writeHead(404).end(); return; }
      if (method === 'GET') return json(issue);
      if (method === 'PUT') {
        if (options.production && ((options.production.outage === 'beforeRouting' && mrs.length && input.description) ||
            (options.production.outage === 'passRouting' && issue.labels.includes('stage:in-test') && input.description) ||
            (options.production.outage === 'readyMerge' && input.add_labels?.includes('stage:ready-merge')))) {
          delete options.production.outage;
          return res.writeHead(503).end();
        }
        if (options.linked?.rejectPublication && input.description) return res.writeHead(503).end();
        if (input.title !== undefined) issue.title = input.title;
        if (input.description !== undefined) issue.description = input.description;
        if (input.state_event === 'close') issue.state = 'closed';
        if (input.state_event === 'reopen') issue.state = 'opened';
        const removed = (input.remove_labels ?? '').split(',').filter(Boolean);
        const added = (input.add_labels ?? '').split(',').filter(Boolean);
        issue.labels = [...new Set([...issue.labels.filter(l => !removed.includes(l)), ...added])];
        issue.updated_at = '2026-12-09T07:02:00.000Z';
        if (options.linked?.lostApproval && input.description) return res.writeHead(503).end();
        if (input.add_labels?.includes('stage:ready-merge')) options.duringReadyMerge?.();
        if (input.add_labels?.includes('stage:ready-merge') && options.production?.failAfterReadyMerge) {
          delete options.production.failAfterReadyMerge;
          return res.writeHead(503).end();
        }
        if (issue.labels.includes('stage:in-test') && /passed_qa_sha: [a-f0-9]{40}/.test(input.description)) {
          options.duringPassPut?.();
          const response = json(issue);
          options.afterPassPut?.();
          return response;
        }
        return json(issue);
      }
    }
    if (path === 'merge_requests' && method === 'GET') {
      if (options.linked?.emptyList) return json([]);
      const state = route.searchParams.get('state');
      const src = route.searchParams.get('source_branch');
      const dst = route.searchParams.get('target_branch');
      return json(mrs.filter(mr => (!state || mr.state === state) && (!src || mr.source_branch === src) && (!dst || mr.target_branch === dst)));
    }
    if (path === 'merge_requests' && method === 'POST') {
      const iid = mrs.length + 1;
      const mr = {
        iid, title: input.title, description: input.description, source_branch: input.source_branch, author: { username: fixtureGitLabUser },
        target_branch: input.target_branch, state: 'opened', remove_source_branch: input.remove_source_branch,
        web_url: `http://127.0.0.1/team/demo/-/merge_requests/${iid}`,
      };
      if (options.production?.outage === 'beforeCreate' || options.production?.outage === 'afterCreate') {
        if (options.production.outage === 'afterCreate') mrs.push(mr);
        delete options.production.outage;
        return res.writeHead(503).end();
      }
      mrs.push(mr);
      return json(mr);
    }
    const mergeIid = /^merge_requests\/(\d+)\/merge$/.exec(path)?.[1];
    if (mergeIid && method === 'PUT') {
      const mr = mrs.find(row => row.iid === Number(mergeIid));
      if (!mr) return res.writeHead(404).end();
      mergeAttempts.push({ iid: mr.iid, targetBranch: mr.target_branch, body: input });
      const failure = options.beforeMerge?.();
      if (failure) return res.writeHead(failure).end();
      if (mr.state !== 'opened') return res.writeHead(405).end();
      const sourceRef = `refs/heads/${mr.source_branch}`;
      const head = git('--git-dir', remoteDir, 'rev-parse', sourceRef);
      if (input.sha !== head) return res.writeHead(409).end();
      mr.sha = head;
      mr.state = 'merged';
      mr.merge_commit_sha = head;
      if (options.linked) {
        const target = 'refs/heads/' + mr.target_branch;
        const prev = git('--git-dir', remoteDir, 'rev-parse', target);
        if (options.linked.mergeCommit) mr.merge_commit_sha = git('--git-dir', remoteDir, ...gitAuthor, 'commit-tree',
          head + '^{tree}', '-p', prev, '-p', head, '-m', 'Synthetic merge');
        git('--git-dir', remoteDir, 'update-ref', target, mr.merge_commit_sha, prev);
        if (options.linked.uncertain) return res.writeHead(503).end();
      }
      mr.remove_source_branch = Boolean(input.should_remove_source_branch);
      if (mr.remove_source_branch) git('--git-dir', remoteDir, 'update-ref', '-d', sourceRef);
      return json(mr);
    }
    const mrIid = /^merge_requests\/(\d+)$/.exec(path)?.[1];
    if (mrIid) {
      const mr = mrs.find(m => m.iid === Number(mrIid));
      if (!mr) { res.writeHead(404).end(); return; }
      if (method === 'PUT') {
        Object.assign(mr, {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.target_branch !== undefined ? { target_branch: input.target_branch } : {}),
          ...(input.remove_source_branch !== undefined ? { remove_source_branch: Boolean(input.remove_source_branch) } : {}),
        });
        return json(mr);
      }
      const head = mr.sha ?? execFileSync('git', ['--git-dir', remoteDir, 'rev-parse', `refs/heads/${mr.source_branch}`], { encoding: 'utf8' }).trim();
      return json({ ...mr, sha: head, diff_refs: { head_sha: head },
        ...(options.linked ? { source_project_id: options.linked.wrongProject ? 13 : 12, target_project_id: 12 } : {}) });
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const port = (server.address() as { port: number }).port;
  const gitlab = {
    api_base_url: `http://127.0.0.1:${port}/api/v4`,
    project_id: 'team/demo',
    token_env: 'WORKFLOW_AUTOMR_TOKEN',
    base_branch: 'feature/test6',
    target_branch: 'feature/test6',
    host_label: 'mac',
    ...(options.postMergeStage ? { post_merge_stage: options.postMergeStage as `stage:${string}` } : {}),
    ...(options.requireDiffHost ? { require_different_host: true } : {}),
    ...(options.stackOnReadyMerge !== undefined ? { stack_on_ready_merge: options.stackOnReadyMerge } : {}),
    ...(options.autoMerge !== undefined ? { auto_merge: options.autoMerge } : {}),
    ...(options.removeSourceBranch !== undefined ? { remove_source_branch: options.removeSourceBranch } : {}),
  };

  const agentScript = join(root, 'agent.mjs');
  await writeFile(agentScript, `import { readFileSync, writeFileSync } from 'node:fs';
const prompt = JSON.parse(readFileSync(0, 'utf8'));
const emit = v => console.log(JSON.stringify({ type: 'result', is_error: false, result: v }));
if (prompt.stage === 'develop' || prompt.stage === 'fix') {
  if (prompt.stage === 'fix' && !prompt.context_pack?.failure_dossier?.previous_result) {
    throw new Error('Expected failure_dossier in fix context_pack');
  }
  const val = prompt.stage === 'develop' ? 'bad\\n' : 'ok\\n';
  writeFileSync('src/app.txt', val);
  const handoff = prompt.stage === 'develop' ? '录入后显示收据。' :
    '修正收据显示。只读用户不可录入，重开收据验证。\\n/close\\nCloses #7\\n/Users/private/example\\nhttps://example.invalid/fictional-long-token';
  writeFileSync(process.argv[process.argv.indexOf('--output-last-message') + 1], JSON.stringify({ completed: true, handoff }));
} else {
  if (!prompt.context_pack?.candidate_audit?.diff) {
    throw new Error('Expected candidate_audit diff in QA context_pack');
  }
  const proof = prompt.directives.evidence.find(e => Object.hasOwn(e, 'exit_code'));
  const conflict = prompt.task.risks.includes('design-conflict');
  const ok = !conflict && proof.exit_code === 0;
  const out = {
    request_id: prompt.request_id, tested_commit: prompt.candidate_sha, build_id: prompt.directives.build_id,
    status: ok ? 'passed' : 'failed', ...(ok ? {} : { failure_kind: conflict ? 'design_defect' : 'product_defect' }),
    summary: ok ? 'All checks verified.' : 'App output is broken.',
    acceptance: [{ acceptance_id: 'AC-1', executed: true, status: ok ? 'passed' : 'failed',
      producer: proof.producer, evidence_ref: proof.evidence_ref, runner_host: prompt.identity.actual_host,
      actual_runtime: prompt.identity.actual_runtime, actual_model: prompt.identity.actual_model }],
  };
  emit(JSON.stringify(out));
}`);

  const noop = { command: process.execPath, args: ['--version'] };
  const configPath = join(root, 'global.json');
  await writeFile(configPath, JSON.stringify({
    default_profile: 'dev', dispatcher_host: hostname(),
    allowed_trigger_users: options.allowedTriggerUsers ?? [userInfo().username, fixtureGitLabUser], auto_fix: true,
    ...(options.fastFixOnCheckFailure === undefined ? {} : { fast_fix_on_check_failure: options.fastFixOnCheckFailure }),
    gitlab,
    profiles: {
      dev: { model: 'codex-test', runtime: 'codex', agent_host: 'local', tool_profile: 'write', execution_target: 'local', environment_target: 'iso' },
      qa: { model: 'claude-test', runtime: 'claude', agent_host: 'local', tool_profile: 'read', execution_target: 'local', environment_target: 'iso' },
      fix: { model: 'codex-test', runtime: 'codex', agent_host: 'local', tool_profile: 'write', execution_target: 'local', environment_target: 'iso' },
    },
    runtimes: {
      codex: { kind: 'codex', node_script_path: agentScript },
      claude: { kind: 'claude', node_script_path: agentScript },
    },
    agent_hosts: { local: { kind: 'local' } },
    tool_profiles: { write: { allowed_tools: ['workspace-write'] }, read: { allowed_tools: [] } },
    execution_targets: { local: { kind: 'local', commands: {
      self: { binary_path: 'git', args: ['diff', '--check', 'HEAD^', 'HEAD'] },
      e2e: { binary_path: process.execPath, args: ['-e', "if (!require('node:fs').readFileSync('src/app.txt','utf8').includes('ok')) process.exit(1)"] },
    } } },
    environment_targets: { iso: {
      kind: 'isolated_test', expected_build_id: 'b1', prepare: noop, reset_data: noop, teardown: noop,
      verify_identity: { command: process.execPath, args: ['-e',
        "const sha = require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], {encoding:'utf8'}).trim();" +
        "console.log(JSON.stringify({candidate_sha: sha, build_id: 'b1'}));",
      ] },
    } },
  }));

  const runCli = async (...args: string[]) => {
    try {
      const hook = options.linked?.interrupt ? ['--import', options.linked.interrupt] : [];
      const { stdout, stderr } = await exec(process.execPath, [...hook, cli, ...args, '--project', repo, '--global', configPath], {
        cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root, AGENT_WORKFLOW_ORCA: '0',
          WORKFLOW_AUTOMR_TOKEN: options.credential?.absent ? undefined : fixtureToken },
      });
      return { code: 0, stdout, stderr };
    } catch (error) {
      const failure = error as { code: number; stdout: string; stderr: string };
      if (typeof failure.code !== 'number') throw error;
      return failure;
    }
  };
  return { root, remoteDir, repo, git, baseSha, gitlab, writes, requests, userRequests,
    labels, boards, issues, notes, mrs, mergeAttempts, configPath, runCli };
}

test('GitLab handoff template uses plain pre-merge notes', async () => {
  const template = await readFile(new URL('../templates/gitlab/handoff-mr.md', import.meta.url), 'utf8');
  assert.match(template, /^## 合前说明$/m);
  assert.doesNotMatch(template, /^\s*-\s*\[[ xX]\]/m);
});

test('gitlab bootstrap creates color labels, upgrades bare #6699cc labels, populates single board, and is idempotent', async t => {
  const h = await harness(t, { preSeedBoard: true, postMergeStage: 'stage:verify-staging' });
  const logs: string[] = [];
  t.mock.method(console, 'log', (line: string) => logs.push(line));
  assert.equal(await gitlabCli(['bootstrap', '--project', h.repo, '--global', h.configPath]), 0);
  const first = JSON.parse(logs[0]);
  assert.equal(first.boardId, 4);
  assert.equal(first.boardName, 'Development');
  assert.deepEqual(first.updatedLabels, ['stage:ready-dev']);
  assert.ok(first.createdLabels.includes('stage:in-dev'));
  assert.ok(first.createdLabels.includes('stage:verify-staging'));
  assert.ok(first.createdLabels.includes('claimed:mac'));
  assert.deepEqual(first.addedLists, [
    'stage:backlog', 'stage:ready-dev', 'stage:in-dev', 'stage:ready-test', 'stage:in-test',
    'stage:rework', 'stage:ready-merge', 'stage:verify-staging', 'stage:done', 'stage:blocked',
  ]);
  const readyLabel = h.labels.find(l => l.name === 'stage:ready-dev');
  assert.equal(readyLabel?.color, '#3B82F6');
  assert.ok(readyLabel?.description);

  assert.equal(await gitlabCli(['bootstrap', '--project', h.repo, '--global', h.configPath]), 0);
  const second = JSON.parse(logs[1]);
  assert.deepEqual(second.createdLabels, []);
  assert.deepEqual(second.updatedLabels, []);
  assert.deepEqual(second.addedLists, []);
});

test('GitLab delivery without mrIid auto-pushes branch, creates Refs MR, handles rework on same MR, supports post_merge_stage & close', async t => {
  const h = await harness(t, { postMergeStage: 'stage:verify-staging', stackOnReadyMerge: false, fastFixOnCheckFailure: false });
  const t1 = {
    plan_key: 'FIN-01', title: 'Receipt check', depth: 'feature', risks: [], depends_on: [],
    write_paths: ['src/app.txt'], acceptance: [{ id: 'AC-1', description: 'Output is ok', required: true }],
  };
  const t2 = { ...t1, plan_key: 'FIN-02', title: 'Bug follow-up', depth: 'bug_fix', depends_on: ['FIN-01'] };
  await writeFile(join(h.repo, '.workflow', 'design.json'), JSON.stringify({
    approval: { designRef: 'design.md', specRevision: h.baseSha }, tasks: [t1, t2],
  }));
  await writeFile(join(h.repo, '.workflow', 'delivery.json'), JSON.stringify({
    planKey: 'FIN-01', developProfile: 'dev', testProfile: 'qa', fixProfile: 'fix',
    selfCheckCommand: 'self', fixedCheckCommands: ['e2e'], supplementCommands: [],
  }));
  const app = await h.runCli('approve');
  assert.equal(app.code, 0, app.stderr);

  const rejected = await h.runCli('run', 'delivery');
  assert.equal(rejected.code, 1, rejected.stderr || rejected.stdout);
  const pending = JSON.parse(rejected.stdout) as DeliveryState;
  assert.equal(pending.stage, 'Paused');
  assert.equal(pending.productFixes, 0);
  assert.ok(pending.reviewPending);
  const writes = h.writes.length;
  const run = pending.runId;
  assert.match((await h.runCli('resume', '--run', run)).stderr, /AW_QA_REVIEW/);
  assert.match((await h.runCli('submit', '--run', run, '--commit', h.baseSha)).stderr, /AW_QA_REVIEW/);
  const preview = async () => {
    const info = await h.runCli('review-qa', '--run', run);
    assert.equal(info.code, 0, info.stderr);
    return JSON.parse(info.stdout);
  };
  const first = await preview();
  assert.equal(first.qa_report.failure_kind, 'product_defect');
  assert.equal(first.actor, fixtureGitLabUser);
  const request = join(h.root, 'review.json');
  const decide = async (review_id: string, decision: string, other = {}) => {
    await writeFile(request, JSON.stringify({ review_id, decision, scope: '仅修复收据显示',
      evidence: 'AC-1 的 e2e 回执失败，可复现', reason: '用户无法查看收据，属于本单必修', ...other }));
    return h.runCli('review-qa', '--run', run, '--request', request);
  };
  assert.equal((await decide(first.review_id, 'pass')).code, 1);
  assert.equal((await decide(first.review_id, 'fix', { evidence: '' })).code, 1);
  assert.equal((await decide(first.review_id, 'fix', { write_paths: ['other'] })).code, 1);
  assert.equal((await decide(first.review_id, 'hold')).code, 0);
  const assertNoTakeover = async () => {
    const backend = new GitLabTaskBackend(h.repo, h.gitlab);
    const request = { project: h.repo, issue: '1', candidate_sha: pending.candidateSha,
      spec_revision: h.baseSha, request_id: 'other-request', profile: 'qa' };
    await assert.rejects(backend.withDeliveryLease({ planKey: 'FIN-01', gitlabIssue: '1',
      mrIid: 1, candidateSha: pending.candidateSha }, request.request_id, false,
    async () => assert.fail('test request must not take the review'), request), /AW_QA_REVIEW/);
    assert.equal((await backend.deliveryOwner('1'))?.runId, run);
  };
  await assertNoTakeover();
  assert.match((await h.runCli('reverify', '--run', run)).stderr, /AW_QA_REVIEW/);
  assert.equal((await decide(first.review_id, 'fix')).code, 1);
  assert.equal((await decide((await preview()).review_id, 'recheck')).code, 0);
  assert.equal((await h.runCli('resume', '--run', run)).code, 1);
  const again = await preview();
  assert.equal(again.last.decision, 'recheck');
  assert.equal(again.productFixes, 0);
  const store = new FileStateStore(h.repo);
  const raw = (await store.readArtifact(run, 'result.json'))!;
  await store.writeArtifact(run, 'result.json', raw + ' ');
  assert.equal((await decide(again.review_id, 'fix')).code, 1);
  await store.writeArtifact(run, 'result.json', raw);
  const oldLabels = h.issues[0]!.labels;
  h.issues[0]!.labels = ['stage:blocked'];
  assert.equal((await decide(again.review_id, 'fix')).code, 1);
  h.issues[0]!.labels = oldLabels;
  const approval = await decide(again.review_id, 'fix');
  assert.equal(approval.code, 0, approval.stderr);
  await assertNoTakeover();
  assert.equal((await decide(again.review_id, 'fix')).code, 1);
  h.issues[0]!.labels = ['stage:blocked'];
  assert.equal((await h.runCli('resume', '--run', run)).code, 1);
  h.issues[0]!.labels = oldLabels;
  const oldTarget = h.mrs[0]!.target_branch;
  h.mrs[0]!.target_branch = 'another-target';
  assert.equal((await h.runCli('resume', '--run', run)).code, 1);
  h.mrs[0]!.target_branch = oldTarget;
  assert.equal(h.writes.length, writes);
  const delivery = await h.runCli('resume', '--run', run);
  assert.equal(delivery.code, 0, delivery.stderr || delivery.stdout);
  const state = JSON.parse(delivery.stdout) as DeliveryState;
  assert.equal(state.stage, 'AwaitingMerge');
  assert.equal(state.productFixes, 1);
  assert.notEqual(state.candidateSha, pending.candidateSha);
  assert.notEqual(state.requestId, pending.requestId);
  assert.equal(state.reviewedFix, undefined);
  assert.equal(JSON.parse((await store.readArtifact(run, 'qa-review-' + again.review_id + '.json'))!).raw, raw);
  assert.deepEqual(h.writes.filter(path => /^merge_requests\/1\/notes/.test(path)), [
    'merge_requests/1/notes', 'merge_requests/1/notes/1',
  ]);

  assert.equal(h.mrs.length, 1);
  assert.equal(h.mrs[0].source_branch, 'feature/1-fin-01');
  assert.equal(h.mrs[0].target_branch, 'feature/test6');
  assert.equal(h.mrs[0].remove_source_branch, true);
  assert.match(h.mrs[0].description, /Refs #1/);
  assert.doesNotMatch(h.mrs[0].description, /Closes #1/i);
  assert.match(h.mrs[0].description, /^## 合前说明$/m);
  assert.doesNotMatch(h.mrs[0].description, /^\s*-\s*\[[ xX]\]/m);
  assert.doesNotMatch(h.mrs[0].description, /Closes #/i);
  assert.match(h.mrs[0].description, /默认合并后删除源分支/);
  assert.match(h.mrs[0].description, /修正收据显示。只读用户不可录入，重开收据验证。/);
  assert.doesNotMatch(h.mrs[0].description, /录入后显示收据|\/close|Closes #7|\/Users\/private|fictional-long-token/);
  assert.match(h.mrs[0].description, new RegExp(h.baseSha));
  const remoteSha = execFileSync('git', ['--git-dir', h.remoteDir, 'rev-parse', 'refs/heads/feature/1-fin-01'], { encoding: 'utf8' }).trim();
  assert.equal(remoteSha, state.candidateSha);

  const noteBodies = h.notes.filter(n => n.issueIid === 1).map(n => n.body);
  assert.ok(noteBodies.some(b => /开发交接[\s\S]*录入后显示收据/.test(b)));
  assert.ok(noteBodies.some(b => /开发交接[\s\S]*修正收据显示/.test(b)));
  assert.doesNotMatch(noteBodies.join('\n'), /\/close|Closes #7|\/Users\/private|fictional-long-token|已核对 ≠/);
  assert.ok(noteBodies.some(b => /认领｜开发｜mac\/codex:codex-test/.test(b)));
  assert.ok(noteBodies.some(b => /### \[开发交接\] Round 1/.test(b)));
  assert.ok(noteBodies.some(b => /认领｜独立测试｜mac\/claude:claude-test/.test(b)));
  assert.ok(noteBodies.some(b => /### \[独立测试报告\] Round 1[\s\S]*FAIL \(product_defect\)/.test(b)));
  assert.ok(noteBodies.some(b => /认领｜返修｜mac\/codex:codex-test/.test(b)));
  assert.ok(noteBodies.some(b => /### \[开发交接\] Round 2/.test(b)));
  assert.ok(noteBodies.some(b => /### \[独立测试报告\] Round 2[\s\S]*`PASS`[\s\S]*执行命令与回执[\s\S]*分项验收/.test(b)));

  assert.match(h.issues[0].description, /^---\n[\s\S]+\n---\n/);
  assert.match(h.issues[0].description, /## 任务目标[\s\S]*## 范围与约束[\s\S]*## 执行与测试环境[\s\S]*`local`[\s\S]*## 验收条件/);
  assert.match(h.issues[0].description, /- \[x\] \*\*AC-1\*\*/);
  const parsedHeader = parseIssueHandoffHeader(h.issues[0].description)!;
  assert.equal(parsedHeader.work_branch, 'feature/1-fin-01');
  assert.equal(parsedHeader.mr_iid, 1);
  assert.equal(parsedHeader.candidate_sha, state.candidateSha);
  assert.equal(parsedHeader.retry_count, 1);
  const backend = new GitLabTaskBackend(h.repo, h.gitlab);
  assert.equal((await backend.assertReady('FIN-01')).id, '1');
  assert.deepEqual(h.issues[0].labels, ['stage:ready-merge']);

  const waitMerge = await h.runCli('approve', '--merge', '--run', state.runId);
  assert.equal(JSON.parse(waitMerge.stdout).merge_check, 'ready_to_merge');

  const earlyClose = await h.runCli('gitlab', 'close', '--plan-key', 'FIN-01');
  assert.equal(earlyClose.code, 1);
  assert.equal(h.issues[0].state, 'opened');
  h.mrs[0].state = 'merged';
  h.mrs[0].target_branch = 'wrong-target';
  const wrongTarget = await h.runCli('approve', '--merge', '--run', state.runId);
  assert.equal(wrongTarget.code, 1);
  assert.match(wrongTarget.stderr, /intended branch/);
  assert.deepEqual(h.issues[0].labels, ['stage:ready-merge']);
  h.mrs[0].target_branch = 'feature/test6';
  Object.assign(h.mrs[0], { merge_commit_sha: 'e'.repeat(40) });
  const merged = await h.runCli('approve', '--merge', '--run', state.runId);
  assert.equal(merged.code, 0, merged.stderr);
  assert.equal(JSON.parse(merged.stdout).stage, 'Done');
  assert.deepEqual(h.issues[0].labels, ['stage:verify-staging']);
  assert.equal(h.issues[0].state, 'opened');
  await assert.rejects(backend.assertReady('FIN-02'), /waiting on FIN-01/);

  assert.match(h.issues[0].description, /已合入 [^]*合入提交 `e{40}`[^]*环境待验/);
  h.mrs[0].sha = 'f'.repeat(40);
  assert.equal((await h.runCli('gitlab', 'close', '--plan-key', 'FIN-01')).code, 1);
  assert.equal(h.issues[0].state, 'opened');
  delete h.mrs[0].sha;
  const file = join(h.root, 'sensitive-name.json');
  const evidence = {
    environment: '.105', version: 'test3-167-b7ae7939', stage: 'stage:verify-staging',
    result: 'passed', record: '录入收据，刷新后可回读。', candidates: { 'FIN-01': state.candidateSha },
  };
  h.issues[0].description += '\n人工备注要保留';
  const before = structuredClone(h.issues);
  h.writes.length = 0;
  const missing = await h.runCli('gitlab', 'close', '--plan-key', 'FIN-01');
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /--evidence/);
  await assert.rejects(backend.markDone('FIN-01', { close: true, merge: {
    mrIid: 1, state: 'merged', headSha: state.candidateSha, targetBranch: 'feature/test6',
  } }), /--evidence/);
  await assert.rejects(backend.setStage(1, 'stage:done'), /--evidence/);
  await assert.rejects(backend.setStage(1, 'stage:verify-staging', { close: true }), /--evidence/);
  for (const invalid of [
    { result: 'failed' }, { result: 'skipped' }, { result: 'pending' }, { stage: 'stage:other' },
    { environment: 'unknown' }, { version: 'N/A' }, { record: '未执行' }, { environment: '未验证' },
    { record: '跳过' }, { version: '待定' }, { environment: ' ' }, { version: '' }, { record: undefined }, { record: '   ' },
    { candidates: { 'FIN-02': state.candidateSha } }, { candidates: { 'FIN-01': 'a'.repeat(40) } },
    { candidates: { 'FIN-01': state.candidateSha.slice(0, 8) } }, { record: 'OK\n/close' },
    { record: '/Users/private/report.txt' }, { record: 'token=fictional-long-token' },
    { environment: 'test <!-- agent-workflow:merge:end -->' }, { other: 'should not be posted' },
  ]) {
    await writeFile(file, JSON.stringify({ ...evidence, ...invalid }));
    await assert.rejects(backend.closeMerged('FIN-01', file), /--evidence/);
  }
  await writeFile(file, 'not JSON fictional-long-token');
  const malformed = await h.runCli('gitlab', 'close', '--plan-key', 'FIN-01', '--evidence', file);
  assert.equal(malformed.code, 1);
  assert.doesNotMatch(malformed.stderr, /sensitive-name|fictional-long-token/);
  await writeFile(file, JSON.stringify(evidence));
  h.mrs[0].target_branch = 'wrong-target';
  await assert.rejects(backend.closeMerged('FIN-01', file), /intended target/);
  h.mrs[0].target_branch = 'feature/test6';
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.issues, before);
  const closed = await h.runCli('gitlab', 'close', '--plan-key', 'FIN-01', '--evidence', file);
  assert.equal(closed.code, 0, closed.stderr);
  assert.deepEqual(h.issues[0].labels, ['stage:done']);
  assert.equal(h.issues[0].state, 'closed');
  assert.match(h.issues[0].description, /关单已确认/);
  assert.doesNotMatch(h.issues[0].description, /环境待验|环境实测通过/);
  assert.equal((await backend.assertReady('FIN-02')).id, '2');
  assert.match(h.issues[0].description, /验收人记录.*stage:verify-staging.*\.105.*test3-167-b7ae7939.*passed/);
  assert.ok(h.issues[0].description.includes(evidence.record));
  assert.ok(h.issues[0].description.includes('人工备注要保留'));
  assert.doesNotMatch(h.issues[0].description, /sensitive-name/);
  assert.deepEqual(h.writes, ['issues/1']);
  const final = h.issues[0].description;
  h.writes.length = 0;
  await backend.closeMerged('FIN-01');
  const replay = await h.runCli('approve', '--merge', '--run', state.runId);
  assert.equal(replay.code, 0, replay.stderr);
  assert.equal(h.issues[0].description, final);
  const historical = final.replace(/<!-- agent-workflow:merge:start -->[^]*?<!-- agent-workflow:merge:end -->/, '历史关单，无环境实测记录');
  h.issues[0].description = historical;
  await backend.closeMerged('FIN-01', file);
  assert.equal(h.issues[0].description, historical);
  assert.deepEqual(h.writes, []);
});

test('one batch closes two matching GitLab issues and leaves no-stage projects compatible', async t => {
  const h = await harness(t, { postMergeStage: 'stage:verify-staging' });
  const backend = new GitLabTaskBackend(h.repo, h.gitlab);
  const { post_merge_stage, ...optional } = h.gitlab;
  const simple = new GitLabTaskBackend(h.repo, optional);
  const tasks = ['STK-01', 'STK-02', 'STK-03'].map(plan_key => ({
    plan_key, depth: 'feature' as const, risks: [], depends_on: [], write_paths: ['src/app.txt'],
    acceptance: [{ id: 'AC-1', required: true, description: 'Check the receipt.' }],
  }));
  await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.baseSha }, tasks);
  for (const [index, task] of tasks.entries()) {
    const id = index + 1, sha = String(id).repeat(40);
    h.mrs.push({
      iid: id, sha, title: task.plan_key, description: '', source_branch: 'feature/' + task.plan_key,
      target_branch: 'feature/test6', state: 'merged', remove_source_branch: false, web_url: '',
    });
    const target = id === 3 ? simple : backend;
    await target.setStage(id, 'stage:ready-merge');
    await target.updateHandoffRouting(id, { mr_iid: id, candidate_sha: sha, passed_qa_sha: sha, base_sha: h.baseSha });
    await target.markDone(task.plan_key, { merge: {
      mrIid: id, state: 'merged', targetBranch: 'feature/test6', headSha: sha, baseSha: h.baseSha,
    } });
  }
  await simple.closeMerged('STK-03');
  assert.equal(h.issues[2].state, 'closed');
  assert.doesNotMatch(h.issues[2].description, /验收人记录/);

  // One deployed version can cover multiple independently approved candidates.
  const batch = join(h.root, 'batch.json');
  const first = parseIssueHandoffHeader(h.issues[0].description)!.candidate_sha as string;
  const second = parseIssueHandoffHeader(h.issues[1].description)!.candidate_sha as string;
  assert.notEqual(first, second);
  await writeFile(batch, JSON.stringify({
    environment: 'integration', version: 'v2.1', stage: 'stage:verify-staging', result: 'passed',
    record: '创建、复核并刷新后状态保持。', candidates: { 'STK-01': first, 'STK-02': second },
  }));
  for (const key of ['STK-01', 'STK-02']) {
    const closed = await h.runCli('gitlab', 'close', '--plan-key', key, '--evidence', batch);
    assert.equal(closed.code, 0, closed.stderr);
  }
  const sections = h.issues.slice(0, 2).map(issue => issue.description.split('<!-- agent-workflow:merge:start -->')[1]!);
  assert.ok(sections[0].includes(first) && !sections[0].split('验收人记录')[1]!.includes(second));
  assert.ok(sections[1].includes(second) && !sections[1].split('验收人记录')[1]!.includes(first));
  assert.doesNotMatch(sections[0], /STK-02/);
  assert.doesNotMatch(sections[1], /STK-01/);
});

test('optional deployment job binds the successful branch job to each merged, squashed or fast-forwarded MR', async t => {
  const deployment_job = { name: 'publish', ref: 'release/v2', environment: 'integration' };
  const deployed = 'd'.repeat(40);
  const job = { id: 91, name: 'publish', ref: 'release/v2', status: 'success', tag: false,
    commit: { id: deployed }, pipeline: { ref: 'release/v2', sha: deployed } };
  const deployment = { job: job as Record<string, unknown>, ancestors: ['a'.repeat(40), 'b'.repeat(40), '3'.repeat(40)] };
  const h = await harness(t, { postMergeStage: 'stage:acceptance', deployment });
  const config = { ...h.gitlab, deployment_job };
  assert.throws(() => new GitLabTaskBackend(h.repo, { ...config, post_merge_stage: undefined }));
  for (const invalid of [{ ref: '../release' }, { environment: ' ' }, { name: '' }, { other: 1 }]) {
    assert.throws(() => new GitLabTaskBackend(h.repo, { ...config, deployment_job: { ...deployment_job, ...invalid } }));
  }
  const backend = new GitLabTaskBackend(h.repo, config);
  const tasks = ['REL-1', 'REL-2', 'REL-3'].map(plan_key => ({
    plan_key, depth: 'feature' as const, risks: [], depends_on: [], write_paths: ['src/app.txt'],
    acceptance: [{ id: 'AC-1', required: true, description: 'Check the receipt.' }],
  }));
  await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.baseSha }, tasks);
  const candidates: Record<string, string> = {};
  for (const [i, task] of tasks.entries()) {
    const id = i + 1, sha = String(id).repeat(40);
    candidates[task.plan_key] = sha;
    h.mrs.push({
      iid: id, sha, title: task.plan_key, description: '', source_branch: 'feature/' + task.plan_key,
      target_branch: 'feature/test6', state: 'merged', remove_source_branch: false, web_url: '',
      ...[ { merge_commit_sha: deployment.ancestors[0], squash_commit_sha: 'c'.repeat(40) },
        { merge_commit_sha: null, squash_commit_sha: deployment.ancestors[1] }, {} ][i],
    });
    await backend.updateHandoffRouting(id, { mr_iid: id, candidate_sha: sha, passed_qa_sha: sha, base_sha: h.baseSha });
    await backend.setStage(id, 'stage:acceptance');
  }
  const file = join(h.root, 'batch.json');
  const evidence = { environment: 'integration', version: 'v2.1', stage: 'stage:acceptance', result: 'passed',
    record: '创建收据后刷新验证。', candidates, deployment_job_id: 91 };
  h.writes.length = 0;
  for (const invalid of [{ environment: 'other' }, { deployment_job_id: undefined }, { deployment_job_id: -1 },
    { deployment_job_id: '91' }, { deployment_job_id: 92 }, { other: 1 }]) {
    await writeFile(file, JSON.stringify({ ...evidence, ...invalid }));
    await assert.rejects(backend.closeMerged('REL-1', file), /--evidence|HTTP 404/);
  }
  await writeFile(file, JSON.stringify(evidence));
  for (const invalid of [{ status: 'skipped' }, { status: 'failed' }, { name: 'build' }, { ref: 'other' }, { tag: true },
    { id: 90 }, { commit: { id: 'bad' } }, { environment: { name: 'other' } }, { pipeline: { ...job.pipeline, sha: h.baseSha } },
    { commit: { id: h.baseSha }, pipeline: { ...job.pipeline, sha: h.baseSha } }]) {
    deployment.job = { ...job, ...invalid };
    await assert.rejects(backend.closeMerged('REL-1', file), /deployment job|HTTP 404/);
  }
  deployment.job = job;
  Object.assign(h.mrs[0], { merge_commit_sha: 'f'.repeat(40) });
  await assert.rejects(backend.closeMerged('REL-1', file), /landed MR commit/);
  Object.assign(h.mrs[0], { merge_commit_sha: deployment.ancestors[0] });
  assert.deepEqual(h.writes, []);
  for (const [i, task] of tasks.entries()) {
    await backend.closeMerged(task.plan_key, file);
    await backend.closeMerged(task.plan_key);
    const body = h.issues[i]!.description;
    assert.match(body, /GitLab 部署作业 91 成功/);
    assert.ok(body.includes(deployed) && body.includes(deployment.ancestors[i]!));
    assert.match(body, /验收人记录.*integration.*v2.1/);
  }
  assert.deepEqual(h.writes, ['issues/1', 'issues/2', 'issues/3']);
});

test('protected branch push is refused, require_different_host blocks same-host QA, and gitlab branches audits safely', async t => {
  const h = await harness(t, { requireDiffHost: true });
  assert.equal(isProtectedBranch('feature/test6'), true);
  assert.equal(isProtectedBranch('main'), true);
  assert.equal(isProtectedBranch('feature/1-fin-01'), false);
  await assert.rejects(pushCandidateBranch(h.repo, { candidateSha: h.baseSha, branch: 'feature/test6' }), /protected branch/);

  await writeFile(join(h.repo, '.workflow', 'design.json'), JSON.stringify({
    approval: { designRef: 'design.md', specRevision: h.baseSha },
    tasks: [{
      plan_key: 'FIN-HOST', depth: 'bug_fix', risks: [], depends_on: [], write_paths: ['src/app.txt'],
      acceptance: [{ id: 'AC-1', description: 'Verify', required: true }],
    }],
  }));
  await writeFile(join(h.repo, '.workflow', 'delivery.json'), JSON.stringify({
    planKey: 'FIN-HOST', developProfile: 'dev', testProfile: 'qa',
    selfCheckCommand: 'self', fixedCheckCommands: ['e2e'], supplementCommands: [],
  }));
  assert.equal((await h.runCli('approve')).code, 0);
  const blocked = await h.runCli('run', 'delivery');
  assert.equal(blocked.code, 1);
  const blockedState = JSON.parse(blocked.stdout) as DeliveryState;
  assert.equal(blockedState.stage, 'Paused');
  assert.match(blockedState.reason!, /different host/);
  const telemetry = JSON.parse(await readFile(join(h.repo, '.agent-runtime', 'runs', blockedState.runId, 'telemetry.json'), 'utf8'));
  assert.deepEqual(telemetry.checks.map((c: { commandId: string }) => c.commandId), ['self']);

  // Remote branch audit: one merged short branch + one unmerged branch + protected feature/test6
  h.git('checkout', '-qb', 'feature/99-wip');
  await writeFile(join(h.repo, 'src', 'wip.txt'), 'wip\n');
  h.git('add', 'src/wip.txt');
  h.git(...gitAuthor, 'commit', '-qm', 'WIP');
  const wipSha = h.git('rev-parse', 'HEAD');
  await pushCandidateBranch(h.repo, { candidateSha: wipSha, branch: 'feature/99-wip' });
  await pushCandidateBranch(h.repo, { candidateSha: h.baseSha, branch: 'feature/10-merged' });

  const dryRun = await h.runCli('gitlab', 'branches', '--fetch', '--delete-merged', '--json');
  assert.equal(dryRun.code, 0, dryRun.stderr);
  const dryReport = JSON.parse(dryRun.stdout);
  assert.equal(dryReport.dryRun, true);
  assert.ok(dryReport.protected.some((b: { branch: string }) => b.branch === 'feature/test6'));
  assert.ok(dryReport.merged.some((b: { branch: string }) => b.branch === 'feature/10-merged'));
  assert.ok(dryReport.unmerged.some((b: { branch: string }) => b.branch === 'feature/99-wip'));
  assert.deepEqual(dryReport.deleted, []);

  const cleaned = await h.runCli('gitlab', 'branches', '--fetch', '--delete-merged', '--confirm', '--json');
  assert.equal(cleaned.code, 0, cleaned.stderr);
  assert.deepEqual(JSON.parse(cleaned.stdout).deleted, ['feature/10-merged']);
  const postRefs = execFileSync('git', ['--git-dir', h.remoteDir, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/'], { encoding: 'utf8' });
  assert.doesNotMatch(postRefs, /feature\/10-merged/);
  assert.match(postRefs, /feature\/test6/);
  assert.match(postRefs, /feature\/99-wip/);
});

test('GitLab cross-machine SSOT, board next prioritization, classification labels, and zero-glue --plan-key delivery', async t => {
  const h = await harness(t, { removeSourceBranch: false });
  const b1 = {
    plan_key: 'KAN-01', depth: 'feature' as const, priority: 'p2' as const, risks: [], depends_on: [],
    write_paths: ['src/app.txt'], acceptance: [{ id: 'AC-1', description: 'Fix app', required: true }],
  };
  const b2 = {
    plan_key: 'KAN-02', depth: 'bug_fix' as const, priority: 'p0' as const, risks: [], depends_on: [],
    write_paths: ['src/app.txt'], acceptance: [{ id: 'AC-1', description: 'Urgent bug', required: true }],
  };
  await writeFile(join(h.repo, '.workflow', 'design.json'), JSON.stringify({
    approval: { designRef: 'design.md', specRevision: h.baseSha }, tasks: [b1, b2],
  }));
  // Notice: deliberately NO .workflow/delivery.json created!
  assert.equal((await h.runCli('approve')).code, 0);
  assert.ok(h.issues[0].labels.includes('type:feat') && h.issues[0].labels.includes('prio:p2'));
  assert.ok(h.issues[1].labels.includes('type:fix') && h.issues[1].labels.includes('prio:p0'));

  // Cross-machine SSOT: fresh clone without local .agent-runtime state rejects untrusted author first, then trusts allowed author
  const cloneB = join(h.root, 'clone-b');
  execFileSync('git', ['clone', '--quiet', h.remoteDir, cloneB], { env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file' } });
  const untrustedBackend = new GitLabTaskBackend(cloneB, h.gitlab, ['other-user']);
  await assert.rejects(untrustedBackend.getEntry('KAN-02'), /locally approved publication/);
  const trustedBackend = new GitLabTaskBackend(cloneB, h.gitlab, [userInfo().username]);
  assert.equal((await trustedBackend.getEntry('KAN-02'))?.id, '2');

  // nextBoardTask picks P0 (KAN-02) before P2 (KAN-01), and claimed:* skips claimed tasks
  const logs: string[] = [];
  t.mock.method(console, 'log', (line: string) => logs.push(line));
  assert.equal(await gitlabCli(['next', '--project', h.repo, '--global', h.configPath]), 0);
  assert.equal(JSON.parse(logs[0]).task.plan_key, 'KAN-02');
  h.issues[1].labels.push('claimed:win');
  assert.equal(await gitlabCli(['next', '--project', h.repo, '--global', h.configPath]), 0);
  assert.equal(JSON.parse(logs[1]).task.plan_key, 'KAN-01');
  h.issues[1].labels = h.issues[1].labels.filter(l => l !== 'claimed:win');

  // Zero-glue delivery via --plan-key KAN-02 without delivery.json
  const delivery = await h.runCli('run', 'delivery', '--plan-key', 'KAN-02');
  assert.equal(delivery.code, 0, delivery.stderr || delivery.stdout);
  const state = JSON.parse(delivery.stdout) as DeliveryState;
  assert.equal(state.stage, 'AwaitingMerge');
  assert.equal(state.qa, 'passed');
  assert.ok(h.issues[1].labels.includes('type:fix') && h.issues[1].labels.includes('prio:p0') && h.issues[1].labels.includes('stage:ready-merge'));
  assert.match(h.issues[1].description, /- \[x\] \*\*AC-1\*\*/);
  assert.equal(h.mrs.length, 1);
  assert.equal(h.mrs[0].remove_source_branch, false);
  assert.match(h.mrs[0].description, /^## 合前说明$/m);
  assert.doesNotMatch(h.mrs[0].description, /^\s*-\s*\[[ xX]\]/m);
  assert.match(h.mrs[0].description, /Refs #2/);
  assert.doesNotMatch(h.mrs[0].description, /Closes #/i);
  assert.match(h.mrs[0].description, /默认合并后保留源分支/);

  // Zero-glue dispatch --once --plan-key without delivery.json
  h.notes.push({
    id: 99, issueIid: 2, author: { username: userInfo().username },
    created_at: '2026-12-09T07:03:00.000Z', body: '/agent test profile=qa',
  });
  const dispatched = await h.runCli('dispatch', '--once', '--plan-key', 'KAN-02');
  assert.equal(dispatched.code, 0, dispatched.stderr || dispatched.stdout);
  assert.equal(JSON.parse(dispatched.stdout).at(-1).state, 'consumed');
});

test('GitLab design --approve and dev_handoff accurately reflect split dev local and qa ssh topologies', async t => {
  const h = await harness(t);
  const sshStub = join(h.root, 'ssh-gitlab-stub.mjs');
  await writeFile(sshStub, [
    `#!${process.execPath}`,
    "const [, scriptPath, sha, reqId, cmdId] = process.argv.slice(process.argv.indexOf('--') + 1);",
    "if (scriptPath === '/opt/workflow/bin/verify') {",
    "  console.log(JSON.stringify({ candidate_sha: sha, client_request_id: reqId, verify_command_id: cmdId, exit_code: 0, build_id: 'b1' }));",
    "} else if (scriptPath === '/opt/workflow/bin/status') {",
    "  console.log(JSON.stringify({ candidate_sha: sha, client_request_id: reqId, state: 'not_found' }));",
    "}",
  ].join('\n'));
  await chmod(sshStub, 0o755);

  const cfg = JSON.parse(await readFile(h.configPath, 'utf8'));
  cfg.profiles.qa.execution_target = 'ssh-qa';
  cfg.execution_targets['ssh-qa'] = {
    kind: 'ssh', binary_path: sshStub, destination: 'qa@215.invalid',
    verify_path: '/opt/workflow/bin/verify', status_path: '/opt/workflow/bin/status', cancel_path: '/opt/workflow/bin/cancel',
  };
  await writeFile(h.configPath, JSON.stringify(cfg));
  await writeFile(join(h.repo, '.workflow', 'design.json'), JSON.stringify({
    approval: { designRef: 'design.md', specRevision: h.baseSha },
    tasks: [{
      plan_key: 'SPLIT-01', title: 'Split dev local qa ssh', depth: 'feature', risks: [], depends_on: [],
      write_paths: ['src/app.txt'], acceptance: [{ id: 'AC-1', description: 'Verify remote QA', required: true }],
    }],
  }));

  const app = await h.runCli('approve');
  assert.equal(app.code, 0, app.stderr);
  assert.match(h.issues[0].description, /## 执行与测试环境[\s\S]*dev: `local`.*｜ qa: `ssh` · 远端测试主机 qa@215\.invalid（\/opt\/workflow\/bin\/verify）/);

  const delivery = await h.runCli('run', 'delivery', '--plan-key', 'SPLIT-01');
  assert.equal(delivery.code, 0, delivery.stderr || delivery.stdout);
  const state = JSON.parse(delivery.stdout) as DeliveryState;
  assert.equal(state.stage, 'AwaitingMerge');

  const noteBodies = h.notes.filter(n => n.issueIid === 1).map(n => n.body);
  const handoffNote = noteBodies.find(b => /### \[开发交接\] Round 1/.test(b)) ?? '';
  assert.match(handoffNote, /- \*\*自测环境与命令\*\*：`local` · 本机隔离工作区/);
  assert.doesNotMatch(handoffNote, /qa@215\.invalid/);
  const qaNote = noteBodies.find(b => /### \[独立测试报告\] Round 1/.test(b)) ?? '';
  assert.match(qaNote, /- \*\*测试执行环境\*\*：`ssh` · 远端测试主机 qa@215\.invalid（\/opt\/workflow\/bin\/verify）/);
  assert.match(qaNote, /ssh qa@215\.invalid \/opt\/workflow\/bin\/verify \(fixed-e2e\)/);
});

test('deriveDeliveryRecipe auto-preloads declared local AC commands into fixedCheckCommands', async t => {
  const h = await harness(t);
  const cfg = JSON.parse(await readFile(h.configPath, 'utf8'));
  const noop = { binary_path: process.execPath, args: ['--version'] };
  cfg.execution_targets.local.commands = {
    preflight: noop, self: noop, e2e: noop, 'go-model-test': noop, 'go-build': noop, extra: noop,
  };
  const recipe = deriveDeliveryRecipe(cfg, 'AC-PRE-01', {
    task: {
      plan_key: 'AC-PRE-01', depth: 'feature', risks: [], depends_on: [], write_paths: ['src/app.txt'],
      acceptance: [
        { id: 'AC-1', description: 'Model check', required: true, command: 'go-model-test' },
        { id: 'AC-2', description: 'Build check', required: true, command: 'go-build' },
        { id: 'AC-4', description: 'Optional', required: false, command: 'extra' },
        { id: 'AC-3', description: 'Skip preflight/unknown', required: false, command: 'preflight' },
      ],
    },
  });
  assert.deepEqual(recipe.fixedCheckCommands, ['e2e', 'go-model-test', 'go-build']);
  assert.deepEqual(recipe.supplementCommands, ['self', 'extra']);
});

test('stacked MR mode is enabled by default, drains stacked MRs end-to-end, enforces sequential merge order, retargets children, and rejects diamond stacks', async t => {
  const h = await harness(t, { postMergeStage: 'stage:verify-staging' });
  // Replace agent script so each slice writes only its own write_paths[0], verifies stacked parent file exists, and passes cleanly.
  const cfg = JSON.parse(await readFile(h.configPath, 'utf8'));
  const agentPath = cfg.runtimes.codex.node_script_path as string;
  await writeFile(agentPath, `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const prompt = JSON.parse(readFileSync(0, 'utf8'));
const emit = v => console.log(JSON.stringify({ type: 'result', is_error: false, result: v }));
if (prompt.stage === 'develop' || prompt.stage === 'fix') {
  if (prompt.task.plan_key === 'STK-02' && !existsSync('src/part1.txt')) throw new Error('Expected STK-01 file in stacked base');
  if (prompt.task.plan_key === 'STK-03' && !existsSync('src/part2.txt')) throw new Error('Expected STK-02 file in stacked base');
  writeFileSync(prompt.task.write_paths[0], prompt.task.plan_key + '\\n');
  writeFileSync(process.argv[process.argv.indexOf('--output-last-message') + 1], JSON.stringify({ completed: true }));
} else {
  const proof = prompt.directives.evidence.find(e => Object.hasOwn(e, 'exit_code') && e.command_id === 'ac-check')
    ?? prompt.directives.evidence.find(e => Object.hasOwn(e, 'exit_code'));
  const out = {
    request_id: prompt.request_id, tested_commit: prompt.candidate_sha, build_id: prompt.directives.build_id,
    status: 'passed', summary: '① 回执核对：通过；② 边界与逻辑审计：仅改本单文件；③ 测试断言质量：充分。',
    acceptance: [{ acceptance_id: 'AC-1', executed: true, status: 'passed',
      producer: proof.producer, evidence_ref: proof.evidence_ref, runner_host: prompt.identity.actual_host,
      actual_runtime: prompt.identity.actual_runtime, actual_model: prompt.identity.actual_model }],
  };
  emit(JSON.stringify(out));
}`);
  cfg.execution_targets.local.commands['ac-check'] = { binary_path: process.execPath, args: ['--version'] };
  cfg.execution_targets.local.commands.e2e = { binary_path: process.execPath, args: ['--version'] };
  await writeFile(h.configPath, JSON.stringify(cfg));

  await writeFile(join(h.repo, '.workflow', 'design.json'), JSON.stringify({
    approval: { designRef: 'design.md', specRevision: h.baseSha },
    tasks: [
      { plan_key: 'STK-01', title: 'Part 1', depth: 'feature', priority: 'p1', risks: [], depends_on: [],
        write_paths: ['src/part1.txt'], acceptance: [{ id: 'AC-1', description: 'Check 1', required: true, command: 'ac-check' }] },
      { plan_key: 'STK-02', title: 'Part 2', depth: 'feature', priority: 'p1', risks: [], depends_on: ['STK-01'],
        write_paths: ['src/part2.txt'], acceptance: [{ id: 'AC-1', description: 'Check 2', required: true, command: 'ac-check' }] },
      { plan_key: 'STK-03', title: 'Part 3', depth: 'feature', priority: 'p1', risks: [], depends_on: ['STK-02'],
        write_paths: ['src/part3.txt'], acceptance: [{ id: 'AC-1', description: 'Check 3', required: true, command: 'ac-check' }] },
    ],
  }));
  const app = await h.runCli('approve');
  assert.equal(app.code, 0, app.stderr);

  // --drain without --run fails closed
  const badDrain = await h.runCli('gitlab', 'next', '--drain');
  assert.equal(badDrain.code, 1);
  assert.match(badDrain.stderr, /--drain requires --run/);

  // Single --run --drain command completes STK-01 -> STK-02 -> STK-03 as stacked MRs
  const drained = await h.runCli('gitlab', 'next', '--run', '--drain');
  assert.equal(drained.code, 0, drained.stderr || drained.stdout);
  const summary = JSON.parse(drained.stdout);
  assert.equal(summary.drained, 3);
  assert.equal(summary.stoppedReason, 'queue_empty');
  assert.deepEqual(summary.runs.map((r: { planKey: string }) => r.planKey), ['STK-01', 'STK-02', 'STK-03']);
  assert.equal(h.mrs.length, 3);
  assert.equal(h.mrs[0].source_branch, 'feature/1-stk-01');
  assert.equal(h.mrs[0].target_branch, 'feature/test6');
  assert.equal(h.mrs[1].source_branch, 'feature/2-stk-02');
  assert.equal(h.mrs[1].target_branch, 'feature/1-stk-01');
  assert.match(h.mrs[1].description, /堆叠上游.*STK-01/);
  assert.equal(h.mrs[2].source_branch, 'feature/3-stk-03');
  assert.equal(h.mrs[2].target_branch, 'feature/2-stk-02');

  // Out-of-order merge on STK-02 BEFORE STK-01 is merged must fail closed
  const run1 = summary.runs[0].runId as string;
  const run2 = summary.runs[1].runId as string;
  const premature = await h.runCli('approve', '--merge', '--run', run2);
  assert.equal(premature.code, 1);
  assert.match(premature.stderr, /Upstream dependency STK-01 must be merged before STK-02/);
  const prematureExecute = await h.runCli('approve', '--merge', '--execute', '--run', run2);
  assert.equal(prematureExecute.code, 1);
  assert.match(prematureExecute.stderr, /Upstream dependency STK-01 must be merged before STK-02/);
  assert.deepEqual(h.mergeAttempts, []);

  // Merge STK-01 (enters stage:verify-staging, which counts as merged in stack_on_ready_merge mode)
  h.mrs[0].state = 'merged';
  const merged1 = await h.runCli('approve', '--merge', '--run', run1);
  assert.equal(merged1.code, 0, merged1.stderr);
  assert.equal(JSON.parse(merged1.stdout).stage, 'Done');
  assert.deepEqual(h.issues[0].labels.filter(l => l.startsWith('stage:')), ['stage:verify-staging']);

  // Pre-merge check on STK-02 now succeeds AND auto-retargets !2 to feature/test6
  const ready2 = await h.runCli('approve', '--merge', '--run', run2);
  assert.equal(ready2.code, 0, ready2.stderr);
  const ready2Out = JSON.parse(ready2.stdout);
  assert.equal(ready2Out.merge_check, 'ready_to_merge');
  assert.equal(ready2Out.retargeted_to, 'feature/test6');
  assert.equal(h.mrs[1].target_branch, 'feature/test6');

  // Merge STK-02 cleanly
  h.mrs[1].state = 'merged';
  const merged2 = await h.runCli('approve', '--merge', '--close', '--run', run2);
  assert.equal(merged2.code, 0, merged2.stderr);
  assert.equal(JSON.parse(merged2.stdout).stage, 'Done');

  assert.ok(h.issues[1].labels.includes('stage:verify-staging'));
  assert.equal(h.issues[1].state, 'opened');

  // Execute directly against the last stacked MR, with no separate retarget command.
  const run3 = summary.runs[2].runId as string;
  const stackState = await new FileStateStore(h.repo).readState<DeliveryState>(run3);
  assert.equal(h.mrs[2].target_branch, h.mrs[1].source_branch);
  const executed = await h.runCli('approve', '--merge', '--execute', '--run', run3);
  assert.equal(executed.code, 0, executed.stderr);
  assert.equal(JSON.parse(executed.stdout).stage, 'Done');
  assert.deepEqual(h.mergeAttempts, [{
    iid: 3, targetBranch: 'feature/test6',
    body: { sha: stackState?.passedQaSha, should_remove_source_branch: true },
  }]);
  assert.equal(h.mrs[2].state, 'merged');
  assert.equal(h.git('ls-remote', 'origin', `refs/heads/${h.mrs[2].source_branch}`), '');
  assert.deepEqual(h.issues[2].labels.filter(label => label.startsWith('stage:')), ['stage:verify-staging']);

  // Diamond unmerged dependencies (2 unmerged stage:ready-merge parents) must fail closed
  await writeFile(join(h.repo, '.workflow', 'design.json'), JSON.stringify({
    approval: { designRef: 'design.md', specRevision: h.baseSha },
    tasks: [
      { plan_key: 'DIA-A', title: 'Branch A', depth: 'feature', risks: [], depends_on: [], write_paths: ['src/a.txt'],
        acceptance: [{ id: 'AC-1', description: 'A', required: true }] },
      { plan_key: 'DIA-B', title: 'Branch B', depth: 'feature', risks: [], depends_on: [], write_paths: ['src/b.txt'],
        acceptance: [{ id: 'AC-1', description: 'B', required: true }] },
      { plan_key: 'DIA-JOIN', title: 'Join', depth: 'feature', risks: [], depends_on: ['DIA-A', 'DIA-B'], write_paths: ['src/j.txt'],
        acceptance: [{ id: 'AC-1', description: 'J', required: true }] },
    ],
  }));
  assert.equal((await h.runCli('approve')).code, 0);
  // Drain DIA-A and DIA-B into stage:ready-merge; DIA-JOIN must NOT be picked while both parents are unmerged
  const diaDrain = await h.runCli('gitlab', 'next', '--run', '--drain');
  assert.equal(diaDrain.code, 0, diaDrain.stderr || diaDrain.stdout);
  const diaSummary = JSON.parse(diaDrain.stdout);
  assert.deepEqual(diaSummary.runs.map((r: { planKey: string }) => r.planKey).sort(), ['DIA-A', 'DIA-B']);
  const backend = new GitLabTaskBackend(h.repo, h.gitlab);
  await assert.rejects(backend.assertReady('DIA-JOIN'), /cannot stack on multiple unmerged dependencies/);
  await assert.rejects(backend.resolveStackBase('DIA-JOIN'), /cannot stack on multiple unmerged dependencies/);
});

test('MR refresh preserves human prose, replaces its own handoff once and refuses broken markers', async t => {
  const h = await harness(t);
  const backend = new GitLabTaskBackend(h.repo, h.gitlab);
  const options = { issueIid: 1, sourceBranch: 'feature/receipt', targetBranch: 'feature/test6', title: 'Receipt' };
  h.git('push', '--quiet', 'origin', h.baseSha + ':refs/heads/' + options.sourceBranch);
  const refresh = (description: string) => backend.ensureMergeRequest({ ...options, description });
  await refresh('Refs #1');
  const mr = h.mrs[0]!;
  mr.description = '人工备注\n保留\n';
  mr.title = 'Manual title';
  await refresh('first report');
  mr.description += '\nFollow-up';
  await refresh('second report');
  await refresh('second report');
  assert.equal(h.mrs.length, 1);
  assert.equal(mr.title, 'Manual title');
  assert.match(mr.description, /^人工备注\n保留\n[\s\S]*second report[\s\S]*Follow-up$/);
  assert.equal(mr.description.split('second report').length, 2);
  assert.doesNotMatch(mr.description, /first report/);
  mr.description += '\n<!-- agent-workflow:delivery:start -->';
  const before = mr.description;
  await assert.rejects(refresh('lost'), /markers/);
  assert.equal(mr.description, before);
});

test('ready-test consumes the original candidate and developer only, including through the QA queue', async t => {
  const h = await harness(t);
  const backend = new GitLabTaskBackend(h.repo, h.gitlab);
  const task = {
    plan_key: 'receipt.handoff', depth: 'feature' as const, write_paths: ['src/app.txt'], risks: [], depends_on: [],
    acceptance: [{ id: 'AC-1', required: true, description: 'Show receipt.' }],
  };
  await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.baseSha }, [task]);
  await backend.setStage(1, 'stage:ready-test');
  const next = () => h.runCli('gitlab', 'next', '--role', 'qa', '--run');
  assert.match((await next()).stderr, /candidate_sha/);
  h.git('checkout', '-qb', 'feature/receipt');
  await writeFile(join(h.repo, 'src/app.txt'), 'ok\n');
  h.git('add', 'src/app.txt');
  h.git(...gitAuthor, 'commit', '-qm', 'Ready for testing');
  const sha = h.git('rev-parse', 'HEAD');
  await pushCandidateBranch(h.repo, { branch: 'feature/receipt', candidateSha: sha });
  await backend.ensureMergeRequest({
    issueIid: 1, sourceBranch: 'feature/receipt', targetBranch: 'feature/test6', title: 'Receipt', description: 'Refs #1',
  });
  await backend.updateHandoffRouting(1, { candidate_sha: sha, base_sha: h.baseSha, mr_iid: 1, work_branch: 'feature/receipt' });
  assert.match((await next()).stderr, /last_dev_model/);
  await backend.updateHandoffRouting(1, { last_dev_model: 'codex:dev-custom', last_dev_host: 'external' });
  h.mrs[0]!.sha = 'b'.repeat(40);
  assert.match((await h.runCli('run', 'delivery', '--plan-key', task.plan_key)).stderr, /stale/);
  delete h.mrs[0]!.sha;
  const result = await next();
  assert.equal(result.code, 0, result.stderr || result.stdout);
  const state = JSON.parse(result.stdout);
  assert.equal(state.stage, 'AwaitingMerge');
  assert.equal(state.candidateSha, sha);
  assert.deepEqual(state.developer, { actual_runtime: 'codex', actual_model: 'dev-custom', actual_host: 'external' });
  assert.ok(!state.history.includes('Developing'));
  assert.equal(h.mrs.length, 1);
  assert.doesNotMatch(h.notes.map(note => note.body).join('\n'), /认领｜开发|开发交接/);

  await backend.setStage(1, 'stage:ready-test');
  const cfg = JSON.parse(await readFile(h.configPath, 'utf8'));
  cfg.execution_targets.local.commands.self = { binary_path: process.execPath, args: ['-e', 'process.exit(1)'] };
  await writeFile(h.configPath, JSON.stringify(cfg));
  const failed = await next();
  assert.equal(failed.code, 1);
  const stopped = JSON.parse(failed.stdout);
  assert.equal(stopped.stage, 'Paused');
  assert.equal(stopped.selfFixes, 0);
  assert.equal(stopped.candidateSha, sha);
  assert.equal(h.mrs[0]!.target_branch, 'feature/test6');
  assert.doesNotMatch(h.notes.map(note => note.body).join('\n'), /认领｜返修/);
});

test('test_only accepts an explicit commit for verification without a merge request or edit privilege', async t => {
  const h = await harness(t);
  const backend = new GitLabTaskBackend(h.repo, h.gitlab);
  const task = {
    plan_key: 'receipt.verify', depth: 'feature' as const, task_mode: 'test_only' as const, write_paths: ['src/app.txt'],
    risks: [], depends_on: [], acceptance: [{ id: 'AC-1', required: true, description: 'Check the receipt.' }],
  };
  await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.baseSha }, [task]);
  h.git('checkout', '-qb', 'verify-existing');
  await writeFile(join(h.repo, 'src/app.txt'), 'ok\n');
  h.git('add', 'src/app.txt');
  h.git(...gitAuthor, 'commit', '-qm', 'Existing candidate');
  const sha = h.git('rev-parse', 'HEAD');
  const run = await h.runCli('run', 'delivery', '--plan-key', task.plan_key, '--commit', sha);
  assert.equal(run.code, 0, run.stderr || run.stdout);
  const state = JSON.parse(run.stdout);
  assert.equal(state.qa, 'passed');
  assert.equal(state.candidateSha, sha);
  assert.equal(h.mrs.length, 0);
  assert.ok(!state.history.includes('Developing'));
  assert.match(h.notes.at(-1)!.body, /未关联 MR/);
  assert.match((await h.runCli('approve', '--merge', '--run', state.runId)).stderr, /MR IID/);
  assert.equal((await h.runCli('gitlab', 'close', '--plan-key', task.plan_key)).code, 1);
  assert.equal(h.issues[0]!.state, 'opened');

  const revisedTask = { ...task, risks: ['design-conflict'] };
  await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.baseSha }, [revisedTask]);
  const conflict = await h.runCli('gitlab', 'next', '--role', 'qa', '--run');
  const paused = JSON.parse(conflict.stdout);
  assert.equal(paused.stage, 'PausedDesign');
  await writeFile(join(h.repo, 'design.md'), '# Updated design\n');
  h.git('add', 'design.md');
  h.git(...gitAuthor, 'commit', '-qm', 'Revised approval');
  await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.git('rev-parse', 'HEAD') }, [task]);
  const resumed = await h.runCli('resume', '--run', paused.runId);
  assert.equal(resumed.code, 1);
  assert.match(resumed.stderr, /new QA run with a candidate/);
  assert.doesNotMatch(h.notes.map(note => note.body).join('\n'), /认领｜开发|认领｜返修/);
});

test('two CLI starts for the same GitLab issue admit one delivery and reject late or claimed starts without writes', async t => {
  const h = await harness(t);
  const backend = new GitLabTaskBackend(h.repo, h.gitlab);
  const planKey = 'race-01';
  await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.baseSha }, [{
    plan_key: planKey, depth: 'feature', write_paths: ['src/app.txt'], risks: [], depends_on: [],
    acceptance: [{ id: 'AC-1', required: true, description: 'Finish only once.' }],
  }]);
  const start = () => h.runCli('run', 'delivery', '--plan-key', planKey);
  const reject = async () => {
    const before = h.writes.length;
    const result = await start();
    assert.equal(result.code, 1);
    assert.match(result.stderr, /claimed|advanced|stale/i);
    assert.equal(h.writes.length, before);
  };
  const issue = h.issues[0]!;
  issue.labels.push('claimed:win');
  await reject();
  issue.labels.pop();
  const attempts = await Promise.all([start(), start()]);
  assert.deepEqual(attempts.map(r => r.code).sort(), [0, 1]);
  assert.match(attempts.find(r => r.code === 1)!.stderr, /already held|claimed|advanced/);
  assert.equal(h.notes.filter(n => n.body.includes('kind=claim_dev')).length, 1);
  assert.equal(h.mrs.length, 1);
  await reject();
  issue.labels = ['stage:blocked'];
  const before = h.writes.length;
  await assert.rejects(backend.withDeliveryLease({ planKey }, 'displaced-run', true, async () => {
    assert.fail('stale run must not resume');
  }), /claimed|advanced/);
  assert.equal(h.writes.length, before);
  issue.labels = ['stage:verify-staging'];
  await assert.rejects(backend.assertReady(planKey), /not ready/);
  const configured = new GitLabTaskBackend(h.repo, { ...h.gitlab, post_merge_stage: 'stage:verify-staging' });
  assert.equal((await configured.assertReady(planKey)).id, '1');
  issue.labels = ['stage:ready-dev'];
  issue.state = 'closed';
  await reject();
});

test('MR QA summary follows the current owner and sealed screenshot job, preserving manual notes on replay', async t => {
  const marker = '<!-- agent-workflow:qa-issue-1:start -->';
  const human = { iid: 1, id: 1, author: { id: 202 }, body: marker + '\nManual note' };
  const mrNotes = [human], screenshotJobs: string[] = [];
  const options = { mrNotes, screenshotJobs, userUnavailable: false };
  const h = await harness(t, options);
  const backend = new GitLabTaskBackend(h.repo, h.gitlab), store = new FileStateStore(h.repo);
  const planKey = 'qa-summary', runId = 'current-run', requestId = 'current-request', candidateSha = h.baseSha;
  await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.baseSha }, [{
    plan_key: planKey, depth: 'feature', write_paths: ['src/app.txt'], risks: [], depends_on: [],
    acceptance: [{ id: 'AC-1', required: true, description: 'Verify receipt.' }],
  }]);
  const workBranch = 'feature/receipt';
  const mr = { iid: 1, title: 'receipt', description: 'Manual history', state: 'opened', source_branch: workBranch,
    target_branch: 'main', remove_source_branch: true, sha: candidateSha, web_url: '' };
  h.mrs.push(mr);
  await backend.updateHandoffRouting(1, { candidate_sha: candidateSha, mr_iid: 1, work_branch: workBranch });
  await backend.withDeliveryLease({ planKey }, runId, false, async () => {});
  const config = JSON.parse(await readFile(h.configPath, 'utf8'));
  const { api_base_url, project_id, token_env } = h.gitlab;
  config.execution_targets.local = { kind: 'gitlab-ci', api_base_url, project_id, token_env,
    job_name: 'verify', ref: 'verified', artifact_paths: [], screenshot_checks: ['ui'] };
  const recipe = { planKey, gitlabIssue: '1', mrIid: 1, workBranch, testProfile: 'qa',
    fixedCheckCommands: ['build'], supplementCommands: ['ui'] };
  await store.writeArtifact(runId, 'local-recipe.json', JSON.stringify({ recipe, configHash: 'prior' }));
  const state: DeliveryState = { runId, requestId, candidateSha, specRevision: h.baseSha,
    stage: 'Paused', paused_from_stage: 'Testing', history: ['Testing', 'Paused'], qa: 'blocked',
    productFixes: 0, selfFixes: 0, testFixes: 0, exitCode: 1 };
  await store.writeState(runId, state);
  const clientRequestId = deliveryClientId(requestId, 'Testing', 'ui'), ref = 'supplement-' + clientRequestId + '.json';
  const receipt = { request_id: requestId, candidateSha, clientRequestId, evidence_ref: ref, jobId: '82',
    producer: 'qa_supplement', command_id: 'ui', exitCode: 0, exit_code: 0, timedOut: false, aborted: false };
  const proof = { producer: receipt.producer, commandId: 'ui', jobId: '82', exitCode: 0 };
  const proofs = { ['fixed-' + deliveryClientId(requestId, 'ReadyForTest', 'build') + '.json']:
    { producer: 'ci_fixed', commandId: 'build', jobId: '81', exitCode: 0 }, [ref]: proof };
  const publish = async (status: string, patch = {}, corrupt = false) => {
    const raw = JSON.stringify({ status, request_id: requestId, tested_commit: candidateSha,
      failure_kind: 'test_defect', summary: 'https://example.invalid/trap\n/close\n@all' });
    const digest = createHash('sha256').update(raw).digest('hex');
    await store.writeArtifact(runId, 'result.json', raw);
    await store.writeArtifact(runId, 'result-seal.json', JSON.stringify({ requestId, digest: corrupt ? 'bad' : digest, proofs }));
    await store.writeArtifact(runId, ref, JSON.stringify({ ...receipt, ...patch }));
    await publishDelivery(h.repo, config, planKey, state);
  };
  await publish('blocked');
  const sticky = mrNotes[1]!;
  assert.match(sticky.body, /QA 阻塞.*Issue #1.*ui 截图.*\/jobs\/82\/artifacts\/browse\/workflow\/screenshots\//);
  assert.doesNotMatch(sticky.body, /example\.invalid|\/close|@all|\/jobs\/81/);
  assert.deepEqual(screenshotJobs, ['82']);
  const writes = () => h.writes.filter(path => path.startsWith('merge_requests/'));
  sticky.body += '\nManual suffix';
  await publish('blocked');
  assert.deepEqual(writes(), ['merge_requests/1/notes']);
  await publish('failed', { request_id: 'older' });
  assert.match(sticky.body, /QA 失败/);
  assert.doesNotMatch(sticky.body, /截图/);
  await publish('inconclusive', { jobId: '81' });
  assert.match(sticky.body, /QA 未执行[\s\S]*Manual suffix$/);
  assert.equal(human.body, marker + '\nManual note');
  assert.equal(mrNotes.length, 2);
  assert.deepEqual(screenshotJobs, ['82', '82']);
  const before = writes();
  await publish('blocked', {}, true);
  mr.sha = 'a'.repeat(40);
  await publish('failed');
  await assert.rejects(backend.withDeliveryLease(recipe, runId, true, async () => {}), /HEAD .*new QA request/);
  mr.sha = candidateSha;
  mr.source_branch = 'another';
  await publish('blocked');
  mr.source_branch = workBranch;
  mr.state = 'merged';
  await publish('failed');
  mr.state = 'opened';
  options.userUnavailable = true;
  await publish('blocked');
  assert.ok(h.issues[0]!.labels.includes('stage:blocked'));
  assert.deepEqual(writes(), before);
  options.userUnavailable = false;
  await backend.updateHandoffRouting('1', { request_id: 'other-request' });
  await assert.rejects(backend.withDeliveryLease(recipe, runId, true, async () => {}), /Stale GitLab test request/);
  await backend.updateHandoffRouting('1', { request_id: requestId });
  await backend.withDeliveryLease(recipe, runId, true, async () => {});
  const resume = await h.runCli('resume', '--run', runId);
  assert.match(resume.stderr, /Run configuration changed.*--global.*--override/);
  await backend.setStage('1', 'stage:ready-test');
  await assert.rejects(backend.withDeliveryLease(recipe, 'next-run', false, async () => {
    assert.fail('The old request is still bound');
  }), /Stale GitLab test request/);
  await backend.updateHandoffRouting('1', { request_id: undefined });
  await backend.withDeliveryLease(recipe, 'next-run', false, async () => {});
  const previous = h.writes.length;
  await publish('failed');
  await assert.rejects(backend.withDeliveryLease(recipe, runId, true, async () => {}), /owner run next-run.*status --run/);
  assert.equal(h.writes.length, previous);
});

test('bound QA requests reject foreign delivery and dispatch before claiming and admit only the approved retest', async t => {
  const h = await harness(t), backend = new GitLabTaskBackend(h.repo, h.gitlab);
  const planKey = 'qa.bound', workBranch = 'feature/bound', requestId = 'qa-bound';
  await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.baseSha }, [{
    plan_key: planKey, depth: 'feature', write_paths: ['src/app.txt'], risks: [], depends_on: [],
    acceptance: [{ id: 'AC-1', required: true, description: 'Verify receipt.' }],
  }]);
  await writeFile(join(h.repo, 'src/app.txt'), 'ok\n');
  h.git(...gitAuthor, 'commit', '-qam', 'QA candidate');
  const candidateSha = h.git('rev-parse', 'HEAD');
  h.mrs.push({ iid: 1, title: 'Receipt', description: '', state: 'opened', source_branch: workBranch,
    target_branch: 'main', remove_source_branch: true, sha: candidateSha, web_url: '' });
  await backend.updateHandoffRouting(1, { candidate_sha: candidateSha, mr_iid: 1, base_sha: h.baseSha, work_branch: workBranch,
    request_id: requestId, last_dev_host: 'external', last_dev_model: 'codex:dev' });
  await backend.setStage(1, 'stage:ready-test');
  const recipe = { planKey, candidateSha, workBranch, mrIid: 1 };
  const request = { project: h.repo, issue: '1', candidate_sha: candidateSha, spec_revision: h.baseSha, request_id: 'other', profile: 'qa' };
  const before = h.writes.length;
  await assert.rejects(backend.withDeliveryLease(recipe, 'other', false, async () => {
    assert.fail('Wrong request entered delivery');
  }, request), /Stale GitLab test request/);
  const direct = await h.runCli('run', 'delivery', '--plan-key', planKey);
  assert.equal(direct.code, 1);
  assert.match(direct.stderr, /dispatch --once --plan-key/);
  const notes = join(h.root, 'test-notes.json');
  await writeFile(notes, JSON.stringify([{ note_id: '42', actor: userInfo().username, body: '/agent test', request }]));
  const rejected = await h.runCli('dispatch', '--once', '--plan-key', planKey, '--notes', notes);
  assert.equal(JSON.parse(rejected.stdout)[0].state, 'rejected');
  assert.equal(await backend.deliveryOwner('1'), undefined);
  assert.equal(h.writes.length, before);
  const file = join(h.root, 'request.json');
  await writeFile(file, JSON.stringify({ ...request, request_id: requestId }));
  const testRun = await h.runCli('run', 'test', '--plan-key', planKey, '--request', file);
  assert.equal(testRun.code, 0, testRun.stderr);
  assert.equal(JSON.parse(testRun.stdout).state, 'consumed');
  assert.equal((await backend.deliveryOwner('1'))?.runId, requestId);
  assert.ok(h.issues[0]!.labels.includes('stage:ready-merge'));
  const issued = await backend.deliveryOwner('1');
  const writes = h.writes.length;
  h.mrs[0]!.target_branch = h.gitlab.target_branch;
  for (const flags of [[], ['--execute']]) {
    const changed = await h.runCli('approve', '--merge', '--run', requestId, ...flags);
    assert.equal(changed.code, 1, changed.stdout);
    assert.match(changed.stderr, /target/);
  }
  assert.equal(h.writes.length, writes);
  assert.deepEqual(h.mergeAttempts, []);
  assert.deepEqual(await backend.deliveryOwner('1'), issued);
  h.mrs[0]!.target_branch = 'main';
  await backend.updateHandoffRouting(1, { request_id: 'retest' });
  await assert.rejects(backend.withDeliveryLease(recipe, 'other', false, async () => {}, request), /Stale GitLab test request/);
  await backend.withDeliveryLease(recipe, 'retest', false, async () => {}, { ...request, request_id: 'retest' });
});

test('interrupted QA after repair replaces the prior MR verdict and recovers on the current request only', async t => {
  const mrNotes: MrNote[] = [], h = await harness(t, { mrNotes });
  const backend = new GitLabTaskBackend(h.repo, h.gitlab), store = new FileStateStore(h.repo);
  const planKey = 'qa.repaired', runId = 'repair-run', workBranch = 'feature/repaired', candidateSha = 'e'.repeat(40);
  await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.baseSha }, [{
    plan_key: planKey, depth: 'feature', write_paths: ['src/app.txt'], risks: [], depends_on: [],
    acceptance: [{ id: 'AC-1', required: true, description: 'Verify receipt.' }],
  }]);
  const mr = { iid: 1, title: 'Receipt', description: '', state: 'opened', source_branch: workBranch,
    target_branch: 'main', remove_source_branch: true, sha: h.baseSha, web_url: '' };
  h.mrs.push(mr);
  await backend.updateHandoffRouting(1, { candidate_sha: h.baseSha, mr_iid: 1, work_branch: workBranch });
  await backend.withDeliveryLease({ planKey }, runId, false, async () => {});
  const recipe = { planKey, gitlabIssue: '1', mrIid: 1, workBranch, testProfile: 'qa' };
  await store.writeArtifact(runId, 'local-recipe.json', JSON.stringify({ recipe }));
  const state: DeliveryState = { runId, requestId: 'older', candidateSha: h.baseSha, specRevision: h.baseSha,
    stage: 'FixingProduct', history: ['Testing', 'FixingProduct'], qa: 'product_defect',
    productFixes: 1, selfFixes: 0, testFixes: 0, exitCode: 1 };
  const publish = async (status?: string) => {
    await store.writeState(runId, state);
    if (status) {
      const raw = JSON.stringify({ status, request_id: state.requestId, tested_commit: state.candidateSha, failure_kind: 'product_defect' });
      await store.writeArtifact(runId, 'result.json', raw);
      await store.writeArtifact(runId, 'result-seal.json', JSON.stringify({ requestId: state.requestId,
        digest: createHash('sha256').update(raw).digest('hex') }));
    }
    await publishDelivery(h.repo, { gitlab: h.gitlab }, planKey, state);
  };
  await publish('failed');
  const sticky = mrNotes[0]!;
  assert.match(sticky.body, /QA 失败/);
  mr.sha = candidateSha;
  await backend.updateHandoffRouting(1, { candidate_sha: candidateSha });
  Object.assign(state, { stage: 'Paused', paused_from_stage: 'ReadyForTest', candidateSha, requestId: 'fresh', qa: 'blocked' });
  await publish();
  assert.match(sticky.body, /QA 未执行/);
  assert.ok(sticky.body.includes(candidateSha) && !sticky.body.includes(h.baseSha));
  assert.doesNotMatch(sticky.body, /截图|FAIL/);
  state.paused_from_stage = 'Testing';
  await publish();
  assert.match(sticky.body, /QA 阻塞/);
  const count = () => h.writes.filter(path => path.startsWith('merge_requests/')).length;
  const before = count();
  await publish();
  assert.equal(count(), before);
  await backend.withDeliveryLease(recipe, runId, true, async () => {});
  Object.assign(state, { stage: 'AwaitingMerge', paused_from_stage: undefined, qa: 'passed', passedQaSha: candidateSha, exitCode: 0 });
  await publish('passed');
  assert.equal(mrNotes.length, 1);
  assert.match(sticky.body, /QA 通过/);
  assert.ok(sticky.body.includes(candidateSha) && !sticky.body.includes(h.baseSha));
});

test('resuming a repair after an interrupted push publishes the edited SHA on the existing MR', async t => {
  const h = await harness(t, { offlineDuringFix: true });
  const backend = new GitLabTaskBackend(h.repo, h.gitlab);
  const planKey = 'receipt.repair';
  await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.baseSha }, [{
    plan_key: planKey, depth: 'feature', write_paths: ['src/app.txt'], risks: [], depends_on: [],
    acceptance: [{ id: 'AC-1', required: true, description: 'Show receipt.' }],
  }]);
  const stopped = await h.runCli('run', 'delivery', '--plan-key', planKey);
  assert.equal(stopped.code, 1);
  const state = JSON.parse(stopped.stdout);
  assert.equal(state.paused_from_stage, 'SelfChecking');
  assert.match(state.reason, /Git push failed/);
  const remoteHead = () => execFileSync('git', ['--git-dir', h.remoteDir, 'rev-parse', h.mrs[0]!.source_branch], { encoding: 'utf8' }).trim();
  assert.notEqual(remoteHead(), state.candidateSha);
  h.git('remote', 'set-url', 'origin', h.remoteDir);
  const before = h.writes.length;
  h.mrs[0]!.sha = 'e'.repeat(40);
  assert.match((await h.runCli('resume', '--run', state.runId)).stderr, /stale/);
  delete h.mrs[0]!.sha;
  const saved = h.issues[0]!.labels;
  for (const labels of [['stage:ready-merge'], ['stage:blocked', 'claimed:win']]) {
    h.issues[0]!.labels = labels;
    assert.match((await h.runCli('resume', '--run', state.runId)).stderr, /claimed|advanced/);
  }
  h.issues[0]!.labels = saved;
  assert.equal(h.writes.length, before);
  const resumed = await h.runCli('resume', '--run', state.runId);
  assert.equal(resumed.code, 0, resumed.stderr || resumed.stdout);
  assert.equal(JSON.parse(resumed.stdout).passedQaSha, state.candidateSha);
  assert.equal(remoteHead(), state.candidateSha);
  assert.equal(h.mrs.length, 1);
  assert.match(h.mrs[0]!.description, /修正收据显示/);
});


test('managed reverify binds the new QA request to the original MR and rejects a moved head', async t => {
  const mrNotes: MrNote[] = [];
  const h = await harness(t, { mrNotes });
  const backend = new GitLabTaskBackend(h.repo, h.gitlab), store = new FileStateStore(h.repo);
  const planKey = 'request-switch';
  await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.baseSha }, [{
    plan_key: planKey, title: 'Verify a checked candidate', depth: 'feature', risks: [], depends_on: [],
    write_paths: ['src/app.txt'], acceptance: [{ id: 'AC-1', description: 'Output is ok', required: true }],
  }]);
  const delivery = await h.runCli('run', 'delivery', '--plan-key', planKey);
  assert.equal(delivery.code, 0, delivery.stderr || delivery.stdout);
  const original = JSON.parse(delivery.stdout) as DeliveryState;
  assert.equal(original.stage, 'AwaitingMerge');
  const originalRecipe = await store.readArtifact(original.runId, 'local-recipe.json');
  const originalState = await store.readState(original.runId);
  const before = mrNotes[0]!;
  before.body += '\nManual suffix for the original note';
  assert.match(before.body, /QA 通过[\s\S]*验证范围[\s\S]*未测边界/);
  const change = await h.runCli('role', 'set', '--plan-key', planKey, '--role', 'qa', '--model', 'second-reviewer');
  assert.equal(change.code, 0, change.stderr);
  h.mrs[0]!.sha = h.baseSha;
  const drift = await h.runCli('reverify', '--run', original.runId);
  assert.equal(drift.code, 1);
  assert.match(drift.stderr, /MR or candidate is stale/);
  assert.equal((await backend.deliveryOwner('1'))?.runId, original.runId);
  h.mrs[0]!.sha = original.candidateSha;
  const retest = await h.runCli('reverify', '--run', original.runId);
  assert.equal(retest.code, 0, retest.stderr || retest.stdout);
  const next = JSON.parse(retest.stdout) as DeliveryState;
  assert.equal(next.stage, 'AwaitingMerge');
  assert.equal(next.candidateSha, original.candidateSha);
  assert.deepEqual(next.developer, original.developer);
  assert.notEqual(next.requestId, original.requestId);
  assert.notEqual(next.runId, original.runId);
  assert.deepEqual(await store.readState(original.runId), originalState);
  assert.equal(await store.readArtifact(original.runId, 'local-recipe.json'), originalRecipe);
  assert.equal((await backend.deliveryOwner('1'))?.runId, next.runId);
  assert.equal(parseIssueHandoffHeader(h.issues[0]!.description)?.request_id, next.requestId);
  assert.equal(h.mrs.length, 1);
  assert.equal(mrNotes.length, 1);
  assert.match(before.body, /QA 通过[\s\S]*开发自测本轮未重跑[\s\S]*Manual suffix for the original note$/);
});

async function deliverForMerge(h: Awaited<ReturnType<typeof harness>>) {
  const backend = new GitLabTaskBackend(h.repo, h.gitlab);
  await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.baseSha }, [{
    plan_key: 'merge-candidate', title: 'Deliver a checked candidate', depth: 'feature', risks: [], depends_on: [],
    write_paths: ['src/app.txt'], acceptance: [{ id: 'AC-1', description: 'Output is ok', required: true }],
  }]);
  const delivery = await h.runCli('run', 'delivery', '--plan-key', 'merge-candidate');
  assert.equal(delivery.code, 0, delivery.stderr || delivery.stdout);
  const state = JSON.parse(delivery.stdout) as DeliveryState;
  assert.equal(state.stage, 'AwaitingMerge');
  assert.equal(state.passedQaSha, state.candidateSha);
  return state;
}

test('GitLab merge execution is opt-in, preserves a configured source branch and confirms Done in one command', async t => {
  const h = await harness(t, { removeSourceBranch: false });
  const state = await deliverForMerge(h);
  const mr = h.mrs[0]!;
  const args = ['approve', '--merge', '--run', state.runId];
  const store = new FileStateStore(h.repo);

  const preflight = await h.runCli(...args);
  assert.equal(preflight.code, 0, preflight.stderr);
  assert.equal(JSON.parse(preflight.stdout).merge_check, 'ready_to_merge');
  assert.equal(mr.state, 'opened');
  assert.deepEqual(h.mergeAttempts, []);
  assert.equal((await store.readState<DeliveryState>(state.runId))?.stage, 'AwaitingMerge');
  assert.deepEqual(h.issues[0]!.labels, ['stage:ready-merge']);

  const merged = await h.runCli(...args, '--execute');
  assert.equal(merged.code, 0, merged.stderr);
  assert.equal(JSON.parse(merged.stdout).stage, 'Done');
  assert.equal((await store.readState<DeliveryState>(state.runId))?.stage, 'Done');
  assert.deepEqual(h.mergeAttempts, [{
    iid: mr.iid, targetBranch: h.gitlab.target_branch,
    body: { sha: state.passedQaSha, should_remove_source_branch: false },
  }]);
  assert.equal(mr.state, 'merged');
  assert.equal(h.git('ls-remote', 'origin', `refs/heads/${mr.source_branch}`), `${state.passedQaSha}\trefs/heads/${mr.source_branch}`);
  assert.deepEqual(h.issues[0]!.labels, ['stage:done']);
  assert.ok(h.issues[0]!.description.includes(`合入提交 \`${state.passedQaSha}\``));

  const replay = await h.runCli(...args, '--execute');
  assert.equal(replay.code, 0, replay.stderr);
  assert.equal(JSON.parse(replay.stdout).stage, 'Done');
  assert.equal(h.mergeAttempts.length, 1);
});

test('GitLab project configuration can deny merge execution while allowing preflight', async t => {
  const h = await harness(t, { autoMerge: false });
  const { runId } = await deliverForMerge(h);
  const args = ['approve', '--merge', '--run', runId];
  const preflight = await h.runCli(...args);
  assert.equal(preflight.code, 0, preflight.stderr);
  assert.equal(JSON.parse(preflight.stdout).merge_check, 'ready_to_merge');

  const denied = await h.runCli(...args, '--execute');
  assert.equal(denied.code, 1);
  assert.match(denied.stderr, /Automated GitLab merge is disabled by project configuration/);
  assert.deepEqual(h.mergeAttempts, []);
  assert.equal(h.mrs[0]!.state, 'opened');
  assert.deepEqual(h.issues[0]!.labels, ['stage:ready-merge']);
  assert.equal((await new FileStateStore(h.repo).readState<DeliveryState>(runId))?.stage, 'AwaitingMerge');
});

test('GitLab merge execution invalidates QA on a concurrent head change and rejects other HTTP merge failures', async t => {
  let beforeMerge: () => number | void = () => 405;
  const h = await harness(t, { beforeMerge: () => beforeMerge() });
  const state = await deliverForMerge(h);
  const mr = h.mrs[0]!;
  const store = new FileStateStore(h.repo);
  const args = ['approve', '--merge', '--execute', '--run', state.runId];

  for (const status of [405, 409]) {
    beforeMerge = () => status;
    const refused = await h.runCli(...args);
    assert.equal(refused.code, 1);
    assert.ok(refused.stderr.includes(`GitLab refused to merge MR !${mr.iid} (HTTP ${status})`));
    assert.equal(mr.state, 'opened');
    assert.deepEqual(h.issues[0]!.labels, ['stage:ready-merge']);
    assert.deepEqual(await store.readState(state.runId), state);
  }

  beforeMerge = () => {
    h.git('--git-dir', h.remoteDir, 'update-ref', `refs/heads/${mr.source_branch}`, h.baseSha, state.candidateSha);
  };
  const refused = await h.runCli(...args);
  assert.equal(refused.code, 1, refused.stderr);
  const stale = JSON.parse(refused.stdout);
  assert.equal(stale.stage, 'StaticGating');
  assert.equal(stale.qa, 'stale');
  assert.equal(stale.candidateSha, h.baseSha);
  assert.equal(stale.exitCode, 1);
  assert.deepEqual(await store.readState(state.runId), stale);
  assert.equal(mr.state, 'opened');
  assert.ok(!h.issues[0]!.labels.includes('stage:done'));
  assert.equal(h.mergeAttempts.length, 3);
});

test('the CLI rejects --execute outside approve --merge and gitlab close-repair', async () => {
  for (const args of [['approve', '--execute'], ['status', '--execute=true'], ['gitlab', 'branches', '--execute'], ['gitlab', 'close', '--execute']]) {
    await assert.rejects(exec(process.execPath, [cli, ...args]), {
      code: 1, stderr: /--execute is only supported by approve --merge/,
    });
  }
});

async function snapshotGitLabRuntime(repo: string) {
  const root = join(repo, '.agent-runtime');
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return Object.fromEntries(await Promise.all(entries.map(async entry => {
    const path = join(entry.parentPath, entry.name);
    const fingerprint = entry.isFile() ? createHash('sha256').update(await readFile(path)).digest('hex')
      : entry.isDirectory() ? 'directory' : 'other';
    return [relative(root, path), fingerprint];
  })));
}

test('GitLab QA switch preflight is read-only and reverify rechecks the credential owner on the same candidate', async t => {
  const account = { id: 101, username: fixtureGitLabUser };
  const credential = { user: account };
  const h = await harness(t, { credential, allowedTriggerUsers: [account.username] });
  const config = JSON.parse(await readFile(h.configPath, 'utf8'));
  await writeFile(h.configPath, JSON.stringify({ ...config, max_reverify: 1,
    tool_profiles: { ...config.tool_profiles, read: { allowed_tools: ['Read'] } } }));
  const agent = join(h.root, 'agent.mjs'), invocations = join(h.root, 'agent-invocations');
  const probeStarted = join(h.root, 'probe-started'), probeRelease = join(h.root, 'probe-release');
  const fixture = await readFile(agent, 'utf8');
  const probeFixture = fixture.replace("const prompt = JSON.parse(readFileSync(0, 'utf8'));", `
const raw = readFileSync(0, 'utf8');
if (raw.startsWith('Read only')) {
  writeFileSync(${JSON.stringify(probeStarted)}, 'started');
  const deadline = Date.now() + 20000;
  while (!existsSync(${JSON.stringify(probeRelease)})) {
    if (Date.now() > deadline) throw new Error('Fixture probe did not resume');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const result = JSON.stringify({value: readFileSync('probe.txt', 'utf8')});
  console.log(JSON.stringify({type: 'result', is_error: false, result}));
  process.exit(0);
}
const prompt = JSON.parse(raw);`);
  await writeFile(agent, `import { appendFileSync, existsSync } from 'node:fs';\n` +
    `appendFileSync(${JSON.stringify(invocations)}, 'invoked\\n');\n` + probeFixture);
  const original = await deliverForMerge(h);
  const store = new FileStateStore(h.repo), backend = new GitLabTaskBackend(h.repo, h.gitlab);
  const mr = h.mrs[0]!;
  const mrRefs = () => h.git('ls-remote', 'origin', `refs/heads/${mr.source_branch}`);
  const beforeRefs = mrRefs();
  const readEvidence = async (runId: string) => {
    const result = await store.readArtifact(runId, 'result.json');
    const seal = await store.readArtifact(runId, 'result-seal.json');
    assert.ok(result && seal);
    assert.equal(JSON.parse(seal).digest, createHash('sha256').update(result).digest('hex'));
    return { result, seal, handoff: await store.readArtifact(runId, 'handoff.json'),
      manifest: await store.readArtifact(runId, 'delivery-input.json'), recipe: await store.readArtifact(runId, 'local-recipe.json') };
  };
  const originalEvidence = await readEvidence(original.runId);
  const check = (...args: string[]) => h.runCli('role', 'check', '--run', original.runId, '--role', 'qa', '--json', ...args);
  const beforeCheck = await snapshotGitLabRuntime(h.repo);
  const beforeInvocations = await readFile(invocations, 'utf8');
  const beforeRequests = h.requests.length;
  const beforeUserRequests = h.userRequests.length;
  const proposed = await check('--model', 'replacement-reviewer');
  assert.equal(proposed.code, 0, proposed.stderr || proposed.stdout);
  const info = JSON.parse(proposed.stdout);
  assert.equal(info.originalQa.model, 'claude-test');
  assert.equal(info.proposedQa.model, 'replacement-reviewer');
  assert.equal(info.proposedQa.where, 'local');
  assert.equal(info.authorization.source, 'gitlab');
  assert.equal(info.authorization.actor, account.username);
  assert.notEqual(info.authorization.actor, userInfo().username);
  assert.equal(info.authorization.allowed, true);
  assert.equal(info.handoff.status, 'ready');
  assert.equal(info.budget.usedAttempts, 0);
  assert.deepEqual(h.requests.slice(beforeRequests), ['GET /api/v4/user']);
  assert.deepEqual(h.userRequests.slice(beforeUserRequests), [true]);
  assert.deepEqual(await snapshotGitLabRuntime(h.repo), beforeCheck);
  assert.equal(await readFile(invocations, 'utf8'), beforeInvocations);

  const set = await h.runCli('role', 'set', '--plan-key', 'merge-candidate', '--role', 'qa', '--model', 'replacement-reviewer');
  assert.equal(set.code, 0, set.stderr);
  const beforeRetry = await snapshotGitLabRuntime(h.repo);
  const pending = await check();
  assert.equal(pending.code, 0, pending.stderr || pending.stdout);
  assert.equal(JSON.parse(pending.stdout).originalQa.model, 'claude-test');
  assert.equal(JSON.parse(pending.stdout).proposedQa.model, 'replacement-reviewer');
  credential.user = { ...account, username: account.username.toUpperCase() };
  const beforeDenial = h.writes.length, beforeReauth = h.userRequests.length;
  const denied = await h.runCli('reverify', '--run', original.runId, '--probe-qa', '--force-reverify');
  assert.equal(denied.code, 1, denied.stdout);
  assert.match(denied.stderr, /Reverify requires an authorized trigger user.*GitLab/s);
  assert.deepEqual(h.userRequests.slice(beforeReauth), [true]);
  assert.equal(h.writes.length, beforeDenial);
  assert.deepEqual(await snapshotGitLabRuntime(h.repo), beforeRetry);
  assert.equal(await readFile(invocations, 'utf8'), beforeInvocations);
  assert.equal((await backend.deliveryOwner('1'))?.runId, original.runId);

  credential.user = account;
  let probeOutcome: Awaited<ReturnType<typeof h.runCli>> | undefined;
  const inFlight = h.runCli('reverify', '--run', original.runId, '--probe-qa').then(result => (probeOutcome = result));
  const oldLabels = h.issues[0]!.labels;
  try {
    const deadline = Date.now() + 15000;
    while (!await readFile(probeStarted, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    })) {
      if (probeOutcome) assert.fail(probeOutcome.stderr || probeOutcome.stdout || 'Fixture exited before probing');
      if (Date.now() > deadline) assert.fail('Fixture probe did not start');
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    h.issues[0]!.labels = [...oldLabels, 'claimed:other-host'];
    await writeFile(probeRelease, 'go');
    const drift = await inFlight;
    assert.equal(drift.code, 1, drift.stdout);
    assert.match(drift.stderr, /GitLab delivery already claimed or advanced/);
    assert.equal(h.writes.length, beforeDenial);
    assert.equal(await readFile(invocations, 'utf8'), beforeInvocations + 'invoked\n');
    assert.deepEqual(await snapshotGitLabRuntime(h.repo), beforeRetry);
    assert.equal((await backend.deliveryOwner('1'))?.runId, original.runId);
  } finally {
    await writeFile(probeRelease, 'go');
    await inFlight;
    h.issues[0]!.labels = oldLabels;
  }
  const retest = await h.runCli('reverify', '--run', original.runId);
  assert.equal(retest.code, 0, retest.stderr || retest.stdout);
  const next = JSON.parse(retest.stdout) as DeliveryState;
  const evidence = await readEvidence(next.runId);
  assert.equal(next.stage, 'AwaitingMerge');
  assert.equal(next.qa, 'passed');
  assert.equal(next.candidateSha, original.candidateSha);
  assert.equal(next.passedQaSha, original.candidateSha);
  assert.deepEqual(next.developer, original.developer);
  assert.notEqual(next.runId, original.runId);
  assert.notEqual(next.requestId, original.requestId);
  assert.equal(next.reverifyAttempts, 1);
  assert.equal(h.mrs.length, 1);
  assert.equal(JSON.parse(evidence.recipe!).recipe.mrIid, mr.iid);
  assert.equal(mrRefs(), beforeRefs);
  assert.equal(parseIssueHandoffHeader(h.issues[0]!.description)?.request_id, next.requestId);
  assert.equal((await backend.deliveryOwner('1'))?.runId, next.runId);
  const qa = JSON.parse(evidence.result);
  assert.equal(qa.actual_model, 'replacement-reviewer');
  assert.equal(qa.request_id, next.requestId);
  assert.equal(qa.tested_commit, original.candidateSha);
  assert.ok(Object.keys(JSON.parse(evidence.seal).proofs).length > 0);
  assert.deepEqual(await readEvidence(original.runId), originalEvidence);
  assert.deepEqual(await store.readState(original.runId), original);

  const atLimit = await snapshotGitLabRuntime(h.repo);
  const beforeLimit = h.writes.length, beforeLimitInvocations = await readFile(invocations, 'utf8');
  const limitCheck = await h.runCli('role', 'check', '--run', next.runId, '--role', 'qa', '--json');
  assert.equal(limitCheck.code, 1, limitCheck.stderr || limitCheck.stdout);
  assert.equal(JSON.parse(limitCheck.stdout).handoff.status, 'limit');
  assert.equal(JSON.parse(limitCheck.stdout).budget.usedAttempts, 1);
  const overBudget = await h.runCli('reverify', '--run', next.runId, '--probe-qa');
  assert.equal(overBudget.code, 1, overBudget.stdout);
  assert.match(overBudget.stderr, /\[AW_REVERIFY_LIMIT\]/);
  assert.equal(h.writes.length, beforeLimit);
  assert.equal(await readFile(invocations, 'utf8'), beforeLimitInvocations);
  assert.deepEqual(await snapshotGitLabRuntime(h.repo), atLimit);
});

test('GitLab QA switch rejects OS fallback and protected configuration substitutions before changing the run', async t => {
  const systemUser = userInfo().username;
  const credential: FixtureCredential = { user: { id: 101, username: fixtureGitLabUser } };
  const otherAllowedUser = 'other-allowlisted-reviewer';
  const h = await harness(t, { credential, allowedTriggerUsers: [systemUser, otherAllowedUser] });
  const original = await deliverForMerge(h);
  const config = JSON.parse(await readFile(h.configPath, 'utf8'));
  const before = await snapshotGitLabRuntime(h.repo), beforeWrites = h.writes.length;
  const originalIssue = structuredClone(h.issues[0]);
  const reverify = (...args: string[]) => h.runCli('reverify', '--run', original.runId, '--force-reverify', ...args);
  const preflight = await h.runCli('role', 'check', '--run', original.runId, '--role', 'qa', '--json');
  assert.equal(preflight.code, 1, preflight.stderr || preflight.stdout);
  assert.equal(JSON.parse(preflight.stdout).authorization.allowed, false);
  const denied = await reverify();
  assert.equal(denied.code, 1, denied.stdout);
  assert.match(denied.stderr, /Reverify requires an authorized trigger user.*GitLab/s);
  assert.ok(denied.stderr.includes(fixtureGitLabUser));
  assert.ok(!denied.stderr.includes(otherAllowedUser));

  const responseMarker = 'untrusted-identity-response-body';
  for (const variant of [
    { user: { id: 101, body: responseMarker } },
    { user: { id: 0, username: systemUser } },
    { user: { id: '101', username: systemUser } },
    { user: { id: 101, username: `${systemUser}\n`, body: responseMarker } },
    { user: { id: 101, username: systemUser, body: responseMarker }, status: 403 },
    { user: { id: 101, username: systemUser }, absent: true },
  ]) {
    credential.user = variant.user;
    credential.status = variant.status;
    credential.absent = variant.absent;
    const refused = await reverify('--probe-qa');
    assert.equal(refused.code, 1, refused.stdout);
    assert.match(refused.stderr, /GitLab.*(?:身份|凭据|identity|credential)|(?:身份|凭据|identity|credential).*GitLab/s);
    assert.ok(!refused.stderr.includes(responseMarker));
    assert.ok(!refused.stderr.includes(fixtureToken));
  }
  credential.user = { id: 101, username: systemUser };
  credential.status = undefined;
  credential.absent = false;

  const overridePath = join(h.root, 'qa-override.json');
  const alternativeApi = h.gitlab.api_base_url.replace(/\/api\/v4$/, '/alternative/api/v4');
  const rejectedBeforeRequest = async (run: () => ReturnType<typeof reverify>) => {
    const beforeRequests = h.requests.length;
    const failure = await run();
    assert.equal(failure.code, 1, failure.stdout);
    assert.match(failure.stderr, /GitLab|AW_WRONG_DISPATCHER_HOST/);
    assert.equal(h.requests.length, beforeRequests);
  };
  for (const override of [
    { allowed_trigger_users: [fixtureGitLabUser] },
    { dispatcher_host: 'untrusted-dispatcher.invalid' },
    { max_reverify: 10 },
    { gitlab: { api_base_url: alternativeApi } },
    { gitlab: { project_id: 'team/replacement' } },
    { gitlab: { token_env: 'OTHER_FIXTURE_CREDENTIAL' } },
  ]) {
    await writeFile(overridePath, JSON.stringify(override));
    await rejectedBeforeRequest(() => reverify('--override', overridePath));
  }

  const { allowed_trigger_users: _actors, ...withoutAllowlist } = config;
  await writeFile(h.configPath, JSON.stringify({ ...withoutAllowlist, qa: { model: 'claude-test' } }));
  await rejectedBeforeRequest(reverify);
  for (const changes of [{ api_base_url: alternativeApi }, { project_id: 'team/replacement' }]) {
    await writeFile(h.configPath, JSON.stringify({ ...config, gitlab: { ...config.gitlab, ...changes } }));
    await rejectedBeforeRequest(reverify);
    await rejectedBeforeRequest(() => h.runCli('role', 'check', '--run', original.runId, '--role', 'qa', '--json'));
  }

  credential.user = { id: 101, username: fixtureGitLabUser };
  await writeFile(h.configPath, JSON.stringify({ ...config, allowed_trigger_users: [fixtureGitLabUser],
    gitlab: { ...config.gitlab, require_different_host: true } }));
  const sameHost = await h.runCli('role', 'check', '--run', original.runId, '--role', 'qa', '--json');
  assert.equal(sameHost.code, 1, sameHost.stderr || sameHost.stdout);
  assert.match(JSON.parse(sameHost.stdout).handoff.detail, /不同主机/);
  const refusedHost = await reverify('--probe-qa');
  assert.equal(refusedHost.code, 1, refusedHost.stdout);
  assert.match(refusedHost.stderr, /different host from last_dev_host/);
  await writeFile(h.configPath, JSON.stringify({ ...config, allowed_trigger_users: [fixtureGitLabUser] }));
  const afterPolicyChange = await h.runCli('role', 'check', '--run', original.runId, '--role', 'qa', '--json');
  assert.equal(afterPolicyChange.code, 0, afterPolicyChange.stderr || afterPolicyChange.stdout);
  assert.equal(JSON.parse(afterPolicyChange.stdout).originalQa, null);
  assert.equal(JSON.parse(afterPolicyChange.stdout).proposedQa.model, 'claude-test');
  for (const args of [['resume'], ['approve', '--merge']]) {
    const priorRun = await h.runCli(...args, '--run', original.runId);
    assert.equal(priorRun.code, 1, priorRun.stdout);
    assert.match(priorRun.stderr, /Run configuration changed/);
  }
  assert.equal(h.writes.length, beforeWrites);
  assert.deepEqual(await snapshotGitLabRuntime(h.repo), before);
  assert.equal((await new GitLabTaskBackend(h.repo, h.gitlab).deliveryOwner('1'))?.runId, original.runId);
  assert.deepEqual(h.issues[0], originalIssue);
});

async function mergedRepairRoot(h: Awaited<ReturnType<typeof harness>>, root: DeliveryState) {
  const merged = await h.runCli('approve', '--merge', '--run', root.runId, '--execute');
  assert.equal(merged.code, 0, merged.stderr);
  assert.equal(h.issues[0]!.state, 'opened');
  assert.ok(h.issues[0]!.labels.includes('stage:verify-staging'));
  h.git('fetch', '--quiet', 'origin', h.gitlab.target_branch);

  const evidence = async (key: string, state: DeliveryState, version = 'build-41') => {
    const file = join(h.root, key + '-' + version + '.json');
    await writeFile(file, JSON.stringify({
      stage: 'stage:verify-staging', environment: 'staging', version, result: 'passed',
      record: 'Checked ' + key + ' output after a refresh.', candidates: { [key]: state.candidateSha },
    }));
    return file;
  };
  const closeRoot = async () => {
    const result = await h.runCli('gitlab', 'close', '--plan-key', 'PARENT', '--evidence', await evidence('PARENT', root));
    assert.equal(result.code, 0, result.stderr);
    assert.equal(h.issues[0]!.state, 'closed');
  };
  const repair = (child: DeliveryState, file: string, final = root) =>
    ['gitlab', 'close-repair', '--run', child.runId, '--root-run', final.runId, '--evidence', file];
  const check = async (args: string[], iid: number, execute = false) => {
    const issue = h.issues[iid - 1]!;
    const shouldWrite = execute && issue.state === 'opened';
    const n = h.writes.length;
    const result = await h.runCli(...args, ...(execute ? ['--execute'] : []));
    assert.equal(result.code, 0, result.stderr || result.stdout);
    const report = JSON.parse(result.stdout);
    assert.equal(report.issue, String(iid));
    assert.equal(report.closed, execute);
    assert.deepEqual(h.writes.slice(n), shouldWrite ? ['issues/' + iid] : []);
    assert.equal(issue.state, execute ? 'closed' : 'opened');
    assert.deepEqual(issue.labels, [execute ? 'stage:done' : 'stage:repair-landed']);
  };
  return { evidence, closeRoot, repair, check };
}

async function assertUnpublishedSuccessor(h: Awaited<ReturnType<typeof harness>>, next: DeliveryState, command: string[]) {
  const store = new FileStateStore(h.repo);
  const seal = await store.readArtifact(next.runId, 'result-seal.json');
  assert.ok(seal);
  const done = await store.readArtifact(next.runId, publicationFile);
  assert.equal(done, 'null');
  const writes = h.writes.length;
  const pending = publicationKey(next, seal);
  await store.writeArtifact(next.runId, publicationFile, pending);
  const retry = await h.runCli(...command);
  assert.equal(retry.code, 1, retry.stdout);
  assert.match(retry.stderr, /AW_PUBLICATION/);
  assert.ok(retry.stderr.includes(next.runId));
  const summary = await h.runCli('status', '--run', next.runId, '--summary');
  assert.equal(summary.code, 0, summary.stderr);
  assert.match(summary.stdout, /待补发/);
  assert.equal(h.writes.length, writes);
  assert.equal(await store.readArtifact(next.runId, publicationFile), pending);
  await store.writeArtifact(next.runId, publicationFile, done);
}

test('linked repair merges only into its direct parent, then verifies each new head on the original MR', async t => {
  const linked = { protect: false, mergeCommit: false, wrongProject: false, uncertain: false, interrupt: '' };
  const h = await harness(t, { linked, postMergeStage: 'stage:verify-staging' });
  const backend = new GitLabTaskBackend(h.repo, h.gitlab);
  const store = new FileStateStore(h.repo);
  const cfg = JSON.parse(await readFile(h.configPath, 'utf8'));
  const script = cfg.runtimes.codex.node_script_path;
  const fixture = await readFile(script, 'utf8');
  await writeFile(script, fixture.replace("writeFileSync('src/app.txt', val);",
    "writeFileSync('src/app.txt', prompt.task.plan_key === 'LEAF' ? 'ok final' : prompt.task.plan_key);"));
  const deliver = async (key: string, parent?: DeliveryState) => {
    await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.baseSha }, [{
      plan_key: key, title: key, depth: parent ? 'bug_fix' : 'feature', risks: [], depends_on: [],
      write_paths: ['src/app.txt'], acceptance: [{ id: 'AC-1', description: 'Check app output', required: true }],
    }]);
    const target = h.mrs.at(-1)?.source_branch ?? h.gitlab.target_branch;
    await writeFile(join(h.repo, '.workflow', 'delivery.json'), JSON.stringify({
      planKey: key, developProfile: 'dev', testProfile: 'qa', baseBranch: target, targetBranch: target,
      baseSha: parent?.candidateSha ?? h.baseSha, selfCheckCommand: 'self', fixedCheckCommands: key === 'LEAF' ? ['e2e', 'self'] : ['e2e'], supplementCommands: [],
    }));
    const ret = await h.runCli('run', 'delivery');
    assert.ok(ret.stdout.startsWith('{'), ret.stderr);
    const state = JSON.parse(ret.stdout) as DeliveryState;
    assert.equal(state.stage, key === 'LEAF' ? 'AwaitingMerge' : 'Paused', ret.stdout);
    return state;
  };
  const root = await deliver('PARENT');
  const switchResult = await h.runCli('reverify', '--run', root.runId);
  assert.ok(switchResult.stdout.startsWith('{'), switchResult.stderr);
  const parent = JSON.parse(switchResult.stdout) as DeliveryState;
  assert.equal(parent.stage, 'Paused');
  const middle = await deliver('MIDDLE', parent);
  const leaf = await deliver('LEAF', middle);
  const args = ['approve', '--merge', '--run', leaf.runId, '--repair-of', middle.runId];
  const reject = async (...flags: string[]) => {
    const n = h.writes.length;
    const ret = await h.runCli(...flags);
    assert.notEqual(ret.code, 0, ret.stdout);
    assert.equal(h.writes.length, n, ret.stderr);
  };
  const preview = async (flags: string[]) => {
    const n = h.writes.length;
    const ret = await h.runCli(...flags);
    assert.equal(ret.code, 0, ret.stderr);
    assert.equal(h.writes.length, n);
    return JSON.parse(ret.stdout).confirm_exclusive;
  };
  const token = await preview(args);
  await reject(...args, '--override', h.configPath);
  await reject(...args, '--close');
  await reject(...args, '--execute');
  await reject(...args, '--execute', '--confirm-exclusive', 'invalid');
  await reject(...args.slice(0,-1), parent.runId);
  await reject(...args.slice(0,4));
  const mr = h.mrs[2]!;
  const target = mr.target_branch;
  mr.target_branch = h.gitlab.target_branch;
  await reject(...args);
  await reject(...args.slice(0,4), '--execute');
  mr.target_branch = target;
  h.mrs[1]!.sha = h.baseSha;
  await reject(...args, '--execute', '--confirm-exclusive', token);
  delete h.mrs[1]!.sha;
  linked.protect = true;
  await reject(...args);
  linked.protect = false;
  linked.wrongProject = true;
  await reject(...args);
  linked.wrongProject = false;
  const seal = await store.readArtifact(leaf.runId, 'result-seal.json');
  await store.writeArtifact(leaf.runId, 'result-seal.json', '{}');
  await reject(...args);
  await store.writeArtifact(leaf.runId, 'result-seal.json', seal!);
  await writeFile(h.configPath, JSON.stringify({ ...cfg, max_reverify: 5 }));
  await reject(...args);
  await writeFile(h.configPath, JSON.stringify(cfg));
  assert.equal(h.mergeAttempts.length, 0);
  const verify = async (old: DeliveryState, child: DeliveryState) => {
    const cmd = ['reverify', '--run', old.runId, '--after-repair', child.runId];
    const result = await h.runCli(...cmd);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    const fresh = JSON.parse(result.stdout) as DeliveryState;
    assert.equal(fresh.stage, 'AwaitingMerge');
    assert.notEqual(fresh.requestId, old.requestId);
    assert.notEqual(fresh.candidateSha, old.candidateSha);
    assert.ok(fresh.history.includes('SelfChecking'));
    const telemetry = JSON.parse((await store.readArtifact(fresh.runId, 'telemetry.json'))!);
    assert.ok(telemetry.checks.some((r: {stage: string}) => r.stage === 'SelfChecking'));
    assert.ok(telemetry.checks.some((r: {stage: string}) => r.stage === 'ReadyForTest'));
    assert.ok(telemetry.stages.some((r: {stage: string}) => r.stage === 'test'));
    const n = h.writes.length;
    if (child === leaf) await assertUnpublishedSuccessor(h, fresh, cmd);
    assert.equal(JSON.parse((await h.runCli(...cmd)).stdout).runId, fresh.runId);
    assert.equal(h.writes.length, n);
    return fresh;
  };
  linked.uncertain = true;
  const execute = [...args, '--execute', '--confirm-exclusive', token];
  assert.equal((await h.runCli(...execute)).code, 1);
  linked.uncertain = false;
  const recovered = await h.runCli(...execute);
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.equal(h.mergeAttempts.length, 1);
  assert.equal(h.mrs[1]!.state, 'opened');
  assert.deepEqual(h.issues[2]!.labels, ['stage:repair-landed']);
  await reject('reverify', '--run', middle.runId);
  // Kill the synthetic CLI between its durable reservation and the transfer of ownership.
  linked.interrupt = join(h.root, 'interrupt-claim.mjs');
  await writeFile(linked.interrupt, `
    import { FileStateStore } from '${new URL('../dist/engine/store.js', import.meta.url).href}';
    const save = FileStateStore.prototype.writeState;
    FileStateStore.prototype.writeState = async function(id, state) {
      if (id.startsWith('gitlab-delivery-') && state.reverifyFrom) process.exit(76);
      return save.call(this, id, state);
    };
  `);
  const interrupted = await h.runCli('reverify', '--run', middle.runId, '--after-repair', leaf.runId);
  assert.equal(interrupted.code, 76, interrupted.stderr);
  linked.interrupt = '';
  const ticket = JSON.parse((await store.readArtifact(leaf.runId, 'linked-repair.json'))!).next;
  assert.ok(await store.readArtifact(ticket.run, 'reverify-reservation.json'));
  assert.equal(await store.readState(ticket.run), undefined);
  const newMiddle = await verify(middle, leaf);
  assert.equal(newMiddle.runId, ticket.run);
  assert.equal(newMiddle.requestId, ticket.request);
  assert.equal(newMiddle.reverifyAttempts, 1);
  assert.equal(newMiddle.candidateSha, leaf.candidateSha);
  const fixedIds = async (id: string) => JSON.parse((await store.readArtifact(id,'delivery-input.json'))!).fixedCheckCommands;
  assert.deepEqual(await fixedIds(newMiddle.runId), ['e2e','self']);
  // Reproduce the 0.5.7 handoff with no child-only check in the saved parent recipe.
  const legacy = JSON.parse((await store.readArtifact(newMiddle.runId, 'local-recipe.json'))!);
  legacy.recipe.fixedCheckCommands = ['e2e'];
  await store.writeArtifact(newMiddle.runId,'local-recipe.json',JSON.stringify(legacy));
  const repairSource = (await store.readArtifact(newMiddle.runId,'repair-source.json'))!;
  const retry = ['reverify','--run',newMiddle.runId];
  await store.writeArtifact(newMiddle.runId,'repair-source.json', JSON.stringify({ ...JSON.parse(repairSource), landed: h.baseSha }));
  await reject(...retry);
  await store.writeArtifact(newMiddle.runId,'repair-source.json',repairSource);
  await store.writeArtifact(leaf.runId,'result-seal.json','{}');
  await reject(...retry);
  await store.writeArtifact(leaf.runId,'result-seal.json',seal!);
  const rerun = await h.runCli(...retry);
  assert.equal(rerun.code,0,rerun.stderr || rerun.stdout);
  const checked = JSON.parse(rerun.stdout) as DeliveryState;
  assert.equal(checked.candidateSha,newMiddle.candidateSha);
  assert.notEqual(checked.requestId,newMiddle.requestId);
  assert.equal(checked.reverifyAttempts,2);
  assert.equal(checked.qa,'passed');
  assert.equal(checked.history.includes('Developing'),false);
  assert.deepEqual(await fixedIds(checked.runId),['e2e','self']);
  const receipt = JSON.parse((await store.readArtifact(checked.runId,
    'fixed-' + deliveryClientId(checked.requestId!, 'ReadyForTest', 'self') + '.json'))!);
  assert.equal(receipt.command_id,'self');
  assert.equal(receipt.request_id,checked.requestId);
  assert.equal(receipt.candidateSha,checked.candidateSha);
  linked.mergeCommit = true;
  const up = ['approve', '--merge', '--run', checked.runId, '--repair-of', parent.runId];
  const second = await h.runCli(...up, '--execute', '--confirm-exclusive', await preview(up));
  assert.equal(second.code, 0, second.stderr);
  const newParent = await verify(parent, checked);
  assert.deepEqual(await fixedIds(newParent.runId), ['e2e','self']);
  assert.equal(newParent.candidateSha, h.mrs[1]!.merge_commit_sha);
  assert.notEqual(newParent.candidateSha, newMiddle.candidateSha);
  assert.equal(h.mrs.length, 3);
  assert.equal(h.mrs[0]!.state, 'opened');
  assert.deepEqual(h.mergeAttempts.map(a => a.targetBranch), [target, h.mrs[0]!.source_branch]);
  assert.deepEqual(h.issues[0]!.labels, ['stage:ready-merge']);
  assert.equal((await h.runCli('approve','--merge','--run',newParent.runId)).code, 0);

  const { evidence, closeRoot, repair, check } = await mergedRepairRoot(h, newParent);
  const middleFile = await evidence('MIDDLE', checked);
  const leafFile = await evidence('LEAF', leaf);
  const closeMiddle = repair(checked, middleFile);
  const closeLeaf = repair(leaf, leafFile);
  await reject(...closeMiddle, '--execute');
  await closeRoot();
  const rootIssue = structuredClone(h.issues[0]);
  await reject('gitlab', 'close', '--plan-key', 'MIDDLE', '--evidence', middleFile);
  await reject(...repair(checked, middleFile, parent), '--execute');
  await reject(...repair(checked, await evidence('MIDDLE', checked, 'build-42')), '--execute');
  // An identical candidate SHA from the fast-forward does not make the two records interchangeable.
  assert.equal(leaf.candidateSha, checked.candidateSha);
  await reject(...repair(checked, leafFile), '--execute');
  await store.writeArtifact(leaf.runId, 'result-seal.json', '{}');
  await reject(...closeLeaf, '--execute');
  await store.writeArtifact(leaf.runId, 'result-seal.json', seal!);
  mr.target_branch = h.gitlab.target_branch;
  await reject(...closeLeaf, '--execute');
  mr.target_branch = target;

  await reject(...closeLeaf, '--execute');
  const priorBody = h.issues[1]!.description;
  h.issues[1]!.description += '\n/close\n';
  await reject(...closeMiddle);
  await reject(...closeMiddle, '--execute');
  h.issues[1]!.description = priorBody;
  await check(closeMiddle, 2);
  await check(closeLeaf, 3);
  await check(closeMiddle, 2, true);
  await check(closeMiddle, 2, true);
  // The same path must still be verifiable through the now-closed intermediate issue.
  await check(closeLeaf, 3);
  await check(closeLeaf, 3, true);
  await check(closeLeaf, 3, true);
  assert.deepEqual(h.issues[0], rootIssue);
  assert.equal(h.mergeAttempts.length, 3);
});

for (const adopted of [false, true]) test(
  'authorized rework starts at the landed tree, preserves the original gate, and survives a lost publication response' +
  (adopted ? ' on an adopted issue' : ''), async t => {
  const linked = { mergeCommit: true, pushDenied: false, lostApproval: false, rejectPublication: false, emptyList: false };
  const h = await harness(t, { linked, ...(adopted ? { postMergeStage: 'stage:verify-staging' } : {}) });
  const backend = new GitLabTaskBackend(h.repo, h.gitlab);
  const cfg = JSON.parse(await readFile(h.configPath, 'utf8'));
  const script = cfg.runtimes.codex.node_script_path;
  const fixture = await readFile(script, 'utf8');
  await writeFile(script, fixture.replace("writeFileSync('src/app.txt', val);", `
    if (prompt.directives.premerge_reason === 'check list permissions') {
      if (readFileSync('src/extra.txt','utf8') !== 'ok reworked') throw Error('lost previous edits');
      writeFileSync('src/extra.txt','ok restricted');
    } else if (prompt.task.description?.includes('preserve account')) {
      if (readFileSync('src/app.txt','utf8') !== 'ok child') throw Error('lost repair');
      writeFileSync('src/extra.txt','ok reworked');
    } else writeFileSync('src/app.txt', prompt.task.plan_key === 'LEAF' ? 'ok child' : 'bad');
  `).replace('const conflict =', "if (readFileSync('src/extra.txt','utf8') === 'ok restricted' && !prompt.directives.premerge_reason) throw Error('missing QA detail'); const conflict =")
    .replace("emit(JSON.stringify(out));", "if (prompt.task.acceptance.length === 2) out.acceptance.push({...out.acceptance[0], acceptance_id:'AC-2'}); emit(JSON.stringify(out));"));
  const original = '会议需求\n- [ ] **AC-1**：人工核对\n- [x] **AC-2**：已确认';
  const deliver = async (key: string, parent?: DeliveryState) => {
    const approval = { designRef: 'design.md', specRevision: h.baseSha };
    const plan = [{
      plan_key: key, title: key, depth: parent ? 'bug_fix' : 'feature', risks: [], depends_on: [],
      write_paths: ['src/app.txt'], forbidden_paths: ['deploy/'],
      acceptance: [{ id: 'AC-1', description: 'Check app output', required: true }],
    }];
    if (adopted && !parent) {
      h.issues.push({ iid: 1, title: 'Existing parent', description: original, state: 'opened',
        labels: ['stage:backlog', 'meeting'], updated_at: '2026-12-09T07:00:00.000Z', web_url: 'http://127.0.0.1/team/demo/-/issues/1' });
      const preview = await backend.approveIssue(approval, plan, { iid: '1' });
      await backend.approveIssue(approval, plan, { iid: '1', digest: preview.issue_digest });
    } else await backend.syncPlanByKey(approval, plan);
    const target = h.mrs.at(-1)?.source_branch ?? h.gitlab.target_branch;
    await writeFile(join(h.repo, '.workflow', 'delivery.json'), JSON.stringify({
      planKey: key, developProfile: 'dev', testProfile: 'qa', baseBranch: target, targetBranch: target,
      baseSha: parent?.candidateSha ?? h.baseSha, selfCheckCommand: 'self', fixedCheckCommands: ['e2e'], supplementCommands: [],
    }));
    const result = await h.runCli('run', 'delivery');
    assert.ok(result.stdout.startsWith('{'), result.stderr);
    return JSON.parse(result.stdout) as DeliveryState;
  };
  const initial = await deliver('PARENT');
  const retry = await h.runCli('reverify', '--run', initial.runId);
  const parent = JSON.parse(retry.stdout) as DeliveryState;
  assert.equal(parent.stage, 'Paused');
  const leaf = await deliver('LEAF', parent);
  const file = join(h.root, 'rework.json');
  const changes = { reason: 'preserve account', add_write_paths: ['src/extra.txt'],
    add_acceptance: [{ id: 'AC-2', description: 'Extra draft field round trip', command: 'e2e', required: true }] };
  const save = (change: unknown) => writeFile(file, JSON.stringify(change));
  await save(changes);
  const args = ['rework','--run',parent.runId,'--after-repair',leaf.runId,'--request',file];
  const denied = async (...extra: string[]) => {
    const n = h.writes.length;
    const r = await h.runCli(...args, ...extra);
    assert.notEqual(r.code, 0, r.stdout);
    assert.equal(h.writes.length, n, r.stderr);
  };
  await denied();
  const merge = ['approve','--merge','--run',leaf.runId,'--repair-of',parent.runId];
  const token = JSON.parse((await h.runCli(...merge)).stdout).confirm_exclusive;
  const applied = await h.runCli(...merge,'--execute','--confirm-exclusive',token);
  assert.equal(applied.code, 0, applied.stderr);
  const landed = JSON.parse(applied.stdout).landed;
  if (adopted) {
    cfg.profiles.qa.model = 'new-after-landing';
    await writeFile(h.configPath, JSON.stringify(cfg));
  }
  const preview = async () => {
    const n = h.writes.length;
    const r = await h.runCli(...args);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(h.writes.length, n);
    assert.equal(JSON.parse(r.stdout).landed, landed);
    return JSON.parse(r.stdout).confirm_rework;
  };
  const customerNote = 'Product: Basic Plan for small companies.\nglpat-only_synthetic_rework_fixture';
  h.issues[0]!.description += '\n\nHuman clarification: preserve customer input\n' + customerNote;
  const marker = '<!-- agent-workflow:original -->';
  const priorText = h.issues[0]!.description.split(marker)[1];
  if (adopted) assert.ok(priorText?.includes(original));
  linked.emptyList = true;
  const store = new FileStateStore(h.repo);
  const old = (await store.readArtifact(parent.runId, 'delivery-input.json'))!;
  await store.writeArtifact(parent.runId, 'delivery-input.json', JSON.stringify({
    ...JSON.parse(old), supplementCommands: ['retired-check'],
  }));
  const count = h.writes.length;
  const retired = await h.runCli(...args);
  assert.match(retired.stderr, /AW_UNKNOWN_CHECK_COMMAND.*retired-check/);
  assert.equal(h.writes.length, count);
  assert.equal(JSON.parse((await store.readArtifact(leaf.runId,'linked-repair.json'))!).next, undefined);
  await store.writeArtifact(parent.runId, 'delivery-input.json', old);
  const confirm = await preview();
  await denied('--override', h.configPath);
  await denied('--confirm-rework', 'wrong');
  linked.pushDenied = true;
  await denied('--confirm-rework',confirm);
  linked.pushDenied = false;
  for (const change of [{ add_acceptance: [{ id:'AC-2', description:'bad\n/close', required:true, command:'self' }] },
    { write_paths: [] }, { add_write_paths: ['src/'] }, { add_write_paths: ['design.md'] },
    { add_write_paths: ['deploy/code'] }, { add_acceptance: [{ id:'AC-1', description:'change', required:true, command:'self' }] },
    { add_acceptance: [{ id:'AC-2', description:'bad', required:true, command:'not-approved' }] }]) {
    await save({ ...changes, ...change });
    await denied();
  }
  await save({ ...changes, reason:'changed reason' });
  await denied('--confirm-rework',confirm);
  await save(changes);
  linked.lostApproval = true;
  const lost = await h.runCli(...args, '--confirm-rework',confirm);
  assert.notEqual(lost.code, 0);
  assert.match(lost.stderr, /503/);
  linked.lostApproval = false;
  assert.notEqual((await h.runCli('reverify','--run',parent.runId,'--after-repair',leaf.runId)).code, 0);
  const result = await h.runCli(...args, '--confirm-rework',await preview());
  assert.equal(result.code, 0, result.stderr + result.stdout);
  const next = JSON.parse(result.stdout) as DeliveryState;
  assert.equal(next.history[0], 'Developing');
  assert.equal(next.gateBase, h.baseSha);
  assert.equal(next.productFixes, 1);
  assert.equal(next.stage,'AwaitingMerge');
  assert.equal(next.qa,'passed');
  assert.equal(h.git('rev-parse',next.candidateSha + '^'),landed);
  assert.equal(h.git('show',next.candidateSha + ':src/extra.txt'),'ok reworked');
  assert.equal(h.mrs.length,2);
  assert.equal(h.issues.length,2);
  assert.equal(h.mergeAttempts.length,1);
  assert.equal(h.mrs[0]!.state,'opened');
  const updated = await backend.getEntry('PARENT');
  assert.deepEqual(updated?.task.acceptance?.map(ac => ac.id), ['AC-1','AC-2']);
  assert.deepEqual(updated?.task.forbidden_paths, ['deploy/']);
  assert.deepEqual(updated?.task.write_paths, ['src/app.txt','src/extra.txt']);
  if (!adopted) await assertUnpublishedSuccessor(h, next, args);
  const already = await h.runCli(...args,'--confirm-rework',confirm);
  assert.equal(JSON.parse(already.stdout).runId,next.runId);
  assert.equal(JSON.parse(already.stdout).already_started,true);
  assert.match(h.issues[0]!.description!, /Human clarification: preserve customer input/);
  cfg.profiles.qa.model = 'alternate-test';
  await writeFile(h.configPath, JSON.stringify(cfg));
  const verify = await h.runCli('reverify','--run',next.runId);
  assert.equal(verify.code,0,verify.stderr + verify.stdout);
  const checked = JSON.parse(verify.stdout) as DeliveryState;
  assert.equal(checked.qa, 'passed');
  assert.equal(checked.history.includes('Developing'),false);
  assert.equal(checked.candidateSha, next.candidateSha);
  assert.equal(h.mrs.length,2);
  assert.equal((await h.runCli('approve','--merge','--run',checked.runId)).code,0);
  // After a QA model change, a last-minute defect belongs to the current owner.
  const beforeMerge = ['rework', '--run', checked.runId, '--request', file];
  const premerge = async () => {
    const writes = h.writes.length;
    const r = await h.runCli(...beforeMerge);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(h.writes.length, writes);
    const plan = JSON.parse(r.stdout);
    assert.equal(plan.landed, checked.candidateSha);
    assert.equal(plan.budget.productFixes, 1);
    assert.ok(plan.checks.includes('e2e'));
    return plan.confirm_rework;
  };
  const finding = { reason: 'check list permissions' };
  const writes = h.writes.length;
  assert.notEqual((await h.runCli(...beforeMerge)).code, 0); // old request includes added permissions
  await save(finding);
  assert.notEqual((await h.runCli('rework','--run',next.runId,'--request',file)).code, 0);
  const approval = await premerge();
  const run = (token: string) => h.runCli(...beforeMerge, '--confirm-rework', token);
  await save({ reason: 'changed finding' });
  assert.notEqual((await run(approval)).code, 0);
  await save(finding);
  linked.pushDenied = true;
  assert.notEqual((await run(approval)).code, 0);
  linked.pushDenied = false;
  assert.equal(h.writes.length, writes);
  assert.equal(await store.readArtifact(checked.runId, 'premerge-rework.json'), undefined);
  // A lost write before GitLab changes cannot resurrect the old pass.
  linked.rejectPublication = true;
  assert.match((await run(approval)).stderr, /503/);
  linked.rejectPublication = false;
  assert.ok(h.issues[0]!.labels.includes('stage:ready-merge'));
  const reserved = JSON.parse((await store.readArtifact(checked.runId, 'premerge-rework.json'))!).next.run;
  const blocked = await h.runCli('role', 'check', '--run', checked.runId, '--role', 'qa', '--model', 'next-model', '--json');
  assert.equal(blocked.code, 1, blocked.stderr);
  assert.equal(JSON.parse(blocked.stdout).handoff.status, 'invalid');
  assert.match(JSON.parse(blocked.stdout).handoff.detail, /AW_PREMERGE_RESERVED/);
  for (const cmd of [['approve','--merge'], ['approve','--merge','--execute'], ['reverify']]) {
    assert.match((await h.runCli(...cmd,'--run',checked.runId)).stderr, /AW_PREMERGE_RESERVED/);
  }
  linked.lostApproval = true;
  assert.match((await run(await premerge())).stderr, /503/);
  linked.lostApproval = false;
  assert.ok(h.issues[0]!.labels.includes('stage:rework'));
  assert.ok(!h.issues[0]!.labels.includes('stage:ready-merge'));
  const pending = await backend.getEntry('PARENT');
  assert.equal(pending?.routing.passed_qa_sha, undefined);
  assert.equal(pending?.routing.request_id, reserved);
  await assert.rejects(backend.withDeliveryLease({ planKey: 'PARENT', gitlabIssue: '1' }, reserved, false,
    async () => assert.fail('cannot take over a reserved rework')), /AW_PREMERGE_RESERVED/);
  const r = await run(await premerge());
  assert.equal(r.code, 0, r.stderr + r.stdout);
  const latest = JSON.parse(r.stdout) as DeliveryState;
  assert.equal(latest.runId, reserved);
  assert.equal(latest.stage, 'AwaitingMerge');
  assert.equal(latest.qa, 'passed');
  assert.equal(latest.productFixes, 2);
  assert.equal(latest.gateBase, h.baseSha);
  assert.ok(latest.history.includes('Testing'));
  assert.equal(h.git('rev-parse',latest.candidateSha + '^'),checked.candidateSha);
  assert.equal(h.git('show',latest.candidateSha + ':src/extra.txt'),'ok restricted');
  assert.equal(latest.passedQaSha, latest.candidateSha);
  assert.equal(h.mrs.length, 2);
  assert.equal(h.mergeAttempts.length, 1);
  const after = await backend.getEntry('PARENT');
  assert.deepEqual(after?.task, updated?.task);
  assert.deepEqual(after?.approval, updated?.approval);
  assert.equal(after?.routing.passed_qa_sha, latest.candidateSha);
  assert.equal(JSON.parse((await run(approval)).stdout).runId, reserved);
  assert.equal(JSON.parse((await h.runCli(...args)).stdout).runId, next.runId);
  assert.match((await h.runCli('rework','--run',reserved,'--request',file)).stderr, /已用尽原单返修次数/);
  assert.equal((await h.runCli('approve','--merge','--run',reserved)).code, 0);
  assert.match(h.issues[0]!.description, /Human clarification: preserve customer input/);
  const finalIssue = h.issues[0]!;
  assert.ok(finalIssue.description.includes(customerNote));
  assert.doesNotMatch(updated!.issue.description!, /Basic Plan|glpat-only_synthetic_rework_fixture/);
  assert.equal(finalIssue.description.split(marker).length, adopted ? 2 : 1);
  assert.equal(finalIssue.description.split(marker)[1], priorText);
  assert.equal(updated?.adopted === true, adopted);
  if (adopted) {
    assert.equal(finalIssue.title, 'Existing parent');
    assert.ok(finalIssue.labels.includes('meeting'));
    linked.emptyList = false;
    const { evidence, closeRoot, repair, check } = await mergedRepairRoot(h, latest);
    await closeRoot();
    const rootIssue = structuredClone(finalIssue);
    h.issues[1]!.description += '\n' + customerNote;
    const closeLeaf = repair(leaf, await evidence('LEAF', leaf));
    // The earlier repair passed with the previous QA model. No other drift
    // may be hidden by reconstructing that historical model choice.
    const beforeClose = h.writes.length;
    await writeFile(h.configPath, JSON.stringify({ ...cfg, profiles: {
      ...cfg.profiles, dev: { ...cfg.profiles.dev, model: 'unrelated-change' },
    } }));
    const drift = await h.runCli(...closeLeaf, '--execute');
    assert.notEqual(drift.code, 0);
    assert.match(drift.stderr, /原运行配置指纹已改变/);
    assert.equal(h.writes.length, beforeClose);
    await writeFile(h.configPath, JSON.stringify(cfg));
    await check(closeLeaf, 2);
    await check(closeLeaf, 2, true);
    assert.ok(h.issues[1]!.description.includes(customerNote));
    assert.deepEqual(JSON.parse(await readFile(h.configPath, 'utf8')), cfg);
    assert.deepEqual(finalIssue, rootIssue);
    assert.equal(h.mergeAttempts.length, 2);
  }
});

test('a pending premerge rework blocks stale stacked development without hiding unrelated work', async t => {
  const linked = { rejectPublication: false };
  const h = await harness(t, { linked });
  const backend = new GitLabTaskBackend(h.repo, h.gitlab);
  const root = {
    plan_key: 'ROOT', title: 'Root', depth: 'feature', risks: [], depends_on: [],
    write_paths: ['src/app.txt'], acceptance: [{ id: 'AC-1', description: 'Output is ok', required: true }],
  };
  await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.baseSha }, [
    root, { ...root, plan_key: 'STACK', depends_on: ['ROOT'] }, { ...root, plan_key: 'OTHER' },
  ]);
  await writeFile(join(h.repo, '.workflow', 'delivery.json'), JSON.stringify({
    planKey: 'ROOT', developProfile: 'dev', testProfile: 'qa', fixProfile: 'fix', baseBranch: h.gitlab.target_branch,
    targetBranch: h.gitlab.target_branch, baseSha: h.baseSha, fixedCheckCommands: ['e2e'], selfCheckCommand: 'self', supplementCommands: [],
  }));
  const delivery = await h.runCli('run','delivery');
  assert.equal(delivery.code, 0, delivery.stderr + delivery.stdout);
  const current = JSON.parse(delivery.stdout);
  assert.equal(current.stage, 'AwaitingMerge');
  assert.equal((await backend.resolveStackBase('STACK'))?.baseSha, current.candidateSha);
  assert.equal((await backend.nextBoardTask())?.task.plan_key, 'STACK');
  const file = join(h.root, 'finding.json');
  await writeFile(file, JSON.stringify({ reason: 'a reproduced omission' }));
  const args = ['rework','--run',current.runId,'--request',file];
  const preview = await h.runCli(...args);
  assert.equal(preview.code, 0, preview.stderr);
  linked.rejectPublication = true;
  const paused = await h.runCli(...args,'--confirm-rework',JSON.parse(preview.stdout).confirm_rework);
  assert.match(paused.stderr, /503/);
  assert.ok(h.issues[0]!.labels.includes('stage:ready-merge'));
  await assert.rejects(backend.assertReady('STACK'), /AW_PREMERGE_RESERVED/);
  await assert.rejects(backend.resolveStackBase('STACK'), /AW_PREMERGE_RESERVED/);
  assert.equal((await backend.nextBoardTask())?.task.plan_key, 'OTHER');
});

test('a rework push cannot overwrite drift, rewind or resurrect a deleted branch', async t => {
  const h = await harness(t);
  const branch = 'feature/123-amount', ref = 'refs/heads/' + branch;
  const commit = (msg: string) => h.git(...gitAuthor, 'commit-tree', h.baseSha + '^{tree}', '-p', h.baseSha, '-m', msg);
  const a = commit('reviewed repair'), b = commit('parallel change');
  const remote = (...args: string[]) => h.git('--git-dir', h.remoteDir, ...args);
  h.git('push','--quiet','origin', b + ':' + ref);
  const push = () => pushCandidateBranch(h.repo, { branch, expectedHead: h.baseSha, candidateSha: a });
  await assert.rejects(push());
  await assert.rejects(pushCandidateBranch(h.repo, { branch, expectedHead: b, candidateSha: a }));
  assert.equal(remote('rev-parse',ref), b);
  remote('update-ref','-d',ref,b);
  await assert.rejects(push());
  remote('update-ref',ref,h.baseSha);
  await push();
  assert.equal(remote('rev-parse',ref), a);
});

for (const sensitive of [false, true]) test('opt-in quick delivery ' + (sensitive ? 'escalates on the actual diff' : 'uses focused effort and preserves required evidence'), async t => {
  const h = await harness(t);
  const cfg = JSON.parse(await readFile(h.configPath, 'utf8'));
  cfg.profiles.dev.effort = 'high';
  cfg.profiles.qa.effort = 'max';
  const registered = cfg.execution_targets.local.commands;
  registered.focus = registered.full = { binary_path: process.execPath, args: ['--version'] };
  const script = cfg.runtimes.codex.node_script_path;
  await writeFile(h.configPath, JSON.stringify(cfg));
  await writeFile(script, (await readFile(script, 'utf8')).replace("writeFileSync('src/app.txt', val);",
    "writeFileSync('src/app.txt', '" + (sensitive ? 'ok validateTenantID' : 'ok visible') + "');" +
    "writeFileSync('src/page.test.ts', \"import assert from 'node:assert/strict'; import {readFileSync} from 'node:fs'; assert.match(readFileSync('src/app.txt','utf8'),/^ok/);\");"));
  const policy = { quick_fix: { enabled: true, dev_effort: 'medium', qa_effort: 'low',
    checks_by_path: { 'src/': ['focus'] }, standard_checks: ['full'] } };
  await writeFile(join(h.repo,'.workflow','project.yaml'), JSON.stringify({ delivery_policy: policy }));
  const plan = { approval: { designRef: 'design.md', specRevision: h.baseSha }, tasks: [{
    plan_key: 'LAYOUT', title: 'Fix clipping', description: 'Reproduce on narrow screen. See docs/plans/receipt-layout.md',
    depth: 'bug_fix', write_paths: ['src/app.txt','src/page.test.ts'], depends_on: [], risks: [],
    test_diff_justification: { design_ref: 'design.md', spec_revision: h.baseSha, reason: '只新增窄屏回归用例。' },
    acceptance: [{ id: 'AC-1', required: true, description: 'Layout is readable', command: 'e2e' }],
  }] };
  await writeFile(join(h.repo,'.workflow','design.json'), JSON.stringify(plan));
  const preview = await h.runCli('triage');
  assert.equal(preview.code, 0, preview.stderr);
  assert.equal(h.writes.length, 0);
  const choice = JSON.parse(preview.stdout).tasks[0];
  assert.equal(choice.mode, 'quick');
  assert.equal(choice.review.mode_if_enabled, 'quick');
  assert.equal(choice.review.fixed_check_count, 2);
  assert.deepEqual(choice.review.sensitive_fields, []);
  assert.deepEqual(choice.checks, ['e2e','focus']);
  const approve = await h.runCli('approve');
  assert.equal(approve.code, 0, approve.stderr);
  const result = await h.runCli('run','delivery','--plan-key','LAYOUT');
  assert.equal(result.code, 0, result.stderr + result.stdout);
  const state = JSON.parse(result.stdout);
  assert.equal(state.stage, 'AwaitingMerge');
  assert.equal(state.passedQaSha, state.candidateSha);
  const store = new FileStateStore(h.repo);
  const selected = JSON.parse((await store.readArtifact(state.runId,'check-selection.json'))!);
  assert.equal(selected.mode, sensitive ? 'standard' : 'quick');
  assert.deepEqual(selected.checks, sensitive ? ['e2e','focus','full'] : ['e2e','focus']);
  const telemetry = JSON.parse((await store.readArtifact(state.runId,'telemetry.json'))!);
  assert.deepEqual(telemetry.stages.map((s: { requestedEffort: string }) => s.requestedEffort), ['medium', sensitive ? 'max' : 'low']);
  assert.deepEqual(telemetry.checks.filter((c: { stage: string }) => c.stage === 'ReadyForTest')
    .map((c: { commandId: string }) => c.commandId), selected.checks);
});

async function policyFixture(t: TestContext, { hotfix = true, quick = true, queue = true, requireDiffHost = false } = {}) {
  const production: ProductionFixture = { protected: true, released: false };
  const h = await harness(t, { production, requireDiffHost, linked: {}, autoMerge: true, postMergeStage: 'stage:ready-verify' });
  production.deployed = h.baseSha;
  const remote = (...a: string[]) => h.git('--git-dir', h.remoteDir, ...a);
  const set = (name: string, sha: string) => remote('update-ref','refs/heads/' + name,sha);
  const tip = (name: string) => remote('rev-parse','refs/heads/' + name);
  for (const branch of ['prod3','feature/test3']) set(branch, h.baseSha);
  await writeFile(join(h.repo, 'unreleased.txt'), 'not live');
  h.git('add', 'unreleased.txt');
  h.git(...gitAuthor,'commit','-qm','Unreleased work');
  h.git('push','--quiet','origin','feature/test6');
  const integration = tip('feature/test6');
  const cfg = JSON.parse(await readFile(h.configPath,'utf8'));
  const script = cfg.runtimes.codex.node_script_path;
  await writeFile(script,(await readFile(script,'utf8')).replace("writeFileSync('src/app.txt', val);","writeFileSync('src/app.txt', 'ok fixed');"));
  const policy = {
    ...(hotfix && { hotfix: { production_branch: 'prod3', staging_branch: 'feature/test3', environment: 'live' } }),
    priority_queue: queue, ...(quick && { quick_fix: { enabled: true } }),
  };
  await writeFile(join(h.repo,'.workflow','project.yaml'),JSON.stringify({ delivery_policy: policy }));
  const ordinary = { plan_key: 'NORMAL', title: 'Fix clipping', description: 'Reproduce with narrow screen',
    depth: 'bug_fix', write_paths: ['src/app.txt'], depends_on: [], risks: [],
    acceptance: [{ id:'AC-1',required:true,description:'Layout is readable',command:'e2e' }] };
  const plan = { approval: { designRef: 'design.md', specRevision: h.baseSha },
    tasks: [ordinary, hotfix ? { ...ordinary, plan_key: 'PATCH', hotfix: {
      production_branch: 'prod3', deployed_sha: h.baseSha, rollback_ref: 'v1' } } : { ...ordinary, plan_key: 'OTHER' }] };
  await writeFile(join(h.repo,'.workflow','design.json'),JSON.stringify(plan));
  const approve = async () => {
    const result = await h.runCli('approve');
    assert.equal(result.code, 0, result.stderr);
  };
  const deliver = async (...args: string[]) => {
    const result = await h.runCli(...args);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    const state = JSON.parse(result.stdout) as DeliveryState;
    assert.equal(state.stage, 'AwaitingMerge');
    assert.equal(state.passedQaSha, state.candidateSha);
    return state;
  };
  return { ...h, production, policy, remote, set, tip, integration, cfg, script, approve, deliver,
    store: new FileStateStore(h.repo), backend: new GitLabTaskBackend(h.repo, h.gitlab) };
}

test('production hotfix repairs an independent QA rejection on the same MR and deployment baseline', async t => {
  const h = await policyFixture(t);
  h.cfg.fast_fix_on_check_failure = false;
  await writeFile(h.configPath, JSON.stringify(h.cfg));
  const script = await readFile(h.script, 'utf8');
  await writeFile(h.script, script.replace("writeFileSync('src/app.txt', 'ok fixed');", "writeFileSync('src/app.txt', val);"));
  h.remote('config', 'core.logAllRefUpdates', 'true');
  await h.approve();
  const pending = JSON.parse((await h.runCli('gitlab', 'next', '--run')).stdout);
  await approveFixtureFix(h.root, pending, h.runCli);
  const state = await h.deliver('resume', '--run', pending.runId);
  assert.equal(state.productFixes, 1);
  assert.equal(state.history.filter(stage => stage === 'Testing').length, 2);
  assert.equal(h.mrs.length, 1);
  const mr = h.mrs[0]!;
  assert.equal(mr.target_branch, 'prod3');
  assert.equal(mr.source_branch, 'hotfix/2-patch');
  const first = h.remote('rev-parse', state.candidateSha + '^');
  assert.equal(h.remote('rev-parse', first + '^'), h.baseSha);
  assert.deepEqual(h.remote('reflog', 'show', '--format=%H', 'refs/heads/' + mr.source_branch).split('\n'), [state.candidateSha, first]);
  const notes = h.notes.filter(n => n.issueIid === 2).map(n => n.body);
  assert.equal(notes.filter(body => body.includes('kind=dev_handoff')).length, 2);
  assert.ok(notes.some(body => body.includes('FAIL (product_defect)') && body.includes(first)));
  assert.ok(notes.some(body => body.includes('`PASS`') && body.includes('独立测试报告') && body.includes(state.candidateSha)));
  assert.equal(h.tip(mr.source_branch), state.candidateSha);
  assert.equal(h.tip('prod3'), h.baseSha);
  assert.equal(h.tip('feature/test6'), h.integration);
  assert.equal(h.mergeAttempts.length, 0);
});

for (const when of ['before', 'after']) test('production hotfix resumes a repair when the source branch lookup fails ' +
    when + ' the second push', async t => {
  const h = await policyFixture(t);
  h.cfg.fast_fix_on_check_failure = false;
  await writeFile(h.configPath, JSON.stringify(h.cfg));
  const script = await readFile(h.script, 'utf8');
  await writeFile(h.script, script.replace("writeFileSync('src/app.txt', 'ok fixed');", "writeFileSync('src/app.txt', val);"));
  h.production.failRepairLookup = when === 'before' ? 1 : 2;
  h.remote('config', 'core.logAllRefUpdates', 'true');
  await h.approve();
  const pending = JSON.parse((await h.runCli('gitlab', 'next', '--run')).stdout);
  await approveFixtureFix(h.root, pending, h.runCli);
  const result = await h.runCli('resume', '--run', pending.runId);
  assert.equal(result.code, 1, result.stderr);
  const first = JSON.parse(result.stdout);
  assert.equal(first.stage, 'Paused');
  assert.match(first.reason, /503/);
  assert.equal(first.productFixes, 1);
  const source = h.mrs[0]!.source_branch;
  const remote = h.tip(source);
  const previous = h.git('rev-parse', first.candidateSha + '^');
  assert.equal(remote, when === 'before' ? previous : first.candidateSha);
  const route = parseIssueHandoffHeader(h.issues[1]!.description);
  assert.equal(route?.candidate_sha, previous);
  assert.deepEqual(h.issues[1]!.labels, ['stage:blocked']);
  const recovered = await h.deliver('resume', '--run', first.runId);
  assert.equal(recovered.runId, first.runId);
  assert.equal(recovered.productFixes, 1);
  assert.equal(recovered.candidateSha, first.candidateSha);
  assert.equal(h.tip(source), first.candidateSha);
  assert.deepEqual(h.remote('reflog', 'show', '--format=%H', 'refs/heads/' + source).split('\n'), [first.candidateSha, previous]);
  assert.equal(h.tip('prod3'), h.baseSha);
  assert.equal(h.mrs.length, 1);
});

test('production hotfix uses the deployed baseline, blocks drift and auto-merge, then verifies release and both syncs', async t => {
  const h = await policyFixture(t);
  const { production, policy, remote, set, tip, integration } = h;
  production.deployed = 'e'.repeat(40);
  assert.notEqual((await h.runCli('approve')).code,0);
  production.deployed = h.baseSha;
  production.protected = false;
  assert.notEqual((await h.runCli('approve')).code,0);
  assert.equal(h.writes.length,0);
  production.protected = true;
  h.git('config','remote.origin.pushurl',h.root);
  assert.notEqual((await h.runCli('approve')).code,0);
  assert.equal(h.writes.length,0);
  h.git('config','--unset','remote.origin.pushurl');
  const approve = await h.runCli('approve');
  assert.equal(approve.code,0,approve.stderr);
  const savedToken = process.env[h.gitlab.token_env];
  process.env[h.gitlab.token_env] = fixtureToken;
  t.after(() => {
    if (savedToken === undefined) delete process.env[h.gitlab.token_env];
    else process.env[h.gitlab.token_env] = savedToken;
  });
  const api = new GitLabTaskBackend(h.repo, h.gitlab, [fixtureGitLabUser], policy);
  for (const targetBranch of ['prod3','hotfix/91-demo']) {
    await assert.rejects(api.ensureMergeRequest({sourceBranch:'bugfix/work',targetBranch,
      title:'ordinary', description:'ordinary', issueIid:1}), /production merge route/);
  }
  assert.equal((await api.nextBoardTask({ preferHotfix: true }))?.task.plan_key, 'PATCH');
  set('prod3',integration);
  const blocked = await h.runCli('run','delivery','--plan-key','PATCH');
  assert.notEqual(blocked.code,0);
  assert.equal(h.mrs.length,0);
  assert.ok(!await api.deliveryOwner('2'));
  set('prod3',h.baseSha);
  const run = await h.runCli('gitlab','next','--run');
  assert.equal(run.code,0,run.stderr + run.stdout);
  const state = JSON.parse(run.stdout), candidate = state.candidateSha;
  assert.equal(state.stage,'AwaitingMerge');
  assert.equal(state.passedQaSha,candidate);
  assert.equal(remote('rev-parse',candidate + '^'),h.baseSha);
  assert.equal(tip('prod3'),h.baseSha);
  assert.equal(tip('feature/test6'),integration);
  const mr = h.mrs[0]!;
  assert.equal(mr.target_branch,'prod3');
  assert.match(mr.source_branch,/^hotfix\//);
  assert.equal(tip(mr.source_branch),candidate);
  const count = h.writes.length;
  const status = async (stage: string) => {
    const result = await h.runCli('hotfix','status','--run',state.runId);
    assert.equal(JSON.parse(result.stdout).stage,stage,result.stderr + result.stdout);
    assert.equal(result.code,stage === 'verified' ? 0 : 1);
    assert.equal(JSON.parse(result.stdout).effect_verified, false);
    if (stage === 'verified') assert.match(JSON.parse(result.stdout).next, /实际修复效果尚未验证.*回归/);
  };
  assert.notEqual((await h.runCli('approve','--merge','--execute','--run',state.runId)).code,0);
  assert.equal(h.mergeAttempts.length,0);
  await status('awaiting_merge');
  set('prod3',integration);
  await status('unverified');
  Object.assign(mr,{state:'merged',sha:candidate,merge_commit_sha:candidate,merged_at:'2026-12-27T10:00:00Z'});
  set('prod3',candidate);
  await status('awaiting_deployment');
  production.deployed = candidate;
  production.released = true;
  await status('awaiting_sync');
  set('feature/test6',remote(...gitAuthor,'commit-tree',integration + '^{tree}','-p',integration,'-p',candidate,'-m','sync'));
  await status('awaiting_sync');
  set('feature/test3',candidate);
  await status('verified');
  const finish = (sha: string) => h.runCli('hotfix','finalize','--run',state.runId,'--deployed-sha',sha);
  assert.notEqual((await finish(candidate)).code,0);
  const issue = h.issues.find(i => i.iid === 2)!;
  issue.state = 'closed';
  issue.labels = ['stage:done'];
  assert.notEqual((await finish(integration)).code,0);
  const done = await finish(candidate);
  assert.equal(done.code,0,done.stderr);
  assert.equal(JSON.parse(done.stdout).stage,'Done');
  assert.equal((await finish(candidate)).code,0);
  await status('verified');
  assert.equal(h.writes.length,count);
  const next = await h.runCli('gitlab','next');
  assert.equal(JSON.parse(next.stdout).task.plan_key,'NORMAL');
  const subsequent = await h.runCli('gitlab','next','--run','--drain');
  assert.equal(subsequent.code,0,subsequent.stderr + subsequent.stdout);
  assert.deepEqual(JSON.parse(subsequent.stdout).runs.map((r: { planKey: string }) => r.planKey),['NORMAL']);
  assert.equal(h.mrs[1]!.target_branch,'feature/test6');
  assert.equal(tip('prod3'),candidate);
});

for (const scope of ['standalone hotfix', 'ordinary queued task', 'ordinary task without policies']) test(scope +
    ' reverify reruns every mandatory check from the original recipe', async t => {
  const production = scope === 'standalone hotfix';
  const h = await policyFixture(t, { hotfix: production, quick: false, queue: scope === 'ordinary queued task' });
  if (scope === 'ordinary task without policies') await writeFile(join(h.repo, '.workflow', 'project.yaml'), '{}');
  h.cfg.execution_targets.local.commands.releaseaudit = { binary_path: process.execPath, args: ['--version'] };
  await writeFile(h.configPath, JSON.stringify(h.cfg));
  await h.approve();
  const request = join(h.root, 'delivery.json');
  const fixedCheckCommands = ['e2e', 'releaseaudit'];
  await writeFile(request, JSON.stringify({ planKey: production ? 'PATCH' : 'NORMAL', developProfile: 'dev', testProfile: 'qa', fixProfile: 'fix',
    selfCheckCommand: 'self', fixedCheckCommands, supplementCommands: [] }));
  const first = await h.deliver('run', 'delivery', '--request', request);
  if (production) {
    const original = await readFile(h.configPath, 'utf8');
    delete h.cfg.execution_targets.local.commands.releaseaudit;
    await writeFile(h.configPath, JSON.stringify(h.cfg));
    const preview = await h.runCli('role', 'check', '--run', first.runId, '--role', 'qa', '--json');
    assert.equal(JSON.parse(preview.stdout).handoff.status, 'invalid', preview.stderr);
    const rejected = await h.runCli('reverify', '--run', first.runId);
    assert.notEqual(rejected.code, 0);
    assert.equal((await h.backend.deliveryOwner('2'))?.runId, first.runId);
    await writeFile(h.configPath, original);
  }
  const next = await h.deliver('reverify', '--run', first.runId);
  assert.notEqual(next.runId, first.runId);
  assert.notEqual(next.requestId, first.requestId);
  assert.equal(next.candidateSha, first.candidateSha);
  for (const state of [first, next]) {
    const { recipe } = JSON.parse((await h.store.readArtifact(state.runId, 'local-recipe.json'))!);
    assert.deepEqual(recipe.fixedCheckCommands, fixedCheckCommands);
    const id = deliveryClientId(state.requestId!, 'ReadyForTest', 'releaseaudit');
    const receipt = JSON.parse((await h.store.readArtifact(state.runId, 'fixed-' + id + '.json'))!);
    assert.equal(receipt.command_id, 'releaseaudit');
    assert.equal(receipt.request_id, state.requestId);
    assert.equal(receipt.candidateSha, state.candidateSha);
    assert.equal(receipt.exit_code, 0);
  }
});

async function pausedRework(t: TestContext, queue: boolean, quick = true) {
  const h = await policyFixture(t, { hotfix: false, queue, quick });
  if (!quick && !queue) await writeFile(join(h.repo, '.workflow', 'project.yaml'), '{}');
  h.cfg.auto_fix = false;
  await writeFile(h.configPath, JSON.stringify(h.cfg));
  await h.approve();
  const script = await readFile(h.script, 'utf8');
  await writeFile(h.script, script.replace('const ok = !conflict && proof.exit_code === 0;', 'const ok = false;'));
  const result = await h.runCli('gitlab', 'next', '--run');
  assert.equal(result.code, 1);
  const first = JSON.parse(result.stdout) as DeliveryState;
  assert.equal(first.stage, 'Paused');
  assert.equal(JSON.parse((await h.store.readArtifact(first.runId, 'result.json'))!).failure_kind, 'product_defect');
  assert.deepEqual(h.issues[0]!.labels, ['stage:rework']);
  assert.equal((await h.backend.deliveryOwner('1'))?.runId, first.runId);
  await writeFile(h.script, script.replace('ok fixed', 'ok next'));
  return { ...h, first };
}

for (const quick of [true, false]) test('without a queue cannot reclaim paused rework as a new delivery, quick=' + quick, async t => {
  const h = await pausedRework(t, false, quick);
  const before = await h.store.readState(h.first.runId);
  const writes = h.writes.length;
  const retry = await h.runCli('gitlab', 'next', '--run');
  assert.equal(retry.code, 1, retry.stdout);
  assert.match(retry.stderr, /existing delivery owns/i);
  assert.equal(h.writes.length, writes);
  assert.equal((await h.backend.deliveryOwner('1'))?.runId, h.first.runId);
  assert.deepEqual(await h.store.readState(h.first.runId), before);
  assert.equal(h.tip(h.mrs[0]!.source_branch), h.first.candidateSha);
});

async function deliverOther(h: Awaited<ReturnType<typeof policyFixture>>) {
  const preview = await h.runCli('gitlab', 'next');
  assert.equal(preview.code, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).task.plan_key, 'OTHER');
  const next = await h.deliver('gitlab', 'next', '--run');
  assert.equal((await h.backend.deliveryOwner('2'))?.runId, next.runId);
  assert.deepEqual(h.issues[1]!.labels, ['stage:ready-merge']);
  assert.equal(parseIssueHandoffHeader(h.issues[1]!.description)?.passed_qa_sha, next.candidateSha);
}

test('stale design at first dispatch leaves no owner or reservation blocking the next issue', async t => {
  const h = await policyFixture(t, { hotfix: false });
  await h.approve();
  await writeFile(join(h.repo, 'design.md'), '# Updated design');
  h.git('add', 'design.md');
  h.git(...gitAuthor, 'commit', '-qm', 'New design');
  const writes = h.writes.length;
  const rejectStale = async () => {
    const rejected = await h.runCli('gitlab', 'next', '--run');
    assert.equal(rejected.code, 1);
    assert.match(rejected.stderr, /Design baseline is stale/i);
    assert.equal(h.writes.length, writes);
    assert.equal(await h.backend.deliveryOwner('1'), undefined);
    assert.equal(await h.backend.deliveryOwner('2'), undefined);
    const cursor = await h.store.readArtifact('gitlab-priority-queue', 'cursor.json');
    assert.equal(JSON.parse(cursor ?? '{}').ticket ?? null, null);
  };
  await rejectStale();
  h.issues[0]!.labels = ['stage:blocked'];
  // Both issues use the same approved design.
  await rejectStale();
  h.git(...gitAuthor, 'revert', '--no-edit', 'HEAD');
  await deliverOther(h);
  assert.equal(await h.backend.deliveryOwner('1'), undefined);
});

for (const [queue, quick] of [[true, true], [false, true], [false, false]]) test(
  'cancelling paused rework lets the queue deliver the next issue without reclaiming the old one ' + [queue, quick], async t => {
  const h = await pausedRework(t, queue!, quick);
  const cancelled = await h.runCli('cancel', '--run', h.first.runId);
  assert.equal(cancelled.code, 0, cancelled.stderr);
  const writes = h.writes.length;
  await deliverOther(h);
  assert.ok(!h.writes.slice(writes).some(path => /^issues\/1(?:\/|$)/.test(path)));
  assert.equal((await h.backend.deliveryOwner('1'))?.runId, h.first.runId);
  assert.equal((await h.store.readState<DeliveryState>(h.first.runId))?.stage, 'Cancelled');
  assert.equal(h.tip(h.mrs[0]!.source_branch), h.first.candidateSha);
});

for (const failure of ['before', 'after'] as const) {
  test('hotfix resume keeps one handoff and MR after HTTP 503 ' + failure + ' comment storage', async t => {
    const h = await policyFixture(t);
    await h.approve();
    h.production.failHandoff = failure;
    const result = await h.runCli('gitlab', 'next', '--run');
    assert.equal(result.code, 1);
    const first = JSON.parse(result.stdout) as DeliveryState;
    assert.equal(first.stage, 'Paused');
    assert.match(first.reason!, /HTTP 503/);
    assert.equal(h.mrs.length, 1);
    const mr = h.mrs[0]!;
    assert.equal(mr.target_branch, 'prod3');
    assert.equal(h.tip(mr.source_branch), first.candidateSha);
    const handoffs = () => h.notes.filter(note => note.issueIid === 2 && note.body.includes('kind=dev_handoff'));
    const saved = failure === 'after' ? 1 : 0;
    assert.equal(handoffs().length, saved);
    const moved = failure === 'after' ? h.baseSha : h.integration;
    h.set(mr.source_branch, moved);
    const drift = await h.runCli('resume', '--run', first.runId);
    assert.equal(drift.code, 1);
    assert.equal(h.tip(mr.source_branch), moved);
    assert.equal(handoffs().length, saved);
    h.set(mr.source_branch, first.candidateSha);
    const next = await h.deliver('resume', '--run', first.runId);
    assert.equal(next.runId, first.runId);
    assert.equal(next.candidateSha, first.candidateSha);
    assert.equal(h.mrs.length, 1);
    assert.equal(h.tip(mr.source_branch), first.candidateSha);
    assert.equal(handoffs().length, 1);
    assert.equal(h.mergeAttempts.length, 0);
    assert.equal(h.tip('prod3'), h.baseSha);
  });
}

test('hotfix approval with different-host QA rejects the whole plan before GitLab writes', async t => {
  const h = await policyFixture(t, { requireDiffHost: true });
  const result = await h.runCli('approve');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /different.host|异机|跨主机|不同主机/i);
  assert.deepEqual(h.writes, []);
  assert.equal(h.tip('prod3'), h.baseSha);
});

test('hotfix status accepts the original timeout override and rejects a changed value', async t => {
  const h = await policyFixture(t);
  await h.approve();
  const override = join(h.root, 'timeout.json');
  await writeFile(override, JSON.stringify({ stage_timeout_ms: 900000 }));
  const state = await h.deliver('run', 'delivery', '--plan-key', 'PATCH', '--override', override);
  const writes = h.writes.length;
  const status = async () => {
    const result = await h.runCli('hotfix', 'status', '--run', state.runId, '--override', override);
    assert.equal(result.code, 1, result.stderr);
    return JSON.parse(result.stdout).stage;
  };
  assert.equal(await status(), 'awaiting_merge');
  await writeFile(override, JSON.stringify({ stage_timeout_ms: 910000 }));
  assert.equal(await status(), 'unverified');
  const sha = state.candidateSha;
  Object.assign(h.mrs[0]!, { state: 'merged', sha, merge_commit_sha: sha, merged_at: '2026-12-27T10:00:00Z' });
  h.set('prod3', sha);
  h.set('feature/test3', sha);
  h.set('feature/test6', h.remote(...gitAuthor, 'commit-tree', h.integration + '^{tree}', '-p', h.integration, '-p', sha, '-m', 'sync'));
  Object.assign(h.production, { deployed: sha, released: true });
  Object.assign(h.issues[1]!, { state: 'closed', labels: ['stage:done'] });
  const finish = () => h.runCli('hotfix', 'finalize', '--run', state.runId, '--deployed-sha', sha, '--override', override);
  assert.notEqual((await finish()).code, 0);
  await writeFile(override, JSON.stringify({ stage_timeout_ms: 900000 }));
  const done = await finish();
  assert.equal(done.code, 0, done.stderr);
  assert.equal(JSON.parse(done.stdout).stage, 'Done');
  assert.equal(h.writes.length, writes);
});

test('hotfix resume cannot recreate a missing issue owner after a lost handoff', async t => {
  const h = await policyFixture(t);
  await h.approve();
  h.production.failHandoff = 'before';
  const first = JSON.parse((await h.runCli('gitlab', 'next', '--run')).stdout);
  assert.match(first.reason, /HTTP 503/);
  const owner = h.backend.deliveryKey('2');
  assert.equal((await h.backend.deliveryOwner('2'))?.runId, first.runId);
  await rm(join(h.repo, '.agent-runtime', 'runs', owner, 'state.json'));
  const count = h.writes.length;
  const retry = await h.runCli('resume', '--run', first.runId);
  assert.equal(retry.code, 1, retry.stdout);
  assert.equal(await h.backend.deliveryOwner('2'), undefined);
  assert.equal(h.writes.length, count);
});

test('hotfix pins both GitLab CI targets at approval and validates them again at dispatch', async t => {
  const h = await policyFixture(t);
  const { api_base_url, project_id, token_env } = h.gitlab;
  const target = { kind: 'gitlab-ci', api_base_url, project_id, token_env, ref: 'verify', job_name: 'verify',
    artifact_paths: [], known_commands: ['self', 'e2e'] };
  const save = () => writeFile(h.configPath, JSON.stringify(h.cfg));
  h.cfg.execution_targets.verify = target;
  for (const name of ['dev', 'qa']) {
    h.cfg.profiles[name].execution_target = 'verify';
    await save();
    const result = await h.runCli('approve');
    assert.equal(result.code, 1);
    assert.match(result.stderr, /expected_ref_sha/);
    assert.deepEqual(h.writes, []);
    h.cfg.profiles[name].execution_target = 'local';
  }
  h.cfg.profiles.dev.execution_target = 'verify';
  h.cfg.execution_targets.verify = { ...target, expected_ref_sha: 'f'.repeat(40) };
  await save();
  await h.approve();
  const writes = h.writes.length;
  h.cfg.execution_targets.verify = target;
  await save();
  const rejected = await h.runCli('gitlab', 'next', '--run');
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /expected_ref_sha/);
  assert.equal(h.writes.length, writes);
  assert.equal(h.mrs.length, 0);
});

test('static review blocker with a missing supplement reference preserves the sealed failure and requests rework', async t => {
  const h = await policyFixture(t, { hotfix: false, quick: false, queue: false });
  h.cfg.auto_fix = false;
  await writeFile(h.configPath, JSON.stringify(h.cfg));
  await h.approve();
  const script = (await readFile(h.script,'utf8')).replace('const ok = !conflict && proof.exit_code === 0;', 'const ok = false;')
    .replace('producer: proof.producer, evidence_ref: proof.evidence_ref', "producer: 'qa_supplement', evidence_ref: null");
  await writeFile(h.script, script);
  const result = await h.runCli('gitlab', 'next', '--run');
  const state = JSON.parse(result.stdout);
  assert.equal(state.stage, 'Paused');
  const report = JSON.parse((await h.store.readArtifact(state.runId, 'result.json'))!);
  assert.equal(report.status, 'failed');
  assert.equal(report.failure_kind, 'product_defect');
  assert.equal(report.summary, 'App output is broken.');
  assert.equal(report.acceptance[0].status, 'not_run');
  assert.equal(report.acceptance[0].executed, false);
  assert.equal(report.acceptance[0].evidence_ref, null);
  assert.equal(report.tested_commit, state.candidateSha);
  assert.ok(await h.store.readArtifact(state.runId, 'result-seal.json'));
  assert.match((await h.store.readArtifact(state.runId, 'transcript.jsonl'))!, /QA review blocker retained/);
  assert.deepEqual(h.issues[0]!.labels, ['stage:rework']);
  assert.equal(state.passedQaSha, undefined);
});

test('quick-only rework validates the design before claiming and keeps the standard checks', async t => {
  const h = await policyFixture(t, { hotfix: false, queue: false });
  h.cfg.execution_targets.local.commands.full = { binary_path: process.execPath, args: ['--version'] };
  await writeFile(h.configPath, JSON.stringify(h.cfg));
  await writeFile(join(h.repo, '.workflow', 'project.yaml'), JSON.stringify({
    delivery_policy: { quick_fix: { enabled: true, standard_checks: ['full'] } },
  }));
  await h.approve();
  h.issues[0]!.labels = ['stage:rework'];
  h.issues[1]!.labels = ['stage:blocked'];
  await writeFile(join(h.repo, 'design.md'), '# Stale design');
  h.git('add', 'design.md');
  h.git(...gitAuthor, 'commit', '-qm', 'New design');
  const start = await h.runCli('gitlab', 'next', '--run');
  assert.match(start.stderr, /Design baseline is stale/i);
  assert.equal(await h.backend.deliveryOwner('1'), undefined);
  h.git(...gitAuthor, 'revert', '--no-edit', 'HEAD');
  const state = await h.deliver('gitlab', 'next', '--run');
  const selected = JSON.parse((await h.store.readArtifact(state.runId, 'check-selection.json'))!);
  assert.equal(selected.mode, 'standard');
  assert.ok(selected.checks.includes('full'));
});

test('QA target change cannot lose a failed path-triggered build or reuse its old receipt', async t => {
  const h = await policyFixture(t, { hotfix: false, quick: false, queue: false });
  await writeFile(join(h.repo, '.workflow', 'project.yaml'), '{}');
  h.cfg.auto_fix = false;
  const local = h.cfg.execution_targets.local;
  const alt = structuredClone(local);
  h.cfg.execution_targets.alt = alt;
  local.commands.releaseaudit = { binary_path: process.execPath, args: ['-e', 'process.exit(1)'] };
  local.commands.unmatched = { binary_path: process.execPath, args: ['-e', 'process.exit(1)'] };
  local.build_checks = { releaseaudit: ['src/'], unmatched: ['other/'] };
  await writeFile(h.configPath, JSON.stringify(h.cfg));
  await h.approve();
  const raw = await h.runCli('run', 'delivery', '--plan-key', 'NORMAL');
  const first = JSON.parse(raw.stdout) as DeliveryState;
  assert.equal(first.stage, 'Paused', raw.stderr);
  const receipt = async (state: DeliveryState) => {
    const id = deliveryClientId(state.requestId!, 'ReadyForTest', 'releaseaudit');
    return JSON.parse((await h.store.readArtifact(state.runId, 'fixed-' + id + '.json'))!);
  };
  assert.equal((await receipt(first)).exit_code, 1);

  h.cfg.profiles.qa.execution_target = 'alt';
  h.cfg.profiles.qa.model = 'replacement';
  await writeFile(h.configPath, JSON.stringify(h.cfg));
  const n = h.writes.length;
  const preview = await h.runCli('role', 'check', '--run', first.runId, '--role', 'qa', '--json');
  assert.equal(JSON.parse(preview.stdout).handoff.status, 'invalid', preview.stderr);
  assert.match(JSON.parse(preview.stdout).handoff.detail, /AW_UNKNOWN_CHECK_COMMAND/);
  const rejected = await h.runCli('reverify', '--run', first.runId);
  assert.match(rejected.stderr, /AW_UNKNOWN_CHECK_COMMAND.*releaseaudit/);
  assert.equal((await h.backend.deliveryOwner('1'))?.runId, first.runId);
  assert.equal(n, h.writes.length);

  // Even without a new path rule, the replacement must rerun the matching build.
  alt.commands.releaseaudit = { binary_path: process.execPath, args: ['--version'] };
  await writeFile(h.configPath, JSON.stringify(h.cfg));
  const next = await h.deliver('reverify', '--run', first.runId);
  const proof = await receipt(next);
  assert.equal(proof.exit_code, 0);
  assert.equal(proof.candidateSha, first.candidateSha);
  assert.equal(proof.request_id, next.requestId);
  assert.notEqual(next.requestId, first.requestId);
});

test('two consecutive linked repairs remain traceable across a model change and multiple quota retries', async t => {
  const h = await harness(t, { linked: {}, postMergeStage: 'stage:verify-staging' });
  const backend = new GitLabTaskBackend(h.repo, h.gitlab);
  const store = new FileStateStore(h.repo);
  const cfg = JSON.parse(await readFile(h.configPath, 'utf8'));
  const script = cfg.runtimes.codex.node_script_path;
  const fixture = (await readFile(script, 'utf8')).replace("writeFileSync('src/app.txt', val);",
    "writeFileSync('src/app.txt', prompt.task.plan_key === 'PARENT' ? 'bad' : (prompt.task.plan_key === 'SECOND' ? 'ok FIRST and SECOND' : 'ok FIRST'));")
    .replace('const ok = !conflict', "const ok = !(prompt.task.plan_key === 'PARENT' && readFileSync('src/app.txt','utf8') === 'ok FIRST') && !conflict");
  await writeFile(script, fixture);
  const deliver = async (key: string, parent?: DeliveryState) => {
    await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.baseSha }, [{
      plan_key: key, title: key, depth: parent ? 'bug_fix' : 'feature', risks: [], depends_on: [],
      write_paths: ['src/app.txt'], acceptance: [{ id: 'AC-1', description: 'Check app output', required: true }],
    }]);
    const target = h.mrs[0]?.source_branch ?? h.gitlab.target_branch;
    await writeFile(join(h.repo, '.workflow', 'delivery.json'), JSON.stringify({
      planKey: key, developProfile: 'dev', testProfile: 'qa', baseBranch: target, targetBranch: target,
      baseSha: parent?.candidateSha ?? h.baseSha, selfCheckCommand: 'self', fixedCheckCommands: ['e2e'], supplementCommands: [],
    }));
    const ret = await h.runCli('run', 'delivery');
    assert.ok(ret.stdout.startsWith('{'), ret.stderr);
    const state = JSON.parse(ret.stdout) as DeliveryState;
    assert.equal(state.stage, parent ? 'AwaitingMerge' : 'Paused', ret.stdout);
    return state;
  };
  const paused = async (...args: string[]) => {
    const ret = await h.runCli(...args);
    assert.ok(ret.stdout.startsWith('{'), ret.stderr);
    const state = JSON.parse(ret.stdout) as DeliveryState;
    assert.equal(state.stage, 'Paused', ret.stdout);
    return state;
  };
  const land = async (owner: DeliveryState, child: DeliveryState) => {
    const args = ['approve', '--merge', '--run', child.runId, '--repair-of', owner.runId];
    const pre = await h.runCli(...args);
    assert.equal(pre.code, 0, pre.stderr);
    const act = await h.runCli(...args, '--execute', '--confirm-exclusive', JSON.parse(pre.stdout).confirm_exclusive);
    assert.equal(act.code, 0, act.stderr);
    assert.equal((await store.readState<DeliveryState>(child.runId))?.stage, 'Done');
  };
  const root = await deliver('PARENT');
  const parent = await paused('reverify', '--run', root.runId);
  const first = await deliver('FIRST', parent);
  await land(parent, first);
  const verify = ['reverify', '--run', parent.runId, '--after-repair', first.runId];
  cfg.profiles.qa.model = 'next-reviewer';
  const drifted = structuredClone(cfg);
  drifted.profiles.dev.model = 'unrelated-change';
  await writeFile(h.configPath, JSON.stringify(drifted));
  const writes = h.writes.length;
  assert.match((await h.runCli(...verify)).stderr, /原运行配置指纹已改变/);
  assert.equal(h.writes.length, writes);
  await writeFile(h.configPath, JSON.stringify(cfg));
  const middle = await paused(...verify);
  const report = JSON.parse((await store.readArtifact(middle.runId, 'result.json'))!);
  assert.equal(report.failure_kind, 'product_defect');
  assert.equal(report.actual_model, 'next-reviewer');
  const second = await deliver('SECOND', middle);
  await land(middle, second);

  await writeFile(script, fixture.replace('emit(JSON.stringify(out));',
    "emit(JSON.stringify({...out,status:'blocked',failure_kind:'quota',acceptance:[]}));"));
  const quota = await paused('reverify', '--run', middle.runId, '--after-repair', second.runId);
  assert.equal(quota.qa, 'blocked');
  const retry = await paused('resume', '--run', quota.runId);
  assert.equal(retry.retryFromRequestId, quota.requestId);
  await writeFile(script, fixture);
  const result = await h.runCli('resume', '--run', quota.runId);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  const final = JSON.parse(result.stdout) as DeliveryState;
  assert.equal(final.retryFromRequestId, retry.requestId);
  assert.equal(h.git('show', final.candidateSha + ':src/app.txt'), 'ok FIRST and SECOND');
  const { evidence, closeRoot, repair, check } = await mergedRepairRoot(h, final);
  await closeRoot();
  const closeFirst = repair(first, await evidence('FIRST', first));
  const closeSecond = repair(second, await evidence('SECOND', second));
  const reject = async (match: RegExp) => {
    const n = h.writes.length;
    const rejected = await h.runCli(...closeFirst, '--execute');
    assert.notEqual(rejected.code, 0);
    assert.match(rejected.stderr, match);
    assert.equal(h.writes.length, n);
  };
  const archive = (id: string) => 'qa-' + createHash('sha256').update(id).digest('hex') + '.json';
  const file = archive(quota.requestId!);
  const old = (await store.readArtifact(final.runId, file))!;
  const link = JSON.parse(old);
  assert.equal(link.nextRequestId, retry.requestId);
  await store.writeArtifact(final.runId, file, JSON.stringify({ ...link, nextRequestId: undefined }));
  await reject(/缺少连续复验/);
  await store.writeArtifact(final.runId, file, JSON.stringify({ ...link, nextRequestId: quota.requestId }));
  await reject(/重复或无效/);
  await store.writeArtifact(final.runId, file, JSON.stringify({ ...link, seal: { ...link.seal, digest: 'changed' } }));
  await reject(/封存校验失败/);
  await store.writeArtifact(final.runId, file, old);
  const mr = h.mrs[2]!;
  const target = mr.target_branch;
  mr.target_branch = h.gitlab.target_branch;
  await reject(/已合并 MR/);
  mr.target_branch = target;
  // A legacy last hop still has an exact predecessor in the current state.
  const lastFile = archive(retry.requestId!);
  const last = (await store.readArtifact(final.runId, lastFile))!;
  await store.writeArtifact(final.runId, lastFile, JSON.stringify({ ...JSON.parse(last), nextRequestId: undefined }));
  await check(closeFirst, 2);
  await store.writeArtifact(final.runId, lastFile, last);
  await check(closeSecond, 3, true);
  await check(closeFirst, 2, true);
  await check(closeFirst, 2, true);
});


test('ordinary merge rechecks live issue, owner and receipts before preview or execution', async t => {
  const h = await harness(t, { removeSourceBranch: false });
  const state = await deliverForMerge(h);
  const store = new FileStateStore(h.repo), issue = h.issues[0]!;
  const backend = new GitLabTaskBackend(h.repo, h.gitlab);
  const key = backend.deliveryKey(String(issue.iid));
  const owner = await store.readState(key);
  const writes = h.writes.length;
  const reject = async (reason: RegExp) => {
    const before = structuredClone(issue);
    for (const args of [[], ['--execute']]) {
      const result = await h.runCli('approve', '--merge', '--run', state.runId, ...args);
      assert.equal(result.code, 1, result.stdout);
      assert.match(result.stderr, reason);
    }
    assert.deepEqual(h.mergeAttempts, []);
    assert.equal(h.writes.length, writes);
    assert.deepEqual(issue, before);
    assert.deepEqual(await store.readState(state.runId), state);
  };
  for (const labels of [['stage:blocked'], ['stage:rework'], ['stage:ready-merge', 'claimed:other-host']]) {
    issue.labels = labels;
    await reject(/stage:ready-merge/);
  }
  issue.labels = ['stage:ready-merge'];
  issue.state = 'closed';
  await reject(/stage:ready-merge/);
  issue.state = 'opened';
  await store.writeState(key, { runId: 'another-owner' });
  await reject(/Superseded GitLab QA owner/);
  await store.writeState(key, owner);
  const seal = JSON.parse((await store.readArtifact(state.runId, 'result-seal.json'))!);
  const receipt = Object.keys(seal.proofs).find(name => name.startsWith('fixed-'))!;
  assert.ok(receipt);
  const original = (await store.readArtifact(state.runId, receipt))!;
  await rm(join(h.repo, '.agent-runtime', 'runs', state.runId, receipt));
  await reject(/QA receipts missing or inconsistent/);
  await store.writeArtifact(state.runId, receipt, JSON.stringify({ ...JSON.parse(original), command_id: 'wrong' }));
  await reject(/QA receipts missing or inconsistent/);
  await store.writeArtifact(state.runId, receipt, original);
  const manifest = (await store.readArtifact(state.runId, 'delivery-input.json'))!;
  await store.writeArtifact(state.runId, 'delivery-input.json', JSON.stringify({ ...JSON.parse(manifest), base: state.candidateSha }));
  await reject(/QA receipts missing or inconsistent/);
  await store.writeArtifact(state.runId, 'delivery-input.json', manifest);
  await store.writeArtifact(state.runId, 'result-seal.json', JSON.stringify({ ...seal,
    proofs: { ...seal.proofs, 'fixed-missing.json': { producer: 'ci_fixed', commandId: 'required-build', exitCode: 0 } } }));
  await reject(/QA receipts missing or inconsistent/);
  await store.writeArtifact(state.runId, 'result-seal.json', JSON.stringify(seal));
  const preview = await h.runCli('approve', '--merge', '--run', state.runId);
  assert.equal(preview.code, 0, preview.stderr);
  assert.equal(h.writes.length, writes);
});

test('ordinary merge and environment closure retain original prose and respect renewed claims', async t => {
  const h = await harness(t, { removeSourceBranch: false, postMergeStage: 'stage:verify-staging' });
  const state = await deliverForMerge(h);
  const backend = new GitLabTaskBackend(h.repo, h.gitlab);
  const issue = h.issues[0]!, mr = h.mrs[0]!;
  const note = 'Product: Basic Plan for small companies.';
  const secret = 'glpat-only_synthetic_fixture_secret';
  issue.description += '\n' + note + '\n' + secret;
  mr.description += '\n' + note;
  await backend.ensureMergeRequest({ issueIid: issue.iid, sourceBranch: mr.source_branch, targetBranch: mr.target_branch,
    title: 'Update delivery', description: 'Refs #1' });
  assert.ok(mr.description.includes(note));
  await backend.updateHandoffRouting(issue.iid, { last_test_host: 'fixture' });
  assert.ok(issue.description.includes(note));
  assert.ok(issue.description.includes(secret));
  assert.ok(!(await backend.getEntry('merge-candidate'))!.issue.description!.includes(secret));
  const merge = await h.runCli('approve', '--merge', '--run', state.runId, '--execute');
  assert.equal(merge.code, 0, merge.stderr);
  assert.ok(issue.description.includes(note));
  assert.deepEqual(issue.labels, ['stage:verify-staging']);
  const note2 = 'Customer picked Basic Plan at the counter.';
  issue.description += '\n' + note2;
  const file = join(h.root, 'verified.json');
  await writeFile(file, JSON.stringify({ stage: 'stage:verify-staging', environment: 'staging', version: 'build-41',
    result: 'passed', record: 'Checked output after a refresh.', candidates: { 'merge-candidate': state.candidateSha } }));
  const close = () => h.runCli('gitlab', 'close', '--plan-key', 'merge-candidate', '--evidence', file);
  issue.labels.push('claimed:other-host');
  const before = structuredClone(issue), writes = h.writes.length;
  const denied = await close();
  assert.equal(denied.code, 1, denied.stdout);
  assert.match(denied.stderr, /unclaimed/);
  assert.deepEqual(issue, before);
  assert.equal(h.writes.length, writes);
  issue.labels.pop();
  const store = new FileStateStore(h.repo), key = backend.deliveryKey(String(issue.iid));
  const owner = await store.readState(key);
  await store.writeState(key, { runId: 'new-delivery' });
  await assert.rejects(backend.closeMerged('merge-candidate', file), /QA owner/);
  assert.equal(h.writes.length, writes);
  await store.writeState(key, owner);
  const closed = await close();
  assert.equal(closed.code, 0, closed.stderr);
  assert.equal(issue.state, 'closed');
  assert.deepEqual(issue.labels, ['stage:done']);
  assert.ok(issue.description.includes(note) && issue.description.includes(note2) && issue.description.includes(secret));
  for (const result of [merge, denied, closed]) assert.ok(!(result.stdout + result.stderr).includes(secret));
});


for (const outage of ['passRouting', 'readyMerge', 'beforeReport', 'afterReport'] as const) {
  test('reconcile sealed PASS after losing ' + outage + ' on GitLab', async t => {
    const hotfix = ['readyMerge', 'afterReport'].includes(outage);
    const h = await policyFixture(t, { hotfix });
    await h.approve();
    h.production.outage = outage;
    const initial = await h.runCli('gitlab', 'next', '--run');
    assert.match(initial.stderr, /HTTP 503/);
    const issue = hotfix ? '2' : '1', run = (await h.backend.deliveryOwner(issue))!.runId;
    const state = await h.store.readState<DeliveryState>(run);
    assert.equal(state?.stage, 'AwaitingMerge');
    const reports = () => h.notes.filter(note => String(note.issueIid) === issue && note.body.includes('kind=passed'));
    if (outage === 'beforeReport') {
      const merge = await h.runCli('approve', '--merge', '--execute', '--run', run);
      assert.match(merge.stderr, /AW_PUBLICATION/);
      assert.match((await h.runCli('reverify', '--run', run)).stderr, /AW_PUBLICATION/);
      const seal = await h.store.readArtifact(run, 'result-seal.json');
      const count = h.writes.length;
      await h.store.writeArtifact(run, 'result-seal.json', '{}');
      assert.equal((await h.runCli('resume', '--run', run)).code, 1);
      assert.equal(h.writes.length, count);
      await h.store.writeArtifact(run, 'result-seal.json', seal!);
    }
    if (outage === 'readyMerge') {
      // The task cannot overwrite a human stage or a changed MR even when local QA passed.
      const labels = h.issues[1]!.labels;
      const idx = labels.indexOf('stage:in-test');
      assert.ok(idx >= 0);
      const count = h.writes.length;
      labels[idx] = 'stage:blocked';
      assert.equal((await h.runCli('resume', '--run', run)).code, 1);
      labels[idx] = 'stage:in-test';
      h.set(h.mrs[0]!.source_branch, h.integration);
      assert.equal((await h.runCli('resume', '--run', run)).code, 1);
      h.set(h.mrs[0]!.source_branch, state!.candidateSha);
      assert.equal(h.writes.length, count);
    }
    if (outage === 'passRouting' || outage === 'afterReport') await h.deliver('resume', '--run', run);
    const queued = await h.runCli('gitlab', 'next', '--run');
    assert.equal(queued.code, 0, queued.stderr || queued.stdout);
    assert.deepEqual(await h.store.readState(run), state);
    assert.equal(reports().length, 1);
    assert.ok(h.issues[Number(issue) - 1]!.labels.includes('stage:ready-merge'));
    assert.equal(h.mergeAttempts.length, 0);
    assert.equal(h.tip('prod3'), h.baseSha);
  });
}

for (const outage of ['beforeCreate', 'afterCreate', 'beforeRouting'] as const) {
  test('recover original production MR after losing ' + outage, async t => {
    const h = await policyFixture(t);
    await h.approve();
    h.production.outage = outage;
    const initial = await h.runCli('gitlab', 'next', '--run');
    const state = JSON.parse(initial.stdout);
    assert.equal(state.stage, 'Paused');
    assert.match(state.reason, /503/);
    assert.equal(h.mrs.length, outage === 'beforeCreate' ? 0 : 1);
    if (outage === 'afterCreate') {
      const mr = h.mrs[0]!, saved = mr.description;
      mr.description = 'Unrelated manual MR';
      const drifted = await h.runCli('resume', '--run', state.runId);
      assert.equal(drifted.code, 1, drifted.stderr || drifted.stdout);
      assert.equal(mr.description, 'Unrelated manual MR');
      mr.description = saved;
      h.mrs.push({ ...mr, iid: 2 });
      const ambiguous = await h.runCli('resume', '--run', state.runId);
      assert.equal(ambiguous.code, 1);
      assert.equal(h.mrs.length, 2);
      h.mrs.pop();
    }
    const recovered = await h.deliver('resume', '--run', state.runId);
    assert.equal(recovered.candidateSha, state.candidateSha);
    assert.equal(recovered.requestId, state.requestId);
    assert.equal(h.notes.filter(note => note.issueIid === 2 && note.body.includes('kind=dev_handoff')).length, 1);
    assert.equal(h.mrs.length, 1);
    assert.equal(h.tip('prod3'), h.baseSha);
    assert.equal(h.mergeAttempts.length, 0);
  });
}

for (const outage of ['beforeReview', 'afterReview'] as const) {
  test('recover a pending QA finding without restarting QA or approving it ' + outage, async t => {
    const h = await policyFixture(t);
    h.cfg.fast_fix_on_check_failure = false;
    await writeFile(h.configPath, JSON.stringify(h.cfg));
    const script = await readFile(h.script, 'utf8');
    await writeFile(h.script, script.replace("writeFileSync('src/app.txt', 'ok fixed');", "writeFileSync('src/app.txt', val);"));
    await h.approve();
    h.production.outage = outage;
    const initial = await h.runCli('gitlab', 'next', '--run');
    assert.match(initial.stderr, /503/);
    const run = (await h.backend.deliveryOwner('2'))!.runId;
    const pending = await h.store.readState<DeliveryState>(run);
    assert.ok(pending?.reviewPending);
    assert.equal(pending.productFixes, 0);
    assert.match((await h.runCli('review-qa', '--run', run)).stderr, /resume/);
    const before = await h.store.readArtifact(run, 'telemetry.json');
    const resumed = await h.runCli('resume', '--run', run);
    assert.equal(resumed.code, 1);
    assert.deepEqual(JSON.parse(resumed.stdout), pending);
    assert.equal(h.notes.filter(note => note.issueIid === 2 && note.body.includes('kind=product_defect')).length, 1);
    assert.equal((await h.runCli('review-qa', '--run', run)).code, 0);
    assert.equal(await h.store.readArtifact(run, 'telemetry.json'), before);
    assert.deepEqual(await h.store.readState(run), pending);
  });
}

test('disputing a QA opinion requires new independent evidence and does not start development', async t => {
  const h = await policyFixture(t, { hotfix: false, quick: false, queue: false });
  await h.approve();
  const script = await readFile(h.script, 'utf8');
  await writeFile(h.script, script.replace('const ok = !conflict && proof.exit_code === 0;', 'const ok = false;'));
  const first = await h.runCli('run', 'delivery', '--plan-key', 'NORMAL');
  assert.equal(first.code, 1, first.stderr);
  const state = JSON.parse(first.stdout) as DeliveryState;
  assert.ok(state.reviewPending);
  const run = state.runId;
  const report = await h.store.readArtifact(run, 'result.json');
  const review = ['review-qa', '--run', run];
  const preview = await h.runCli(...review);
  assert.equal(preview.code, 0, preview.stderr);
  const file = join(h.root, 'dispute.json');
  const { review_id } = JSON.parse(preview.stdout);
  await writeFile(file, JSON.stringify({ review_id, decision: 'recheck', scope: 'Verify the same approved output',
    evidence: 'The fixed check observed the expected value', reason: 'The opinion contradicts AC-1. Verify it independently.' }));
  assert.equal((await h.runCli(...review, '--request', file)).code, 0);
  assert.equal((await h.runCli('approve', '--merge', '--run', run)).code, 1);
  assert.equal((await h.runCli('resume', '--run', run)).code, 1);
  assert.equal((await h.store.readState<DeliveryState>(run))?.productFixes, 0);
  await writeFile(h.script, script);
  h.cfg.profiles.qa.model = 'alternate-qa';
  await writeFile(h.configPath, JSON.stringify(h.cfg));
  const next = await h.deliver('reverify', '--run', run);
  assert.notEqual(next.runId, run);
  assert.notEqual(next.requestId, state.requestId);
  assert.equal(next.candidateSha, state.candidateSha);
  assert.equal(next.passedQaSha, state.candidateSha);
  assert.ok(!next.history.some(stage => ['Developing', 'FixingProduct', 'FixingTest'].includes(stage)));
  assert.equal(await h.store.readArtifact(run, 'result.json'), report);
  assert.equal(h.mrs.length, 1);
  assert.equal(h.mergeAttempts.length, 0);
  assert.equal((await h.backend.deliveryOwner('1'))?.runId, next.runId);
});


test('masked notes on adopted and managed issues survive revision without blocking unrelated dispatch', async t => {
  const h = await harness(t);
  const backend = new GitLabTaskBackend(h.repo, h.gitlab);
  const approval = { designRef: 'design.md', specRevision: h.baseSha };
  const task = (key: string) => ({ plan_key: key, title: key, depth: 'feature' as const,
    risks: [], depends_on: [], write_paths: ['src/app.txt'],
    acceptance: [{ id: 'AC-1', description: 'Check app output', required: true }] });
  const adopted = task('meeting'), other = task('independent');
  h.issues.push({ iid: 1, title: 'Existing request', description: 'Original request', state: 'opened',
    labels: ['stage:backlog'], updated_at: '2026-12-09T07:00:00.000Z', web_url: 'http://127.0.0.1/team/demo/-/issues/1' });
  const preview = await backend.approveIssue(approval, [adopted], { iid: '1' });
  await backend.approveIssue(approval, [adopted], { iid: '1', digest: preview.issue_digest });
  await backend.setStage('1', 'stage:blocked');
  await backend.syncPlanByKey(approval, [other]);
  const note = (id: number) => 'Product: Basic Plan for customer ' + id + '.\nglpat-only_synthetic_sync_fixture_' + id;
  for (const issue of h.issues) issue.description += '\n' + note(issue.iid);
  assert.equal((await backend.nextBoardTask())?.task.plan_key, other.plan_key);
  const revised = [adopted, other].map(t => ({ ...t, title: 'Updated ' + t.title }));
  await backend.syncPlanByKey(approval, revised);
  for (const [index, issue] of h.issues.entries()) {
    assert.equal(issue.description.split(note(issue.iid)).length, 2);
    assert.ok(!issue.description.includes(note(issue.iid === 1 ? 2 : 1)));
    assert.ok(!issue.description.includes('[REDACTED]'));
    const visible = await backend.getEntry(revised[index]!.plan_key);
    assert.equal(visible?.task.title, revised[index]!.title);
    assert.doesNotMatch(JSON.stringify(visible), /Basic Plan|glpat-only_synthetic_sync_fixture/);
    assert.match(visible!.issue.description!, /Basic \[REDACTED\]/);
  }
  const writes = h.writes.length;
  h.issues[1]!.description += '\n/close';
  await assert.rejects(backend.syncPlanByKey(approval, [other]), /Cannot safely preserve/);
  assert.equal(h.writes.length, writes);
  assert.equal(h.issues[1]!.state, 'opened');
});

test('v0.6.4: human block during QA is preserved by first writeback and refuses merge preflight', async t => {
  let blockedDuringQa = false;
  const h = await harness(t, {
    removeSourceBranch: false,
    onInTest: () => {
      blockedDuringQa = true;
      h.issues[0]!.labels = ['stage:blocked'];
    },
  });
  const backend = new GitLabTaskBackend(h.repo, h.gitlab);
  await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.baseSha }, [{
    plan_key: 'merge-candidate', title: 'Deliver a checked candidate', depth: 'feature', risks: [], depends_on: [],
    write_paths: ['src/app.txt'], acceptance: [{ id: 'AC-1', description: 'Output is ok', required: true }],
  }]);
  const delivery = await h.runCli('run', 'delivery', '--plan-key', 'merge-candidate');
  assert.ok(blockedDuringQa);
  assert.equal(delivery.code, 1);
  assert.match(delivery.stderr, /AW_PUBLICATION/);
  assert.deepEqual(h.issues[0]!.labels, ['stage:blocked']);
  const owner = (await backend.deliveryOwner('1'))!;
  const preflight = await h.runCli('approve', '--merge', '--run', owner.runId);
  assert.equal(preflight.code, 1);
  assert.equal(h.mergeAttempts.length, 0);
  assert.deepEqual(h.issues[0]!.labels, ['stage:blocked']);
});

test('v0.6.4: hold allows independent gitlab next dispatch, and recheck refuses human block or target branch change', async t => {
  const h = await policyFixture(t, { hotfix: false, quick: false, queue: false });
  await h.approve();
  const script = await readFile(h.script, 'utf8');
  await writeFile(h.script, script.replace('const ok = !conflict && proof.exit_code === 0;', 'const ok = false;'));
  const first = await h.runCli('run', 'delivery', '--plan-key', 'NORMAL');
  assert.equal(first.code, 1, first.stderr);
  const state = JSON.parse(first.stdout) as DeliveryState;
  assert.ok(state.reviewPending);
  const run = state.runId;

  // Hold decision preserves NORMAL owner while letting independent OTHER advance via gitlab next
  const preview1 = JSON.parse((await h.runCli('review-qa', '--run', run)).stdout);
  const holdFile = join(h.root, 'hold.json');
  await writeFile(holdFile, JSON.stringify({
    review_id: preview1.review_id, decision: 'hold',
    reason: 'Await product clarification', evidence: 'Pending business check', scope: 'No edits',
  }));
  assert.equal((await h.runCli('review-qa', '--run', run, '--request', holdFile)).code, 0);
  await writeFile(h.script, script);
  const picked = JSON.parse((await h.runCli('gitlab', 'next')).stdout);
  assert.equal(picked.task.plan_key, 'OTHER');
  const otherState = await h.deliver('gitlab', 'next', '--run');
  assert.equal(otherState.stage, 'AwaitingMerge');
  assert.equal((await h.backend.deliveryOwner('1'))?.runId, run);

  // Switch NORMAL to recheck, then verify human block and MR target drift are both rejected with 0 writes
  const preview2 = JSON.parse((await h.runCli('review-qa', '--run', run)).stdout);
  const disputeFile = join(h.root, 'dispute.json');
  await writeFile(disputeFile, JSON.stringify({
    review_id: preview2.review_id, decision: 'recheck',
    scope: 'Verify approved output', evidence: 'Fixed check passed', reason: 'Independent recheck requested',
  }));
  assert.equal((await h.runCli('review-qa', '--run', run, '--request', disputeFile)).code, 0);

  const origLabels = [...h.issues[0]!.labels];
  h.issues[0]!.labels = ['stage:blocked'];
  const writesBeforeBlock = h.writes.length;
  assert.equal((await h.runCli('review-qa', '--run', run)).code, 1);
  assert.equal((await h.runCli('reverify', '--run', run)).code, 1);
  assert.equal(h.writes.length, writesBeforeBlock);
  assert.equal((await h.backend.deliveryOwner('1'))?.runId, run);
  h.issues[0]!.labels = origLabels;

  const origTarget = h.mrs[0]!.target_branch;
  h.mrs[0]!.target_branch = 'feature/test3';
  const writesBeforeTarget = h.writes.length;
  assert.equal((await h.runCli('review-qa', '--run', run)).code, 1);
  assert.equal((await h.runCli('reverify', '--run', run)).code, 1);
  assert.equal(h.writes.length, writesBeforeTarget);
  assert.equal((await h.backend.deliveryOwner('1'))?.runId, run);
  h.mrs[0]!.target_branch = origTarget;
});

test('v0.6.4: GitLab recheck confirming defect re-enters review-qa on the new run and repairs on the original MR', async t => {
  const h = await policyFixture(t, { hotfix: false, quick: false, queue: false });
  h.cfg.fast_fix_on_check_failure = false;
  await writeFile(h.configPath, JSON.stringify(h.cfg));
  await h.approve();
  const script = await readFile(h.script, 'utf8');
  await writeFile(h.script, script.replace("writeFileSync('src/app.txt', 'ok fixed');",
    "writeFileSync('src/app.txt', prompt.stage === 'develop' ? 'bad\\n' : 'ok fixed');"));
  const first = await h.runCli('run', 'delivery', '--plan-key', 'NORMAL');
  assert.equal(first.code, 1);
  const r1 = JSON.parse(first.stdout) as DeliveryState;
  assert.ok(r1.reviewPending);

  const disputeFile = join(h.root, 'dispute.json');
  const { review_id } = JSON.parse((await h.runCli('review-qa', '--run', r1.runId)).stdout);
  await writeFile(disputeFile, JSON.stringify({
    review_id, decision: 'recheck',
    scope: 'Verify approved output', evidence: 'Check receipt', reason: 'Dispute initial QA opinion',
  }));
  assert.equal((await h.runCli('review-qa', '--run', r1.runId, '--request', disputeFile)).code, 0);

  // Second QA still confirms product_defect
  const second = await h.runCli('reverify', '--run', r1.runId);
  assert.equal(second.code, 1);
  const r2 = JSON.parse(second.stdout) as DeliveryState;
  assert.ok(r2.reviewPending);
  assert.equal((await h.backend.deliveryOwner('1'))?.runId, r2.runId);

  // Old run is fenced; new run can be reviewed and approved for repair on the original MR
  assert.equal((await h.runCli('review-qa', '--run', r1.runId)).code, 1);
  const r2Preview = JSON.parse((await h.runCli('review-qa', '--run', r2.runId)).stdout);
  assert.equal(r2Preview.productFixes, 0);
  const fixFile = join(h.root, 'fix.json');
  await writeFile(fixFile, JSON.stringify({
    review_id: r2Preview.review_id, decision: 'fix',
    scope: 'Fix src/app.txt output', evidence: 'Confirmed by second QA', reason: 'Required by AC-1',
    write_paths: ['src/app.txt'],
  }));
  const issue = h.issues[0]!, description = issue.description;
  assert.equal(parseIssueHandoffHeader(description)?.request_id, r2.requestId);
  issue.description = description.replace(/^request_id: .*\n/m, '');
  assert.equal(parseIssueHandoffHeader(issue.description)?.request_id, undefined);
  const writes = h.writes.length;
  for (const args of [['--request', fixFile], []]) {
    assert.equal((await h.runCli('review-qa', '--run', r2.runId, ...args)).code, 1);
    assert.deepEqual(await h.store.readState(r2.runId), r2);
    assert.equal(h.writes.length, writes);
  }
  issue.description = description;
  assert.equal((await h.runCli('review-qa', '--run', r2.runId, '--request', fixFile)).code, 0);

  const repaired = await h.deliver('resume', '--run', r2.runId);
  assert.equal(repaired.stage, 'AwaitingMerge');
  assert.notEqual(repaired.candidateSha, r1.candidateSha);
  assert.equal(h.mrs.length, 1);
  assert.deepEqual(h.issues[0]!.labels, ['stage:ready-merge']);
  const merged = await h.runCli('approve', '--merge', '--execute', '--run', r2.runId);
  assert.equal(merged.code, 0, merged.stderr);
});

test('v0.6.4: escalated quick-fix check persists across policy removal and QA model switch on reverify', async t => {
  const h = await policyFixture(t, { hotfix: false, quick: true, queue: false });
  h.cfg.auto_fix = false;
  h.cfg.execution_targets.local.commands.standard = { binary_path: process.execPath, args: ['-e', 'process.exit(1)'] };
  h.policy.quick_fix.standard_checks = ['standard'];
  await writeFile(h.configPath, JSON.stringify(h.cfg));
  await writeFile(h.script, (await readFile(h.script, 'utf8')).replace('ok fixed', 'ok validateTenantID'));
  await writeFile(join(h.repo, '.workflow', 'project.yaml'), JSON.stringify({ delivery_policy: h.policy }));
  await h.approve();

  const raw = await h.runCli('run', 'delivery', '--plan-key', 'NORMAL');
  const first = JSON.parse(raw.stdout) as DeliveryState;
  assert.equal(first.stage, 'Paused');
  const origProof = JSON.parse((await h.store.readArtifact(first.runId, 'fixed-' + deliveryClientId(first.requestId!, 'ReadyForTest', 'standard') + '.json'))!);
  assert.equal(origProof.exit_code, 1);

  // Remove quick_fix policy and switch QA model; reverify must still rerun 'standard' and fail closed
  await writeFile(join(h.repo, '.workflow', 'project.yaml'), '{}');
  h.cfg.profiles.qa.model = 'newModel';
  await writeFile(h.configPath, JSON.stringify(h.cfg));
  const ret = await h.runCli('reverify', '--run', first.runId);
  const latest = JSON.parse(ret.stdout) as DeliveryState;
  assert.equal(latest.stage, 'Paused');
  const nextProof = JSON.parse((await h.store.readArtifact(latest.runId, 'fixed-' + deliveryClientId(latest.requestId!, 'ReadyForTest', 'standard') + '.json'))!);
  assert.equal(nextProof.exit_code, 1);
});

test('v0.6.4: linked repair retains child dynamic build_checks and reconciles uncertain merge after QA model switch', async t => {
  const linked = { mergeCommit: true, uncertain: true };
  const h = await harness(t, { linked, postMergeStage: 'stage:verify-staging' });
  const backend = new GitLabTaskBackend(h.repo, h.gitlab);
  const store = new FileStateStore(h.repo);
  const cfg = JSON.parse(await readFile(h.configPath, 'utf8'));
  cfg.execution_targets.special = structuredClone(cfg.execution_targets.local);
  cfg.execution_targets.special.commands.releaseaudit = { binary_path: process.execPath, args: ['--version'] };
  cfg.execution_targets.special.build_checks = { releaseaudit: ['src/'] };
  cfg.profiles.strict = { ...cfg.profiles.qa, execution_target: 'special' };
  cfg.execution_targets.local.commands.releaseaudit = { binary_path: process.execPath, args: ['-e', 'process.exit(1)'] };
  await writeFile(h.configPath, JSON.stringify(cfg));
  const script = cfg.runtimes.codex.node_script_path;
  const fixture = (await readFile(script, 'utf8')).replace("writeFileSync('src/app.txt', val);",
    "writeFileSync('src/app.txt', prompt.task.plan_key === 'PARENT' ? 'bad' : 'ok FIRST');");
  await writeFile(script, fixture);

  const deliver = async (key: string, parent?: DeliveryState) => {
    await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.baseSha }, [{
      plan_key: key, title: key, depth: parent ? 'bug_fix' : 'feature', risks: [], depends_on: [],
      write_paths: ['src/app.txt'], acceptance: [{ id: 'AC-1', description: 'Check app output', required: true }],
    }]);
    const target = h.mrs[0]?.source_branch ?? h.gitlab.target_branch;
    await writeFile(join(h.repo, '.workflow', 'delivery.json'), JSON.stringify({
      planKey: key, developProfile: 'dev', testProfile: parent ? 'strict' : 'qa', baseBranch: target, targetBranch: target,
      baseSha: parent?.candidateSha ?? h.baseSha, selfCheckCommand: 'self', fixedCheckCommands: ['e2e'], supplementCommands: [],
    }));
    const ret = await h.runCli('run', 'delivery');
    const state = JSON.parse(ret.stdout) as DeliveryState;
    assert.equal(state.stage, parent ? 'AwaitingMerge' : 'Paused');
    return state;
  };

  const root = await deliver('PARENT');
  const reverifyRoot = await h.runCli('reverify', '--run', root.runId);
  assert.ok(reverifyRoot.stdout.startsWith('{'), reverifyRoot.stderr);
  const parent = JSON.parse(reverifyRoot.stdout) as DeliveryState;
  assert.equal(parent.stage, 'Paused');
  const first = await deliver('FIRST', parent);

  // Uncertain 503 after remote merge + default QA model switch reconciles cleanly without duplicate merge
  const args = ['approve', '--merge', '--run', first.runId, '--repair-of', parent.runId];
  const pre = await h.runCli(...args);
  assert.equal(pre.code, 0, pre.stderr);
  const token = JSON.parse(pre.stdout).confirm_exclusive;
  const interrupted = await h.runCli(...args, '--execute', '--confirm-exclusive', token);
  assert.equal(interrupted.code, 1);
  assert.equal(h.mrs[1]!.state, 'merged');

  linked.uncertain = false;
  cfg.profiles.qa.model = 'new-qa-model';
  await writeFile(h.configPath, JSON.stringify(cfg));
  const previewAfterSwitch = await h.runCli(...args);
  assert.equal(previewAfterSwitch.code, 0, previewAfterSwitch.stderr);
  assert.equal(JSON.parse(previewAfterSwitch.stdout).merge_check, 'reconcile_only');
  const reconciled = await h.runCli(...args, '--execute', '--confirm-exclusive', JSON.parse(previewAfterSwitch.stdout).confirm_exclusive);
  assert.equal(reconciled.code, 0, reconciled.stderr);
  assert.equal(h.mergeAttempts.length, 1);
  assert.equal((await store.readState<DeliveryState>(first.runId))?.stage, 'Done');

  const labels = h.issues[0]!.labels, owner = await backend.deliveryOwner('1'), writes = h.writes.length;
  assert.deepEqual(labels, ['stage:rework']);
  h.issues[0]!.labels = ['stage:blocked'];
  const blocked = await h.runCli('reverify', '--run', parent.runId, '--after-repair', first.runId);
  assert.equal(blocked.code, 1);
  assert.equal(h.writes.length, writes);
  assert.deepEqual(h.issues[0]!.labels, ['stage:blocked']);
  assert.deepEqual(await backend.deliveryOwner('1'), owner);
  assert.equal(JSON.parse((await store.readArtifact(first.runId, 'linked-repair.json'))!).next, undefined);
  h.issues[0]!.labels = labels;

  // Reverify after repair retains child's dynamically triggered 'releaseaudit' and fails closed on local exit 1
  const verifyParent = await h.runCli('reverify', '--run', parent.runId, '--after-repair', first.runId);
  const landedParent = JSON.parse(verifyParent.stdout) as DeliveryState;
  assert.equal(landedParent.stage, 'Paused');
  const auditProof = JSON.parse((await store.readArtifact(landedParent.runId,
    'fixed-' + deliveryClientId(landedParent.requestId!, 'ReadyForTest', 'releaseaudit') + '.json'))!);
  assert.equal(auditProof.exit_code, 1);
});

test('v0.6.4: pure test_only recovers initial passRouting 503 via resume, and issue writeback preserves manual checklists & web AC while isolating damaged issues', async t => {
  const h = await harness(t, { production: { outage: 'passRouting' } });
  const backend = new GitLabTaskBackend(h.repo, h.gitlab, [fixtureGitLabUser]);
  const pureTask = {
    plan_key: 'receipt.verify', depth: 'feature' as const, task_mode: 'test_only' as const, write_paths: ['src/app.txt'],
    risks: [], depends_on: [], acceptance: [{ id: 'AC-1', required: true, description: 'Check the receipt.' }],
  };
  await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.baseSha }, [pureTask]);

  // Append manual checklist to Issue #1 before routing updates
  const manualChecklist = '## 上线备份（人工清单）\n- [x] DB 备份完成\n- [x] QA 用例补录\n- [ ] AC-1 人工复查';
  h.issues[0]!.description += '\n\n' + manualChecklist;

  h.git('checkout', '-qb', 'verify-existing');
  await writeFile(join(h.repo, 'src/app.txt'), 'ok\n');
  h.git('add', 'src/app.txt');
  h.git(...gitAuthor, 'commit', '-qm', 'Existing candidate');
  const sha = h.git('rev-parse', 'HEAD');

  const initial = await h.runCli('run', 'delivery', '--plan-key', pureTask.plan_key, '--commit', sha);
  assert.equal(initial.code, 1);
  assert.match(initial.stderr, /503/);
  const owner = (await backend.deliveryOwner('1'))!;
  const recovered = await h.runCli('resume', '--run', owner.runId);
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.ok(h.issues[0]!.labels.includes('stage:ready-merge'));
  assert.ok(!h.issues[0]!.labels.some(l => l.startsWith('claimed:')));
  assert.ok(h.issues[0]!.description.endsWith(manualChecklist), 'Manual checklist must remain untouched byte-for-byte');
  assert.match(h.issues[0]!.description.split('## 上线备份')[0]!, /- \[x\] \*\*AC-1\*\*/);

  // Web-authored frontmatter-only AC survives delivery writeback
  h.git('checkout', '-q', 'feature/test6');
  const webHeader = {
    plan_key: 'web-task', design_ref: 'design.md', spec_revision: h.baseSha,
    depth: 'feature', risks: [], depends_on: [], base_branch: 'feature/test6', target_branch: 'feature/test6',
    write_paths: ['src/app.txt'], acceptance: [{ id: 'AC-1', description: 'Output is ok', required: true }],
  };
  h.issues.push({
    iid: 2, title: 'Manual web task', description: '---\n' + yaml.stringify(webHeader) + '---\n## 任务目标\nCheck output',
    labels: ['stage:ready-dev'], state: 'opened', author: { username: fixtureGitLabUser },
    updated_at: '2026-12-09T07:00:00.000Z', web_url: 'http://127.0.0.1/team/demo/-/issues/2',
  });
  await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.baseSha }, [{
    plan_key: 'second-order', title: 'Independent task', depth: 'feature', risks: [], depends_on: [],
    write_paths: ['src/app.txt'], acceptance: [{ id: 'AC-1', description: 'Output is ok', required: true }],
  }]);
  const webRun = await h.runCli('run', 'delivery', '--plan-key', 'web-task');
  assert.equal(webRun.code, 0, webRun.stderr || webRun.stdout);
  assert.deepEqual((await backend.getEntry('web-task'))?.task.acceptance, webHeader.acceptance);

  // Corrupt Issue #2's handoff on purpose: direct access identifies (#2), while unrelated #3 continues cleanly
  h.issues[1]!.description = h.issues[1]!.description.replace(/acceptance:[\s\S]*?(?=\n[a-z_]+:|\n---)/, '');
  const brokenDirect = await h.runCli('run', 'delivery', '--plan-key', 'web-task');
  assert.equal(brokenDirect.code, 1);
  assert.match(brokenDirect.stderr, /Invalid GitLab issue handoff \(#2\)/);
  const pickedNext = JSON.parse((await h.runCli('gitlab', 'next')).stdout);
  assert.equal(pickedNext.task.plan_key, 'second-order');
  const unrelatedRun = await h.runCli('run', 'delivery', '--plan-key', 'second-order');
  assert.equal(unrelatedRun.code, 0, unrelatedRun.stderr || unrelatedRun.stdout);
});

async function prepareBoardCandidate(h: Awaited<ReturnType<typeof harness>>, passing: boolean) {
  const backend = new GitLabTaskBackend(h.repo, h.gitlab);
  if (passing) {
    const script = join(h.root, 'agent.mjs');
    await writeFile(script, (await readFile(script, 'utf8')).replace("writeFileSync('src/app.txt', val);",
      "writeFileSync('src/app.txt', 'ok fixed');"));
  }
  await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.baseSha }, [{
    plan_key: 'handoff', depth: 'feature', risks: [], depends_on: [], write_paths: ['src/app.txt'],
    acceptance: [{ id: 'AC-1', description: 'Verify the current candidate', required: true }],
  }]);
  return backend;
}

for (const passed of [true, false]) for (const action of ['block', 'unclaim']) {
  test(`fixed checks ${passed ? 'pass' : 'fail'} after a human ${action} without reclaiming on resume`, async t => {
    let original: string[] | undefined;
    const h = await harness(t, { fastFixOnCheckFailure: true, afterChecks() {
      const issue = h.issues[0]!;
      original = issue.labels;
      issue.labels = action === 'block' ? ['stage:blocked', 'claimed:mac'] : ['stage:ready-test'];
    } });
    const backend = await prepareBoardCandidate(h, passed);
    const cfg = JSON.parse(await readFile(h.configPath, 'utf8'));
    const args = cfg.execution_targets.local.commands.e2e.args;
    args[1] = "require('node:fs').writeFileSync(" + JSON.stringify(join(h.root, 'checked')) + ",'done');" + args[1];
    await writeFile(h.configPath, JSON.stringify(cfg));
    const result = await h.runCli('run', 'delivery', '--plan-key', 'handoff');
    assert.deepEqual(original?.sort(), ['claimed:mac', 'stage:ready-test']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /AW_PUBLICATION/);
    assert.deepEqual(h.issues[0]!.labels, action === 'block' ? ['stage:blocked', 'claimed:mac'] : ['stage:ready-test']);
    assert.ok(!h.notes.some(note => /kind=(?:claim_fix|claim_test|passed)/.test(note.body)));
    const before = h.writes.length;
    const owner = (await backend.deliveryOwner('1'))!;
    assert.equal((await h.runCli('resume', '--run', owner.runId)).code, 1);
    assert.equal(h.writes.length, before);
  });
}

for (const action of ['block', 'unclaim', 'target', 'request', 'after-response', 'label-response']) {
  test(`QA publication preserves a concurrent ${action} and refuses merge and replay`, async t => {
    const mrNotes: MrNote[] = [];
    let observed = false;
    const h = await harness(t, { linked: {}, mrNotes, duringPassPut() {
      const issue = h.issues[0]!;
      observed = true;
      if (action === 'block') issue.labels = ['stage:blocked', 'claimed:mac'];
      if (action === 'unclaim') issue.labels = ['stage:in-test'];
      if (action === 'target') h.mrs[0]!.target_branch = 'feature/test3';
      if (action === 'request') issue.description = issue.description.replace('---\n', '---\nrequest_id: replaced\n');
    }, afterPassPut() {
      if (action === 'after-response') h.issues[0]!.labels = ['stage:blocked'];
    }, duringReadyMerge() {
      if (action === 'label-response') h.issues[0]!.labels = ['stage:blocked'];
    } });
    const backend = await prepareBoardCandidate(h, true);
    const result = await h.runCli('run', 'delivery', '--plan-key', 'handoff');
    assert.ok(observed);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /AW_PUBLICATION/);
    const issue = h.issues[0]!;
    assert.ok(!issue.labels.includes('stage:ready-merge'));
    assert.ok(!h.notes.some(note => note.body.includes('kind=passed')));
    assert.equal(mrNotes.length, 0);
    const before = structuredClone(issue), writes = h.writes.length;
    const run = (await backend.deliveryOwner('1'))!.runId;
    for (const args of [['resume'], ['approve', '--merge'], ['approve', '--merge', '--execute']]) {
      const rejected = await h.runCli(...args, '--run', run);
      assert.equal(rejected.code, 1, rejected.stdout);
    }
    assert.equal(h.writes.length, writes);
    assert.deepEqual(issue, before);
    assert.deepEqual(h.mergeAttempts, []);
    if (action === 'after-response') {
      issue.labels = ['stage:in-test', 'claimed:mac'];
      const recovered = await h.runCli('resume', '--run', run);
      assert.equal(recovered.code, 0, recovered.stderr);
      assert.deepEqual(issue.labels, ['stage:ready-merge']);
      assert.equal(h.notes.filter(note => note.body.includes('kind=passed')).length, 1);
      assert.equal(h.writes.slice(writes).filter(path => path === 'issues/1').length, 1);
      assert.deepEqual(h.mergeAttempts, []);
    }
  });
}

test('ordinary read-only ready-test keeps its MR destination during QA', async t => {
  const h = await harness(t, { onInTest() { h.mrs[0]!.target_branch = 'feature/test3'; } });
  const backend = await prepareBoardCandidate(h, false);
  await writeFile(join(h.repo, 'src/app.txt'), 'ok\n');
  h.git(...gitAuthor, 'commit', '-qam', 'Receipt candidate');
  const sha = h.git('rev-parse', 'HEAD'), branch = 'feature/receipt';
  h.mrs.push({ iid: 1, title: 'Receipt', description: '', state: 'opened', source_branch: branch,
    target_branch: 'feature/test6', remove_source_branch: true, sha, web_url: '' });
  await backend.updateHandoffRouting(1, { candidate_sha: sha, mr_iid: 1, base_sha: h.baseSha,
    work_branch: branch, target_branch: 'feature/test6', last_dev_host: 'external', last_dev_model: 'codex:dev' });
  await backend.setStage(1, 'stage:ready-test');
  const result = await h.runCli('run', 'delivery', '--plan-key', 'handoff');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /AW_PUBLICATION/);
  assert.equal(h.mrs[0]!.target_branch, 'feature/test3');
  assert.deepEqual(h.issues[0]!.labels.sort(), ['claimed:mac', 'stage:in-test']);
  assert.ok(!h.notes.some(note => note.body.includes('kind=passed')));
  assert.equal(parseIssueHandoffHeader(h.issues[0]!.description)?.passed_qa_sha, undefined);
});

test('web acceptance metadata does not authorize editing a same-ID checklist outside a managed heading', async t => {
  const h = await harness(t);
  const backend = new GitLabTaskBackend(h.repo, h.gitlab, [fixtureGitLabUser]);
  const fm = { plan_key: 'web', design_ref: 'design.md', spec_revision: h.baseSha,
    depth: 'feature', risks: [], depends_on: [], write_paths: ['src/app.txt'],
    acceptance: [{ id: 'AC-1', description: 'Check output', required: true }] };
  const tail = '## 任务目标\r\nCheck output\r\n\r\n## 人工上线前复核\r\n- [ ] AC-1 人工复查\r\n- [x] AC-2 备份';
  const issue = { iid: 1, title: 'Web task', description: '---\n' + yaml.stringify(fm) + '---\n' + tail,
    labels: ['stage:ready-dev'], state: 'opened', author: { username: fixtureGitLabUser },
    updated_at: '2026-12-09T07:00:00.000Z', web_url: '' };
  h.issues.push(issue);
  await backend.updateHandoffRouting(1, { passed_qa_sha: h.baseSha }, { passedAcceptanceIds: ['AC-1'] });
  assert.equal(issue.description.split('---\n').at(-1), tail);
  assert.deepEqual((await backend.getEntry('web'))!.task.acceptance, fm.acceptance);
  issue.description += '\r\n## 验收条件\r\n- [ ] AC-1 受管\r\n- [ ] AC-2 未登记\r\n### 人工\r\n- [ ] AC-1 人工复查';
  const expected = issue.description.replace('[ ] AC-1 受管', '[x] AC-1 受管');
  await backend.updateHandoffRouting(1, {}, { passedAcceptanceIds: ['AC-1', 'AC-2'] });
  assert.equal(issue.description, expected);
});

test('web acceptance excludes fenced examples and stops at an indented Markdown heading', async t => {
  const h = await harness(t);
  const backend = new GitLabTaskBackend(h.repo, h.gitlab, [fixtureGitLabUser]);
  const fm = { plan_key: 'web', design_ref: 'design.md', spec_revision: h.baseSha,
    depth: 'feature', risks: [], depends_on: [], write_paths: ['src/app.txt'],
    acceptance: [{ id: 'AC-1', description: 'Check output', required: true }] };
  const lines = [
    '## 任务目标', 'Check output', '  ````md', '## 验收条件', '- [ ] AC-1 示例', '```', '- [ ] AC-1 示例续', '  ````',
    '## 验收条件', '- [ ] AC-1 受管', '~~~', '- [ ] AC-1 示例', '## 这是代码', '~~~',
    '  ## 人工', '- [ ] AC-1 人工复查', '- [x] AC-2 备份',
  ];
  const tail = lines.join('\r\n');
  const issue = { iid: 1, title: 'Web task', description: '---\n' + yaml.stringify(fm) + '---\n' + tail,
    labels: ['stage:ready-dev'], state: 'opened', author: { username: fixtureGitLabUser },
    updated_at: '2026-12-09T07:00:00.000Z', web_url: '' };
  h.issues.push(issue);
  await backend.updateHandoffRouting(1, { passed_qa_sha: h.baseSha }, { passedAcceptanceIds: ['AC-1'] });
  assert.equal(issue.description.split('---\n').at(-1), tail.replace('[ ] AC-1 受管', '[x] AC-1 受管'));
  assert.deepEqual((await backend.getEntry('web'))!.task.acceptance, fm.acceptance);
});

test('legacy Testing interrupted before a report cannot reverify once its own claim is lost', async t => {
  const linked = { interrupt: '' };
  const h = await harness(t, { linked });
  const backend = await prepareBoardCandidate(h, true);
  const store = new FileStateStore(h.repo);
  linked.interrupt = join(h.root, 'interrupt-qa.mjs');
  await writeFile(linked.interrupt, `
    import { FileStateStore } from '${new URL('../dist/engine/store.js', import.meta.url).href}';
    const save = FileStateStore.prototype.writeArtifact;
    FileStateStore.prototype.writeArtifact = async function(id, name, text) {
      await save.call(this, id, name, text);
      if (name === 'gitlab-handoff.json' && JSON.parse(text).current.stage === 'stage:in-test') process.exit(76);
    };
  `);
  const interrupted = await h.runCli('run', 'delivery', '--plan-key', 'handoff');
  assert.equal(interrupted.code, 76, interrupted.stderr);
  linked.interrupt = '';
  const { runId } = (await backend.deliveryOwner('1'))!;
  assert.equal((await store.readState<DeliveryState>(runId))?.stage, 'Testing');
  await store.writeState(backend.deliveryKey('1'), { runId });
  await rm(join(await store.artifactDirectory(runId), 'gitlab-handoff.json'));
  const issue = h.issues[0]!, previous = issue.labels, before = h.writes.length;
  assert.deepEqual([...previous].sort(), ['claimed:mac', 'stage:in-test']);
  issue.labels = ['stage:in-test'];
  const retry = await h.runCli('reverify', '--run', runId);
  assert.equal(retry.code, 1, retry.stdout);
  assert.match(retry.stderr, /AW_PUBLICATION/);
  assert.equal(h.writes.length, before);
  assert.deepEqual(await backend.deliveryOwner('1'), { runId });
  issue.labels = previous;
  const recovered = await h.runCli('reverify', '--run', runId);
  assert.equal(recovered.code, 0, recovered.stderr || recovered.stdout);
  assert.equal(JSON.parse(recovered.stdout).stage, 'AwaitingMerge');
});

test('an external retest of a linked repair cannot replace or bypass its authorized parent target', async t => {
  const hooks = { interrupt: '' };
  const h = await harness(t, { linked: hooks });
  const backend = new GitLabTaskBackend(h.repo, h.gitlab);
  const script = join(h.root, 'agent.mjs');
  await writeFile(script, (await readFile(script, 'utf8')).replace("writeFileSync('src/app.txt', val);",
    "writeFileSync('src/app.txt', prompt.task.plan_key === 'CHILD' ? 'ok child' : 'bad parent');"));
  const deliver = async (key: string, parent?: DeliveryState) => {
    await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.baseSha }, [{
      plan_key: key, title: key, depth: parent ? 'bug_fix' : 'feature', risks: [], depends_on: [],
      write_paths: ['src/app.txt'], acceptance: [{ id: 'AC-1', description: 'Check output', required: true }],
    }]);
    const target = h.mrs[0]?.source_branch ?? h.gitlab.target_branch;
    await writeFile(join(h.repo, '.workflow', 'delivery.json'), JSON.stringify({
      planKey: key, developProfile: 'dev', testProfile: 'qa', baseBranch: target, targetBranch: target,
      baseSha: parent?.candidateSha ?? h.baseSha, selfCheckCommand: 'self', fixedCheckCommands: ['e2e'], supplementCommands: [],
    }));
    const result = await h.runCli('run', 'delivery');
    assert.ok(result.stdout.startsWith('{'), result.stderr);
    const state = JSON.parse(result.stdout) as DeliveryState;
    assert.equal(state.stage, parent ? 'AwaitingMerge' : 'Paused', result.stdout);
    return state;
  };
  const parent = await deliver('PARENT'), child = await deliver('CHILD', parent);
  const mr = h.mrs[1]!, target = h.mrs[0]!.source_branch;
  assert.equal(mr.target_branch, target);
  const repair = ['--repair-of', parent.runId];
  const pre = await h.runCli('approve', '--merge', '--run', child.runId, ...repair);
  assert.equal(pre.code, 0, pre.stderr);
  const request = async (id: string) => {
    const file = join(h.root, 'retest.json');
    await writeFile(file, JSON.stringify({ project: h.repo, issue: '2', candidate_sha: child.candidateSha,
      spec_revision: h.baseSha, request_id: id, profile: 'qa' }));
    return h.runCli('run', 'test', '--plan-key', 'CHILD', '--request', file);
  };
  const retest = async (id: string) => {
    await backend.updateHandoffRouting(2, { request_id: id });
    const testRun = await request(id);
    assert.equal(testRun.code, 0, testRun.stderr);
    assert.equal(JSON.parse(testRun.stdout).state, 'consumed');
    assert.equal((await backend.deliveryOwner('2'))?.externalTarget, mr.target_branch);
    assert.equal((await backend.getEntry('CHILD'))?.routing.target_branch, target);
    assert.deepEqual(h.issues[1]!.labels, ['stage:ready-merge']);
    return ['approve', '--merge', '--run', id];
  };

  mr.target_branch = h.gitlab.target_branch;
  const rejectRewrite = async (id: string, branch: string) => {
    const owner = await backend.deliveryOwner('2');
    await backend.updateHandoffRouting(2, { request_id: id, target_branch: branch });
    const writes = h.writes.length;
    const result = await request(id);
    assert.equal(result.code, 1, result.stdout);
    assert.equal(h.writes.length, writes);
    assert.deepEqual(await backend.deliveryOwner('2'), owner);
    assert.equal((await h.runCli('approve', '--merge', '--run', id, '--execute')).code, 1);
    assert.deepEqual(h.mergeAttempts, []);
    await backend.updateHandoffRouting(2, { target_branch: target });
  };
  await rejectRewrite('changed-both', h.gitlab.target_branch);
  // Legacy owners retain the target in their saved recipe, without a journal.
  const store = new FileStateStore(h.repo), key = backend.deliveryKey('2');
  const owner = await store.readState(key);
  const journal = (await store.readArtifact(child.runId, 'gitlab-handoff.json'))!;
  await rm(join(await store.artifactDirectory(child.runId), 'gitlab-handoff.json'));
  await store.writeState(key, { runId: child.runId });
  await rejectRewrite('legacy-changed-both', h.gitlab.target_branch);
  await store.writeArtifact(child.runId, 'gitlab-handoff.json', journal);
  await store.writeState(key, owner);
  const wrong = await retest('checked-default');
  await rejectRewrite('changed-again', h.gitlab.target_branch);
  const originalConfig = await readFile(h.configPath, 'utf8'), config = JSON.parse(originalConfig);
  config.gitlab.target_branch = target;
  await writeFile(h.configPath, JSON.stringify(config));
  mr.target_branch = target;
  await rejectRewrite('changed-project-target', target);
  await writeFile(h.configPath, originalConfig);
  mr.target_branch = h.gitlab.target_branch;
  await backend.updateHandoffRouting(2, { request_id: 'checked-default' });
  const before = h.writes.length;
  const ordinary = await h.runCli(...wrong);
  mr.target_branch = target;
  const linked = await h.runCli(...wrong, ...repair);
  assert.deepEqual([ordinary.code, linked.code], [1, 1]);
  assert.match(ordinary.stderr, /target/);
  assert.match(linked.stderr, /目标/);
  const denied = await h.runCli(...wrong, ...repair, '--execute', '--confirm-exclusive', JSON.parse(pre.stdout).confirm_exclusive);
  assert.equal(denied.code, 1);
  assert.match(denied.stderr, /目标/);
  mr.target_branch = h.gitlab.target_branch;
  assert.equal((await h.runCli(...wrong, '--execute')).code, 1);
  assert.equal(h.writes.length, before);
  assert.deepEqual(h.mergeAttempts, []);

  mr.target_branch = target;
  // Crash after admission but before the run's first durable state. Both the
  // original target and the authorization must survive a dispatcher replay.
  const requestId = 'checked-parent';
  await backend.updateHandoffRouting(2, { request_id: requestId });
  hooks.interrupt = join(h.root, 'before-state.mjs');
  await writeFile(hooks.interrupt, `
    import { FileStateStore } from '${new URL('../dist/engine/store.js', import.meta.url).href}';
    const save = FileStateStore.prototype.writeState;
    FileStateStore.prototype.writeState = async function(id, state) {
      if (id === ${JSON.stringify(requestId)}) process.exit(73);
      return save.call(this, id, state);
    };
  `);
  const interrupted = await request(requestId);
  hooks.interrupt = '';
  assert.equal(interrupted.code, 73, interrupted.stderr);
  assert.equal(await store.readState(requestId), undefined);
  const held = await backend.deliveryOwner('2');
  assert.equal(held?.runId, requestId);
  assert.equal(held?.externalTarget, target);
  const prior = (await store.readArtifact(requestId, 'gitlab-handoff.json'))!;
  assert.equal(JSON.parse(prior).current.routing.target_branch, target);
  const noClaim = async (id: string, branch: string) => {
    await backend.updateHandoffRouting(2, { request_id: id, target_branch: branch });
    const n = h.writes.length;
    const replay = await request(id);
    assert.equal(replay.code, 1, replay.stdout);
    assert.deepEqual(await backend.deliveryOwner('2'), held);
    assert.equal(await store.readState(id), undefined);
    assert.equal(h.writes.length, n);
  };
  mr.target_branch = h.gitlab.target_branch;
  await noClaim(requestId, h.gitlab.target_branch);
  await noClaim(requestId, target);
  await noClaim('different-request', h.gitlab.target_branch);
  assert.equal(await store.readArtifact(requestId, 'gitlab-handoff.json'), prior);
  await rm(join(await store.artifactDirectory(requestId), 'gitlab-handoff.json'));
  await noClaim('missing-handoff', h.gitlab.target_branch);
  mr.target_branch = target;
  await noClaim(requestId, target);
  await store.writeArtifact(requestId, 'gitlab-handoff.json', prior);
  const correct = await retest(requestId);
  assert.equal((await h.runCli(...correct)).code, 1);
  const preview = await h.runCli(...correct, ...repair);
  assert.equal(preview.code, 0, preview.stderr);
  const execute = [...correct, ...repair, '--execute', '--confirm-exclusive', JSON.parse(preview.stdout).confirm_exclusive];
  const confirmed = await h.runCli(...execute);
  assert.equal(confirmed.code, 0, confirmed.stderr);
  assert.deepEqual(h.mergeAttempts.map(attempt => attempt.targetBranch), [target]);
  assert.deepEqual(h.issues[1]!.labels, ['stage:repair-landed']);
});

test('resume confirms a ready-merge label applied before HTTP 503 without another PUT or duplicate PASS', async t => {
  const h = await policyFixture(t, { hotfix: false });
  await h.approve();
  h.production.failAfterReadyMerge = true;
  const initial = await h.runCli('gitlab', 'next', '--run');
  assert.equal(initial.code, 1);
  assert.match(initial.stderr, /HTTP 503/);
  const owner = (await h.backend.deliveryOwner('1'))!, run = owner.runId;
  const issue = h.issues[0]!, before = h.writes.length;
  const reports = () => h.notes.filter(n => n.issueIid === 1 && n.body.includes('kind=passed'));
  assert.deepEqual(issue.labels, ['stage:ready-merge']);
  assert.equal(reports().length, 0);
  const pending = await h.backend.publicationRecord(run);
  assert.equal(pending?.current.stage, 'stage:in-test');
  assert.equal(pending?.pending?.stage, 'stage:ready-merge');
  const args = ['approve', '--merge', '--run', run];
  assert.match((await h.runCli(...args)).stderr, /AW_PUBLICATION/);
  for (const labels of [['stage:blocked'], ['stage:ready-merge', 'claimed:other']]) {
    issue.labels = labels;
    assert.equal((await h.runCli('resume', '--run', run)).code, 1);
    assert.deepEqual(await h.backend.publicationRecord(run), pending);
    assert.deepEqual(issue.labels, labels);
  }
  issue.labels = ['stage:ready-merge'];
  const description = issue.description;
  issue.description = description.replace('---\n', '---\nrequest_id: changed\n');
  assert.equal((await h.runCli('resume', '--run', run)).code, 1);
  issue.description = description;
  await h.store.writeState(h.backend.deliveryKey('1'), { ...owner, runId: 'different-owner' });
  assert.equal((await h.runCli('resume', '--run', run)).code, 1);
  await h.store.writeState(h.backend.deliveryKey('1'), owner);
  const mr = h.mrs[0]!, target = mr.target_branch;
  mr.target_branch = 'feature/test3';
  assert.equal((await h.runCli('resume', '--run', run)).code, 1);
  mr.target_branch = target;
  // Seeing a ready label alone cannot authorize a different pending write,
  // or a transition that did not start with this dispatcher's sole claim.
  const journal = 'gitlab-handoff.json', saved = (await h.store.readArtifact(run, journal))!;
  for (const damaged of [
    { ...pending, current: pending!.pending, pending: pending!.current },
    { ...pending, current: { ...pending!.current, claims: [] } },
  ]) {
    const raw = JSON.stringify(damaged);
    await h.store.writeArtifact(run, journal, raw);
    assert.match((await h.runCli('resume', '--run', run)).stderr, /AW_PUBLICATION/);
    assert.equal(await h.store.readArtifact(run, journal), raw);
  }
  await h.store.writeArtifact(run, journal, saved);
  assert.deepEqual(await h.backend.publicationRecord(run), pending);
  assert.equal(h.writes.length, before);

  await h.deliver('resume', '--run', run);
  assert.deepEqual(h.issues[0]!.labels, ['stage:ready-merge']);
  assert.equal(reports().length, 1);
  assert.equal(h.writes.slice(before).filter(path => path === 'issues/1').length, 0);
  const preview = await h.runCli(...args);
  assert.equal(preview.code, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).merge_check, 'ready_to_merge');
  assert.deepEqual(await h.backend.publicationRecord(run), { run, current: pending!.pending });
  assert.equal(await h.store.readArtifact(run, publicationFile), 'null');
  assert.equal(h.mergeAttempts.length, 0);
  const merge = await h.runCli(...args, '--execute');
  assert.equal(merge.code, 0, merge.stderr);
  assert.equal(h.mergeAttempts.length, 1);
  assert.equal(reports().length, 1);
});

test('an external stacked retest can reverify the same candidate after the authorized one-way retarget', async t => {
  const h = await harness(t, { linked: {} });
  const backend = new GitLabTaskBackend(h.repo, h.gitlab);
  const script = join(h.root, 'agent.mjs');
  await writeFile(script, (await readFile(script, 'utf8')).replace("writeFileSync('src/app.txt', val);",
    "writeFileSync('src/app.txt', 'ok ' + prompt.task.plan_key);"));
  const tasks = ['ROOT', 'STACK'].map((plan_key, index) => ({
    plan_key, depth: 'feature' as const, risks: [], depends_on: index ? ['ROOT'] : [],
    write_paths: ['src/app.txt'], acceptance: [{ id: 'AC-1', description: 'Verify output', required: true }],
  }));
  await backend.syncPlanByKey({ designRef: 'design.md', specRevision: h.baseSha }, tasks);
  const drained = await h.runCli('gitlab', 'next', '--run', '--drain');
  assert.equal(drained.code, 0, drained.stderr);
  const [parent, child] = JSON.parse(drained.stdout).runs;
  const mr = h.mrs[1]!, target = h.mrs[0]!.source_branch;
  assert.equal(mr.target_branch, target);
  const candidate = (await new FileStateStore(h.repo).readState<DeliveryState>(child.runId))!.candidateSha;
  const file = join(h.root, 'stack-request.json'), requestId = 'stack-retest';
  await backend.updateHandoffRouting(2, { request_id: requestId });
  await writeFile(file, JSON.stringify({ project: h.repo, issue: '2', candidate_sha: candidate,
    spec_revision: h.baseSha, request_id: requestId, profile: 'qa' }));
  const checked = await h.runCli('run', 'test', '--plan-key', 'STACK', '--request', file);
  assert.equal(checked.code, 0, checked.stderr);
  assert.equal((await backend.deliveryOwner('2'))?.externalTarget, target);
  h.mrs[0]!.state = 'merged';
  const first = await h.runCli('approve', '--merge', '--run', parent.runId);
  assert.equal(first.code, 0, first.stderr);
  const moved = await h.runCli('approve', '--merge', '--run', requestId);
  assert.equal(moved.code, 0, moved.stderr);
  assert.equal(mr.target_branch, h.gitlab.target_branch);
  const next = await h.runCli('reverify', '--run', requestId);
  assert.equal(next.code, 0, next.stderr || next.stdout);
  const state = JSON.parse(next.stdout);
  assert.equal(state.stage, 'AwaitingMerge');
  assert.equal(state.candidateSha, candidate);
  assert.equal((await backend.deliveryOwner('2'))?.externalTarget, h.gitlab.target_branch);
  const args = ['approve', '--merge', '--run', state.runId];
  mr.target_branch = target;
  const writes = h.writes.length;
  assert.equal((await h.runCli(...args, '--execute')).code, 1);
  assert.equal(h.writes.length, writes);
  assert.deepEqual(h.mergeAttempts, []);
  mr.target_branch = h.gitlab.target_branch;
  assert.equal((await h.runCli(...args)).code, 0);
});
