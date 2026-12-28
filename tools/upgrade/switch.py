"""Offline switch. Never point npm, sync or setup writes at a live installation."""
import ctypes
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import signal
import sys

from checks import Bundle, bot_update, digest, fingerprint, idle, regular, require, run


def exchange(left, right):
    # Keep both objects, including their metadata and the old dependencies. No
    # copy/delete fallback: interruption must not leave the CLI entry dangling.
    libc = ctypes.CDLL(None, use_errno=True)
    a, b = os.fsencode(left), os.fsencode(right)
    if sys.platform == 'darwin':
        rc = libc.renamex_np(a, b, 2)  # RENAME_SWAP
    else:
        rc = libc.renameat2(-100, a, -100, b, 2)  # AT_FDCWD, RENAME_EXCHANGE
    if rc:
        raise OSError(ctypes.get_errno(), f"无法原子交换 {left} 和 {right}")


class Change:
    def __init__(self, live, staged):
        self.live, self.staged = live, staged
        self.before, self.after = fingerprint(live), fingerprint(staged)
        self.applied = False

    def verify(self):
        original, candidate = (self.staged, self.live) if self.applied else (self.live, self.staged)
        require(fingerprint(original) == self.before, f"原件或备份变化 {original}")
        require(fingerprint(candidate) == self.after, f"候选或已切换文件变化 {candidate}")

    def swap(self):
        self.verify()
        # Defer cancellation across the syscall and the in-memory journal update.
        mask = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGINT, signal.SIGHUP, signal.SIGTERM})
        try:
            exchange(self.live, self.staged)
            self.applied = not self.applied
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, mask)
        self.verify()


class Switch:
    def __init__(self, config):
        self.config = config
        self.project = Path(config['project']).resolve(strict=True)
        self.bot = config['bot']
        require(re.fullmatch('[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}', self.bot), "Bot 名无效")
        self.assets = [Path(p) for p in config['assets']]
        require(len(set(self.assets)) == len(self.assets) and all(
            p.parts and p.parts[0] in ('.agents', '.claude', 'templates') and '..' not in p.parts
            for p in self.assets), "受管清单无效")
        self.soul = Path('.orca/bots') / self.bot / 'SOUL.md'
        self.targets = [self.project / p for p in self.assets] + [Path.home().resolve() / self.soul]
        self.yaml = self.project / '.workflow/project.yaml'
        self.prefix = Path(config['prefix']).resolve(strict=True)
        self.module = Path('lib/node_modules/agent-workflow')
        self.live = self.prefix / self.module
        self.cli = self.prefix / 'bin/agent-workflow'
        self.backup = Path.cwd() / 'rollback'
        self.stage = self.backup / 'stage'
        self.changes = []

    def binding(self):
        require(Path(run('npm', 'prefix', '-g')).resolve(strict=True) == self.prefix,
                "npm 全局前缀不符")
        entry = self.live / 'dist/cli/index.js'
        require(Path(shutil.which('agent-workflow') or '').resolve(strict=True) ==
                self.cli.resolve(strict=True) == entry, "CLI 入口指向其他安装")

    def check_cli(self, cli, bundle, delta):
        require(run(cli, '--version', cwd=self.project) == bundle.version, "CLI 版本不符")
        actions = run(cli, 'sync', '.', '--dry-run', cwd=self.project).splitlines()
        changes = [line.strip() for line in actions if line.strip() and not line.startswith('unchanged ')]
        require(sorted(changes) == sorted(f'update {p}' for p in delta),
                f"同步预览与清单不符 {changes}")

    def check_project(self, bundle):
        self.binding()
        self.check_cli(self.cli, bundle, [])
        status = run(self.cli, 'project', 'show', '--project', '.', '--orca-bot', self.bot, cwd=self.project)
        require(re.search(rf'(?<![\w-]){self.bot} · current(?:\s|$)', status) and
                re.search(r'差异或软链遮蔽 0(?:\s|$)', status),
                "项目来源或 Bot 终检不符")
        bundle.verify(self.live)

    def snapshot(self):
        self.binding()
        self.backup.mkdir(mode=0o700)
        require(all(p.stat().st_dev == self.backup.stat().st_dev
                    for p in [self.live, *self.targets]), "备份与目标必须在同一卷")
        self.old = Bundle(self.config['old'], self.backup / 'old.tgz')
        self.new = Bundle(self.config['new'], self.backup / 'new.tgz')
        require(self.old.sha != self.new.sha and
                digest(regular(Path(os.path.abspath(self.config['accepted'])))) == self.new.sha,
                "验收包与待安装包摘要不符或新旧包相同")
        self.old.verify(self.live)
        self.original = {p: fingerprint(p) for p in [self.live, self.yaml, *self.targets]}
        self.check_project(self.old)
        self.saved = {}
        for i, target in enumerate(self.targets):
            data = regular(target)
            saved = self.backup / f'original-{i}'
            saved.write_bytes(data)
            self.saved[target] = (saved, digest(data))
        manifest = {'old': self.old.sha, 'new': self.new.sha, 'config_sha256': digest(regular(self.yaml)),
                    'originals': {str(k): [p.name, sha] for k, (p, sha) in self.saved.items()}}
        self.record = json.dumps(manifest, ensure_ascii=False, indent=2).encode()
        (self.backup / 'checks.json').write_bytes(self.record)

    def guard(self):
        idle(self.config, self.project)
        require(regular(self.backup / 'checks.json') == self.record, "备份记录已变化")
        for target, (saved, sha) in self.saved.items():
            require(digest(regular(saved)) == sha, f"备份损坏 {target}")
        require(digest(regular(self.old.copy)) == self.old.sha, "旧包备份损坏")
        for change in self.changes:
            change.verify()
        changed = {c.live for c in self.changes if c.applied}
        for path, before in self.original.items():
            if path not in changed:
                require(fingerprint(path) == before, f"发生并发修改 {path}")

    def publish(self, live, staged):
        change = Change(live, staged)
        require(change.before == self.original[live], f"发布前目标已变化 {live}")
        self.changes.append(change)
        self.guard()
        change.swap()

    def render(self):
        # Generate against private copies. In particular setup must never point
        # at the live HOME or replace bytes outside the existing managed range.
        root, home = self.backup / 'project', self.backup / 'home'
        root.mkdir()
        outputs = [root / name for name in self.assets] + [home / self.soul]
        for target, output in zip(self.targets, outputs):
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_bytes(regular(self.saved[target][0]))
        env = dict(os.environ, HOME=str(home))
        run(self.cli, 'sync', '.', cwd=root, env=env)
        run(self.cli, 'setup', '--orca-bot', self.bot, '--project', self.project, cwd=root, env=env)
        template = self.new.files[Path('templates/orca/bot-soul.md')]
        expected = [self.new.files[name] for name in self.assets] + [
            bot_update(regular(self.saved[self.targets[-1]][0]), template)]
        for target, output, data in zip(self.targets, outputs, expected):
            require(regular(output) == data and all(word in data for word in
                    (b'gitlab close-repair --run CHILD', b'review-qa --run ID', b'write_paths')),
                    f"同步字节、保留区或关键指令不符 {target}")
            output.chmod(0o600 if output == home / self.soul else target.stat().st_mode & 0o777)
            if data != regular(self.saved[target][0]):
                self.publish(target, output)
            require(regular(target) == data, f"受管文件回读不符 {target}")

    def apply(self):
        self.guard()
        require(digest(regular(self.new.copy)) == self.new.sha, "候选备份损坏")
        self.stage.mkdir()
        run('npm', 'install', '-g', '--prefix', self.stage, '--offline', '--ignore-scripts',
            '--no-audit', '--no-fund', self.new.copy, umask=0o022)
        self.guard()
        module = self.stage / self.module
        self.new.verify(module)
        staged_cli = self.stage / 'bin/agent-workflow'
        entry = module / 'dist/cli/index.js'
        require(staged_cli.resolve(strict=True) == entry, "临时 CLI 入口指向其他安装")
        entry.chmod(self.cli.stat().st_mode & 0o777)
        self.check_cli(staged_cli, self.new, self.assets)
        self.new.verify(module)
        self.publish(self.live, module)
        self.guard()
        self.new.verify(self.live)
        self.check_cli(self.cli, self.new, self.assets)
        self.render()
        self.check_project(self.new)
        self.guard()

    def restore(self):
        self.guard()
        self.binding()
        for change in reversed(self.changes):
            if change.applied:
                self.guard()
                change.swap()
        self.check_project(self.old)
        self.guard()


def interrupted(signum, frame):
    raise InterruptedError(f"收到中断信号 {signum}")


def main(path):
    os.chdir(path.parent)
    switch = Switch(json.loads(path.read_text()))
    lock = os.open(switch.prefix, os.O_RDONLY | os.O_DIRECTORY)
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    idle(switch.config, switch.project)
    switch.snapshot()
    print(f"保留备份 {switch.backup}", flush=True)
    try:
        switch.apply()
    except (Exception, KeyboardInterrupt) as error:
        print(f"升级中止 {error}", file=sys.stderr)
        try:
            switch.restore()
        except (Exception, KeyboardInterrupt) as recovery:
            print(f"未确认恢复，请人工核对安装、文件与备份 {switch.backup}，原因 {recovery}", file=sys.stderr)
            return 2
        print("旧包与原文件已回读核实", file=sys.stderr)
        return 1
    print(f"已核验 {switch.new.version} sha256={switch.new.sha}")
    return 0


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGHUP, interrupted)
    try:
        sys.exit(main(Path(sys.argv[1]).resolve(strict=True)))
    except (Exception, KeyboardInterrupt) as error:
        sys.exit(f"切换前检查失败 {error}")
