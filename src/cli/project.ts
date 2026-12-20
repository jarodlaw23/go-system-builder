import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { environmentSecrets, redactText } from '../adapters/process-tree.js';
import { inRepoProjectSource, loadConfig } from '../config/loader.js';
import { bindProject, listExternalProjects, unbindProject, verifyExternalBinding, type ProjectSource } from '../config/registry.js';
import { inspectOrcaBotSoul, inspectProjectSources } from './init.js';

const usage = `agent-workflow project show [--project DIR] [--global FILE] [--orca-bot NAME] [--json]
agent-workflow project list [--global FILE] [--json]
agent-workflow project bind --project DIR [--from FILE] [--global FILE] [--apply] [--force] [--json]
agent-workflow project unbind --project DIR [--global FILE] [--apply] [--json]`;

type Sources = Awaited<ReturnType<typeof inspectProjectSources>>;

export function formatProjectSources(source: ProjectSource, assets: Sources): string[] {
  const { counts } = assets.managedAssets;
  const labels = { external: '仓外绑定', 'in-repo': '仓内 .workflow', none: '未配置' };
  const entries = { missing: '缺失', preserved: '保留', 'in-repo-drifted': '仓内自定义或软链遮蔽' };
  return [
    `项目配置来源 ${labels[source.kind]} (${source.kind})${source.path ? ' · ' + source.path : ''}`,
    `规则/技能来源 ${assets.frameworkVersion} · 框架回退 ${counts['framework-only']} · 仓内一致 ${counts['in-repo-synced']} · 差异或软链遮蔽 ${counts['in-repo-drifted']}`,
    ...assets.businessEntries.map(item => `${item.path} · ${entries[item.status]}`),
  ];
}

export async function projectCli([command, ...args]: string[]): Promise<number> {
  if (!command || command === '--help' || args.includes('--help')) {
    console.log(usage);
    return 0;
  }
  if (!['show', 'list', 'bind', 'unbind'].includes(command)) throw new Error('Unknown project subcommand. Use project --help.');
  const { values } = parseArgs({ args, options: {
    global: { type: 'string' }, json: { type: 'boolean' }, project: { type: 'string' },
    'orca-bot': { type: 'string' }, apply: { type: 'boolean' }, from: { type: 'string' }, force: { type: 'boolean' },
  } });
  if (command === 'list' && values.project !== undefined || command !== 'show' && values['orca-bot'] !== undefined ||
      command !== 'bind' && (values.from !== undefined || values.force !== undefined) ||
      (command === 'show' || command === 'list') && values.apply !== undefined) {
    throw new Error('Project options do not match the subcommand');
  }
  const print = (value: unknown, lines: string[]) =>
    console.log(redactText(values.json ? JSON.stringify(value, null, 2) : lines.join('\n'), environmentSecrets()));
  const globalPath = values.global;
  if (command === 'list') {
    const projects = await listExternalProjects(globalPath);
    print(projects, projects.length ? projects.map(item => `${item.status} ${item.projectRoot}`) : ['没有仓外项目绑定。']);
    return 0;
  }
  if (command === 'bind' || command === 'unbind') {
    if (!values.project?.trim()) throw new Error(`project ${command} requires --project DIR`);
    const options = { globalPath, apply: values.apply, from: values.from, force: values.force };
    const result = command === 'bind' ? await bindProject(values.project, options) : await unbindProject(values.project, options);
    print(result, [`${result.applied ? '已执行' : '只读预览（加 --apply 执行）'} ${command} ${result.bindingPath}`]);
    return 0;
  }
  const root = resolve(values.project ?? '.');
  const external = await verifyExternalBinding(root, globalPath);
  if (external) {
    await loadConfig({ projectRoot: root, globalPath, projectConfig: external.projectConfig,
      projectLayerName: 'external-project', ignoreExternalBinding: true });
  }
  const projectConfigSource = external?.projectSource ?? await inRepoProjectSource(root);
  const sources = await inspectProjectSources(root);
  const orcaBot = values['orca-bot'] === undefined ? undefined : await inspectOrcaBotSoul(values['orca-bot']);
  const advice = '若原工作区要求绝对零写入，请从已提交基线建立独立克隆，再在克隆中绑定并交付。';
  print({ ...sources, projectConfigSource, bindingStatus: external ? 'valid' : 'unbound', orcaBot, advice }, [
    ...formatProjectSources(projectConfigSource, sources), `框架安装路径 ${sources.frameworkPath}`,
    ...(orcaBot ? [`Orca Bot ${orcaBot.name} · ${orcaBot.status} · ${orcaBot.path}`] : []),
    advice,
  ]);
  return orcaBot?.status === 'malformed' ? 1 : 0;
}
