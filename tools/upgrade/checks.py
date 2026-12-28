"""Read-only preconditions for the offline agent-workflow switch."""
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tarfile
from hashlib import sha256


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def run(*args, **kwargs):
    return subprocess.check_output(args, text=True, **kwargs).strip()


def regular(path):
    require(path.resolve(strict=True) == path and stat.S_ISREG(path.lstat().st_mode),
            f"非普通文件或存在软链遮蔽 {path}")
    return path.read_bytes()


def digest(data):
    return sha256(data).hexdigest()


def fingerprint(path):
    """Keep inode identity as well as contents, including the installed dependencies."""
    require(path.resolve(strict=True) == path, f"路径已改变 {path}")
    result = sha256()

    def visit(item):
        info = item.lstat()
        result.update(repr((item.relative_to(path), info.st_dev, info.st_ino, info.st_mode,
                            info.st_uid, info.st_gid, info.st_mtime_ns)).encode())
        if stat.S_ISLNK(info.st_mode):
            require(item != path, f"拒绝软链 {item}")
            result.update(os.fsencode(os.readlink(item)))
        elif stat.S_ISDIR(info.st_mode):
            for child in sorted(item.iterdir()):
                visit(child)
        else:
            require(stat.S_ISREG(info.st_mode), f"非普通文件 {item}")
            result.update(sha256(item.read_bytes()).digest())

    visit(path)
    return result.hexdigest()


class Bundle:
    def __init__(self, spec, backup):
        self.version = 'fw-v' + spec['version']
        self.sha = spec['sha256']
        self.copy = backup
        data = regular(Path(os.path.abspath(spec['file'])))
        require(digest(data) == self.sha, f"归档摘要不符 {spec['file']}")
        self.copy.write_bytes(data)
        self.files = {}
        with tarfile.open(self.copy) as archive:
            for item in archive:
                if item.isdir():
                    continue
                name = Path(item.name).relative_to('package')
                require(item.isfile() and '..' not in name.parts and name not in self.files,
                        f"归档内容不安全 {item.name}")
                self.files[name] = archive.extractfile(item).read()
        pkg = json.loads(self.files[Path('package.json')])
        require(pkg['name'] == 'agent-workflow' and pkg['version'] == spec['version'],
                f"包名或版本不符 {self.version}")

    def verify(self, root):
        require(digest(regular(self.copy)) == self.sha, f"归档备份损坏 {self.copy}")
        for name, data in self.files.items():
            require(regular(root / name) == data, f"包文件字节不符 {root / name}")


def idle(config, project):
    def orca(*args):
        return json.loads(run(config['orca'], 'agent', *args, '--json'))['result']

    workspace = config['workspace']
    places = orca('show', 'orca_session_id:' + config['session'])['places']
    agents = orca('list')['agents']
    terminal = ('done', 'idle', 'sleeping', 'completed')
    require(workspace and isinstance(places, list) and places and all(
        p.get('workspace') == workspace and p.get('state') in terminal for p in places),
        "Bot 忙或工作区不符")
    require(isinstance(agents, list) and not any(
        p.get('state') not in terminal and any(
            workspace.lower() in str(p.get(key) or '').lower() for key in ('repo', 'workspace'))
        for p in agents), "工作区有其他活跃 Agent")

    runtime = project / '.agent-runtime'
    require(not any((runtime / 'leases').iterdir()), "仍有租约")
    processes = run('ps', '-Ao', 'pid=,command=')
    require(processes and not re.search(
        r'^\s*\d+\s+(?:\S*/)?(?:node\s+)?\S*(?:bin/agent-workflow|node_modules/agent-workflow/dist/cli/index\.js)(?:\s|$)',
        processes, re.M), "无法确认已安装 CLI 空闲")

    runs = runtime / 'runs'
    owners = [entry for entry in runs.iterdir() if entry.name.startswith('gitlab-delivery-')]
    require(owners, "缺少交付归属记录")
    for owner in owners:
        run_id = json.loads(regular(owner / 'state.json'))['runId']
        require(re.fullmatch('[a-zA-Z0-9_-]+', run_id), "归属运行编号无效")
        state = json.loads(regular(runs / run_id / 'state.json'))
        require(state['runId'] == run_id and state['stage'] in ('Done', 'Cancelled'),
                f"交付运行未结束 {run_id}")


def bot_update(original, template):
    start = b'<!-- agent-workflow:orca-bot:start -->'
    end = b'<!-- agent-workflow:orca-bot:end -->'

    def split(data):
        first, last = data.find(start), data.find(end)
        require(0 <= first < last and len(re.findall(rb'<!--\s*agent-workflow:orca-bot:', data)) == 2,
                "Bot 受管区标记异常")
        return data[:first], data[last + len(end):]

    before, after = split(original)
    block = template.strip()
    require(split(block) == (b'', b''), "Bot 模板标记不完整")
    return before + block + after
