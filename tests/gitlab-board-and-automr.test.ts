import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import yaml from 'yaml';
import { gitlabCli } from '../dist/cli/gitlab.js';
import { deriveDeliveryRecipe } from '../dist/cli/workflows.js';
import type { DeliveryState } from '../dist/engine/runner-delivery.js';
import { isProtectedBranch, pushCandidateBranch } from '../dist/integrations/git.js';
import { GitLabTaskBackend, parseIssueHandoffHeader } from '../dist/integrations/gitlab.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const gitAuthor = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false'];

async function harness(t: TestContext, options: {
  preSeedBoard?: boolean; postMergeStage?: string; requireDiffHost?: boolean; stackOnReadyMerge?: boolean;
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
    state: string; remove_source_branch: boolean; sha?: string; web_url: string;
  }[] = [];

  const server = createServer(async (req, res) => {
    const route = new URL(req.url!, 'http://127.0.0.1');
    const prefix = '/api/v4/projects/hkbcs%2Fdemo/';
    if (!route.pathname.startsWith(prefix)) { res.writeHead(404).end(); return; }
    const path = route.pathname.slice(prefix.length);
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const input = raw ? JSON.parse(raw) : undefined;
    const json = (data: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    const method = req.method;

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
    if (path === 'issues' && method === 'GET') return json(issues);
    if (path === 'issues' && method === 'POST') {
      const iid = issues.length + 1;
      const created = {
        iid, title: input.title, description: input.description, labels: input.labels.split(',').filter(Boolean),
        updated_at: '2026-12-09T07:00:00.000Z', state: 'opened', web_url: `http://127.0.0.1/hkbcs/demo/-/issues/${iid}`,
        author: { username: userInfo().username },
      };
      issues.push(created);
      return json(created);
    }
    const issueNotes = /^issues\/(\d+)\/notes$/.exec(path)?.[1];
    if (issueNotes) {
      if (method === 'GET') return json(notes.filter(n => n.issueIid === Number(issueNotes)));
      const note = {
        id: notes.length + 1, issueIid: Number(issueNotes), body: input.body,
        author: { username: 'jarod.luo' }, created_at: '2026-12-09T07:01:00.000Z',
      };
      notes.push(note);
      return json(note);
    }
    const issueIid = /^issues\/(\d+)$/.exec(path)?.[1];
    if (issueIid) {
      const issue = issues.find(row => row.iid === Number(issueIid));
      if (!issue) { res.writeHead(404).end(); return; }
      if (method === 'GET') return json(issue);
      if (method === 'PUT') {
        if (input.title !== undefined) issue.title = input.title;
        if (input.description !== undefined) issue.description = input.description;
        if (input.state_event === 'close') issue.state = 'closed';
        if (input.state_event === 'reopen') issue.state = 'opened';
        const removed = (input.remove_labels ?? '').split(',').filter(Boolean);
        const added = (input.add_labels ?? '').split(',').filter(Boolean);
        issue.labels = [...new Set([...issue.labels.filter(l => !removed.includes(l)), ...added])];
        issue.updated_at = '2026-12-09T07:02:00.000Z';
        return json(issue);
      }
    }
    if (path === 'merge_requests' && method === 'GET') {
      const state = route.searchParams.get('state');
      const src = route.searchParams.get('source_branch');
      const dst = route.searchParams.get('target_branch');
      return json(mrs.filter(mr => (!state || mr.state === state) && (!src || mr.source_branch === src) && (!dst || mr.target_branch === dst)));
    }
    if (path === 'merge_requests' && method === 'POST') {
      const iid = mrs.length + 1;
      const mr = {
        iid, title: input.title, description: input.description, source_branch: input.source_branch,
        target_branch: input.target_branch, state: 'opened', remove_source_branch: Boolean(input.remove_source_branch),
        web_url: `http://127.0.0.1/hkbcs/demo/-/merge_requests/${iid}`,
      };
      mrs.push(mr);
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
      return json({ ...mr, sha: head, diff_refs: { head_sha: head } });
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const port = (server.address() as { port: number }).port;
  const gitlab = {
    api_base_url: `http://127.0.0.1:${port}/api/v4`,
    project_id: 'hkbcs/demo',
    token_env: 'WORKFLOW_AUTOMR_TOKEN',
    base_branch: 'feature/test6',
    target_branch: 'feature/test6',
    host_label: 'mac',
    ...(options.postMergeStage ? { post_merge_stage: options.postMergeStage as `stage:${string}` } : {}),
    ...(options.requireDiffHost ? { require_different_host: true } : {}),
    ...(options.stackOnReadyMerge !== undefined ? { stack_on_ready_merge: options.stackOnReadyMerge } : {}),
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
  writeFileSync(process.argv[process.argv.indexOf('--output-last-message') + 1], JSON.stringify({ completed: true }));
} else {
  if (!prompt.context_pack?.candidate_audit?.diff) {
    throw new Error('Expected candidate_audit diff in QA context_pack');
  }
  const proof = prompt.directives.evidence.find(e => Object.hasOwn(e, 'exit_code'));
  const ok = proof.exit_code === 0;
  const out = {
    request_id: prompt.request_id, tested_commit: prompt.candidate_sha, build_id: prompt.directives.build_id,
    status: ok ? 'passed' : 'failed', ...(ok ? {} : { failure_kind: 'product_defect' }),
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
    default_profile: 'dev', dispatcher_host: hostname(), allowed_trigger_users: [userInfo().username], auto_fix: true,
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
      const { stdout, stderr } = await exec(process.execPath, [cli, ...args, '--project', repo, '--global', configPath], {
        cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root, AGENT_WORKFLOW_ORCA: '0' },
      });
      return { code: 0, stdout, stderr };
    } catch (error) {
      const failure = error as { code: number; stdout: string; stderr: string };
      if (typeof failure.code !== 'number') throw error;
      return failure;
    }
  };
  return { root, remoteDir, repo, git, baseSha, gitlab, labels, boards, issues, notes, mrs, configPath, runCli };
}

test('gitlab bootstrap creates color labels, upgrades bare #6699cc labels, populates single board, and is idempotent', async t => {
  const h = await harness(t, { preSeedBoard: true, postMergeStage: 'stage:verify-105' });
  const logs: string[] = [];
  t.mock.method(console, 'log', (line: string) => logs.push(line));
  assert.equal(await gitlabCli(['bootstrap', '--project', h.repo, '--global', h.configPath]), 0);
  const first = JSON.parse(logs[0]);
  assert.equal(first.boardId, 4);
  assert.equal(first.boardName, 'Development');
  assert.deepEqual(first.updatedLabels, ['stage:ready-dev']);
  assert.ok(first.createdLabels.includes('stage:in-dev'));
  assert.ok(first.createdLabels.includes('stage:verify-105'));
  assert.ok(first.createdLabels.includes('claimed:mac'));
  assert.deepEqual(first.addedLists, [
    'stage:backlog', 'stage:ready-dev', 'stage:in-dev', 'stage:ready-test', 'stage:in-test',
    'stage:rework', 'stage:ready-merge', 'stage:verify-105', 'stage:done', 'stage:blocked',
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
  const h = await harness(t, { postMergeStage: 'stage:verify-105', stackOnReadyMerge: false });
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

  const delivery = await h.runCli('run', 'delivery');
  assert.equal(delivery.code, 0, delivery.stderr || delivery.stdout);
  const state = JSON.parse(delivery.stdout) as DeliveryState;
  assert.equal(state.stage, 'AwaitingMerge');
  assert.equal(state.productFixes, 1);

  assert.equal(h.mrs.length, 1);
  assert.equal(h.mrs[0].source_branch, 'feature/1-fin-01');
  assert.equal(h.mrs[0].target_branch, 'feature/test6');
  assert.equal(h.mrs[0].remove_source_branch, true);
  assert.match(h.mrs[0].description, /Refs #1/);
  assert.doesNotMatch(h.mrs[0].description, /Closes #1/i);
  const remoteSha = execFileSync('git', ['--git-dir', h.remoteDir, 'rev-parse', 'refs/heads/feature/1-fin-01'], { encoding: 'utf8' }).trim();
  assert.equal(remoteSha, state.candidateSha);

  const noteBodies = h.notes.filter(n => n.issueIid === 1).map(n => n.body);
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

  h.mrs[0].state = 'merged';
  const merged = await h.runCli('approve', '--merge', '--run', state.runId);
  assert.equal(merged.code, 0, merged.stderr);
  assert.equal(JSON.parse(merged.stdout).stage, 'Done');
  assert.deepEqual(h.issues[0].labels, ['stage:verify-105']);
  assert.equal(h.issues[0].state, 'opened');
  await assert.rejects(backend.assertReady('FIN-02'), /waiting on FIN-01/);

  const closed = await h.runCli('gitlab', 'close', '--plan-key', 'FIN-01');
  assert.equal(closed.code, 0, closed.stderr);
  assert.deepEqual(h.issues[0].labels, ['stage:done']);
  assert.equal(h.issues[0].state, 'closed');
  assert.equal((await backend.assertReady('FIN-02')).id, '2');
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
  const h = await harness(t);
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
        { id: 'AC-3', description: 'Skip preflight/unknown', required: false, command: 'preflight' },
      ],
    },
  });
  assert.deepEqual(recipe.fixedCheckCommands, ['e2e', 'go-model-test', 'go-build']);
  assert.deepEqual(recipe.supplementCommands, ['self', 'extra']);
});

test('stacked MR mode is enabled by default, drains stacked MRs end-to-end, enforces sequential merge order, retargets children, and rejects diamond stacks', async t => {
  const h = await harness(t, { postMergeStage: 'stage:verify-105' });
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

  // Merge STK-01 (enters stage:verify-105, which counts as merged in stack_on_ready_merge mode)
  h.mrs[0].state = 'merged';
  const merged1 = await h.runCli('approve', '--merge', '--run', run1);
  assert.equal(merged1.code, 0, merged1.stderr);
  assert.equal(JSON.parse(merged1.stdout).stage, 'Done');
  assert.deepEqual(h.issues[0].labels.filter(l => l.startsWith('stage:')), ['stage:verify-105']);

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
