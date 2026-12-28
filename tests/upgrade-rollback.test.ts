import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync,
  statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const python = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
const script = fileURLToPath(new URL('../tools/upgrade/switch.sh', import.meta.url));
const managed = ['.agents/references/one.md', '.agents/skills/project-example/SKILL.md'];
const soul = '.orca/bots/example/SOUL.md';
const keywords = 'gitlab close-repair --run CHILD\nreview-qa --run ID\nwrite_paths';
const block = (id: string) => `<!-- agent-workflow:orca-bot:start -->\n${id}\n${keywords}\n<!-- agent-workflow:orca-bot:end -->`;
const instructions = (id: string) => `保留前缀\r\n${block(id)}\n保留后缀\r\n`;
const asset = (id: string, path: string) => `${id} ${path}\n${keywords}\n`;
const moduleDir = 'lib/node_modules/agent-workflow';
const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

const fakeCli = `#!/usr/bin/env python3
from pathlib import Path
import json, os, sys
base = Path(os.environ['SIM_ROOT'])
package = Path(__file__).resolve().parents[2]
tag = (package / 'tag').read_text()
case = os.environ['SIM_CASE']
args = sys.argv[1:]
assets = json.loads((base / 'switch.json').read_text())['assets']
if args == ['--version']:
    print('fw-v0.6.3' if case == 'version' and tag == 'new' else 'fw-v0.6.4')
elif args[0] == 'sync':
    for name in assets:
        path = Path(name)
        data = (package / name).read_bytes()
        if path.read_bytes() == data:
            print('unchanged', name)
        else:
            print('update', name)
            if '--dry-run' not in args:
                path.write_bytes(data)
                if case == 'sync': sys.exit(31)
    if case == 'extra' and tag == 'new': print('update .agents/other')
elif args[0] == 'setup':
    if args[1:] != ['--orca-bot', 'example', '--project', str(base / 'project')]: sys.exit(55)
    target = Path.home() / '${soul}'
    data = target.read_bytes().replace(b'old', b'new')
    target.write_bytes(data if case != 'custom' else data + b'overwrite')
    if case == 'setup': sys.exit(32)
elif args[0:2] == ['project', 'show']:
    marker = base / 'final'
    if tag == 'new':
        marker.touch()
        if case == 'concurrent': Path(assets[0]).write_text('editor')
        if case == 'config': Path('.workflow/project.yaml').write_text('editor')
        if case == 'backup': (base / 'rollback/original-0').write_text('damage')
        if case == 'old-package': (base / 'rollback/stage/${moduleDir}/tag').write_text('damage')
        if case == 'installed': (package / 'tag').write_text('external')
        if case in ('final', 'rollback', 'backup', 'old-package', 'concurrent', 'installed'): sys.exit(41)
        if case == 'interrupt':
            import signal
            os.kill(os.getppid(), signal.SIGTERM)
    if marker.exists() and case == 'rollback': sys.exit(42)
    print('example · current')
    print('差异或软链遮蔽', 1 if case == 'drift' and tag == 'new' else 0)
else:
    sys.exit(91)
`;

const fakeNpm = `#!/bin/bash
set -eu
if [[ "$*" == 'prefix -g' ]]; then echo "$SIM_ROOT/prefix"; exit 0; fi
[[ "$*" == "install -g --prefix $SIM_ROOT/rollback/stage --offline --ignore-scripts --no-audit --no-fund $SIM_ROOT/rollback/new.tgz" ]] || exit 90
dir="$4/${moduleDir}"
mkdir -p "$dir" "$4/bin"
tar -xzf "$9" --strip-components=1 -C "$dir"
ln -s ../${moduleDir}/dist/cli/index.js "$4/bin/agent-workflow"
if [[ "$SIM_CASE" == install ]]; then exit 18; fi
if [[ "$SIM_CASE" == bytes ]]; then echo broken > "$dir/tag"; fi
`;

const fakeOrca = `#!/bin/bash
set -eu
if [[ "$*" == 'agent list --json' ]]; then echo '{"result":{"agents":[]}}'; exit 0; fi
[[ "$*" == 'agent show orca_session_id:session --json' ]] || exit 94
state=idle
if [[ "$(cat "$SIM_ROOT/prefix/${moduleDir}/tag")" == new ]]; then
  if [[ "$SIM_CASE" == busy || ("$SIM_CASE" == once && ! -f "$SIM_ROOT/seen") ]]; then
    touch "$SIM_ROOT/seen"
    state=working
  fi
  if [[ "$SIM_CASE" == mid && ! -f "$SIM_ROOT/seen" ]] && grep -q '^new ' "$SIM_ROOT/project/${managed[0]}"; then
    touch "$SIM_ROOT/seen"
    state=working
  fi
fi
echo '{"result":{"places":[{"workspace":"example","state":"'"$state"'"}]}}'
`;

function simulate(t: TestContext, scenario: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'offline-switch-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = (...names: string[]) => join(root, ...names);
  const put = (name: string, data: string, mode = 0o600) => {
    mkdirSync(dirname(path(name)), { recursive: true });
    writeFileSync(path(name), data);
    chmodSync(path(name), mode);
  };
  const installed = path('prefix', moduleDir);
  const bundle = (tag: string) => {
    const dir = tag === 'old' ? join('prefix', moduleDir) : 'candidate';
    put(join(dir, 'tag'), tag);
    put(join(dir, 'package.json'), JSON.stringify({ name: 'agent-workflow', version: '0.6.4' }));
    put(join(dir, 'dist/cli/index.js'), fakeCli, 0o755);
    put(join(dir, 'templates/orca/bot-soul.md'), block(tag) + '\n');
    for (const name of managed) put(join(dir, name), asset(tag, name));
    const file = tag + '.tgz';
    const pack = spawnSync('python3', ['-c', 'import tarfile,sys\nwith tarfile.open(sys.argv[1],"w:gz") as t: t.add(sys.argv[2],"package")',
      file, dir], { cwd: root, encoding: 'utf8' });
    assert.equal(pack.status, 0, pack.stderr);
    return { file, version: '0.6.4', sha256: hash(path(file)) };
  };
  const old = bundle('old'), next = bundle('new');
  copyFileSync(path(scenario === 'wrong' ? old.file : next.file), path('accepted.tgz'));
  mkdirSync(path('prefix/bin'));
  symlinkSync('../' + moduleDir + '/dist/cli/index.js', path('prefix/bin/agent-workflow'));
  put('bin/npm', fakeNpm, 0o700);
  symlinkSync(python, path('bin/python3'));
  put('bin/orca', fakeOrca, 0o700);
  put('bin/ps', '#!/bin/bash\necho "  123 other"\n', 0o700);
  for (const name of managed) put(join('project', name), asset('old', name), 0o644);
  put(soul, instructions('old'));
  put('project/.workflow/project.yaml', 'original');
  const run = JSON.stringify({ runId: 'delivery', stage: 'Done' });
  for (const id of ['gitlab-delivery-1', 'delivery']) put(`project/.agent-runtime/runs/${id}/state.json`, run);
  mkdirSync(path('project/.agent-runtime/leases'));
  if (scenario === 'lease') put('project/.agent-runtime/leases/active', 'running');
  put('switch.json', JSON.stringify({ old, new: next, accepted: 'accepted.tgz', project: path('project'),
    prefix: path('prefix'), bot: 'example', workspace: 'example', session: 'session', orca: path('bin/orca'), assets: managed }));
  const before = statSync(installed).ino;
  const result = spawnSync('/bin/bash', [script, path('switch.json')], {
    cwd: root, encoding: 'utf8', env: { SIM_ROOT: root, SIM_CASE: scenario, HOME: root,
      PATH: [path('bin'), path('prefix/bin'), '/usr/bin', '/bin'].join(':'), PYTHONOPTIMIZE: '1' },
  });
  const read = (...names: string[]) => readFileSync(path(...names), 'utf8');
  const evidence = `${scenario} ${result.stdout} ${result.stderr}`;
  return { result, read, evidence, path, old, next, before, installed };
}

test('offline switch checks distinct same-version archives and preserves custom bytes, config and modes', t => {
  const { result, evidence, path, read, next, installed } = simulate(t, 'ok');
  assert.equal(result.status, 0, evidence);
  assert.match(result.stdout, new RegExp(next.sha256));
  assert.equal(read('prefix', moduleDir, 'tag'), 'new');
  assert.equal(read('rollback/stage', moduleDir, 'tag'), 'old');
  assert.equal(realpathSync(path('prefix/bin/agent-workflow')), join(installed, 'dist/cli/index.js'));
  assert.equal(statSync(path('prefix/bin/agent-workflow')).mode & 0o777, 0o755);
  assert.equal(read(soul), instructions('new'));
  assert.equal(statSync(path(soul)).mode & 0o777, 0o600);
  assert.equal(read('project/.workflow/project.yaml'), 'original');
  for (const name of managed) {
    assert.equal(read('project', name), asset('new', name));
    assert.equal(statSync(path('project', name)).mode & 0o777, 0o644);
  }
});

for (const scenario of ['install', 'bytes', 'version', 'extra', 'once', 'sync', 'setup', 'mid', 'final', 'drift', 'custom', 'interrupt']) {
  test(`offline switch retains or restores the exact old installation and originals on ${scenario}`, t => {
    const { result, read, path, evidence, before, installed, old } = simulate(t, scenario);
    assert.equal(result.status, 1, evidence);
    assert.match(result.stderr, /旧包与原文件已回读核实/, evidence);
    assert.equal(statSync(installed).ino, before);
    assert.equal(hash(path('rollback/old.tgz')), old.sha256);
    assert.equal(read('prefix', moduleDir, 'tag'), 'old');
    for (const name of managed) assert.equal(read('project', name), asset('old', name));
    assert.equal(read(soul), instructions('old'));
    assert.equal(read('project/.workflow/project.yaml'), 'original');
    if (['once', 'mid'].includes(scenario)) assert.equal(read('seen'), '');
    if (['final', 'drift', 'interrupt'].includes(scenario)) assert.equal(read('final'), '');
  });
}

for (const scenario of ['busy', 'backup', 'old-package', 'concurrent', 'config', 'installed', 'rollback']) {
  test(`unsafe or unverified rollback requires manual recovery on ${scenario}`, t => {
    const { result, evidence, path, read, old } = simulate(t, scenario);
    assert.equal(result.status, 2, evidence);
    assert.match(result.stderr, /未确认恢复，请人工核对/, evidence);
    assert.doesNotMatch(result.stderr, /已回读核实/);
    assert.equal(hash(path('rollback/old.tgz')), old.sha256);
    assert.equal(read('prefix', moduleDir, 'tag'), scenario === 'installed' ? 'external' : scenario === 'rollback' ? 'old' : 'new');
    if (scenario === 'concurrent') assert.equal(read('project', managed[0]!), 'editor');
    if (scenario === 'config') assert.equal(read('project/.workflow/project.yaml'), 'editor');
    if (scenario === 'busy') assert.equal(read(soul), instructions('old'));
  });
}

test('optimized Python still rejects an active lease and the wrong accepted archive before mutation', t => {
  for (const scenario of ['lease', 'wrong']) {
    const { result, evidence, read } = simulate(t, scenario);
    assert.equal(result.status, 1, evidence);
    assert.match(result.stderr, scenario === 'lease' ? /仍有租约/ : /验收包与待安装包摘要不符/);
    assert.equal(read('prefix', moduleDir, 'tag'), 'old');
    assert.equal(read(soul), instructions('old'));
  }
});
