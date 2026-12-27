import { withoutDocRefs } from './quick-fix.js';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { environmentSecrets, redactText } from '../adapters/process-tree.js';

export type DesignDepth = 'system' | 'module' | 'feature' | 'arch' | 'bug_fix' | 'quick_change';
export type EvidenceLevel = 1 | 2 | 3 | 4;
type Track = 'A' | 'B' | 'C';
const finance = /金额|收款|库存|幂等|并发|迁移|\b(?:money|payment|receipt|ledger|inventory|idempotency|concurren\w*|migration)\b/iu;
const access = /权限|租户|鉴权|越权|\b(?:permission|tenant|access[- ]control|auth\w*)\b/iu;
const workflow = /\bworkflow\b/iu;
const uiTerms = /界面|页面|交互|表单|按钮|原型图|线框图|(?<![a-z0-9])(?:gui|ui|ux)(?![a-z0-9])|\b(?:form|browser|mock[ -]?ups?|wireframes?|user[- ]interfaces?|(?:login|sign[- ]in|home|landing)[- ]pages?)\b/iu;
const prototypeRequests = /(?:(?:画|绘制|制作|做|设计)[^\n，。；！？,.;!?]{0,24}|交互|静态|可点击|网页|产品|工作台|全景|融合)原型(?![^\S\n]*(?:链|对象|模式))|\b(?:interactive|clickable|screen|page|dashboard|workbench)[- ]prototypes?\b/iu;
const visualRequests = /视觉(?:布局|风格|设计|复验)|前端样式|(?:网页|首页|导航|列表|表格|看板|菜单|工作台|控件|名册)(?:布局|样式|美化)|美化[^\n，。；！？,.;!?]{0,16}(?:网页|首页|导航|列表|表格|看板|菜单|工作台|控件|名册)|\b(?:page|visual|screen|dashboard)[- ](?:layouts?|styles?|designs?|polish)\b/iu;
// Require the drawing request to end with the UI object so diagram suffixes stay outside UI routing.
const uiDrawingRequests = /(?:(?<!动)画|绘制)[^\r\n，。；！？,.;!?]{0,24}(?:名册|工作台)(?:吧|可以吗)?[^\S\r\n]*(?=$|[\r\n，。；！？,.;!?])/u;
const nonUiPrototypeFlowZh = /(?:架构图?|数据流(?:向|图)|(?:接口)?时序图|拓扑图|部署图|ER\s*图|类图|链路图|埋点|漏斗\s*SQL|统计(?:接口|报表|SQL))/iu;
const nonUiPrototypeFlowEn = /(?<![a-z0-9_-])(?:(?:architecture|data[- ]flow|sequence|topology|deployment|er|entity[- ]relationship|class)\s+diagrams?|telemetry|analytics\s+(?:sql|pipeline|events?|aggrega[a-z0-9_]*)|sql|failover|chaos|disaster[- ]recovery|benchmark|load[- ]test)(?![a-z0-9_-])/iu;
const prototypeFlowZh = /产品全景|(?:用户|交互|页面|跨角色(?:演练)?)动线|(?<!(?:压测|测试|容灾|灾备|混沌|基准|回归|集成|单元))场景目录(?!(?:下|中|里|内|路径|文件|夹))/u;
const prototypeFlowEn = /(?<![a-z0-9_-])(?:product[- ]panoramas?|user[- ]journeys?|scenario[- ]catalog(?:ue)?s?)(?![a-z0-9_-])/iu;
const scenarioDirectory = /(?<![a-z0-9_-])scenario[- ]director(?:y|ies)(?![a-z0-9_-])/iu;
const scenarioDirectoryFiles = /(?<![a-z0-9_-])(?:fixtures?|files?|folders?|paths?|yaml|json|ci|e2e|integration|unit|tests?)(?![a-z0-9_-])/iu;

function mentionsPrototypeFlow(text: string): boolean {
  return text.split(/[\r\n，。；！？,.;!?]+/u).some(clause =>
    !nonUiPrototypeFlowZh.test(clause) && !nonUiPrototypeFlowEn.test(clause) &&
    (prototypeFlowZh.test(clause) || prototypeFlowEn.test(clause) ||
      (scenarioDirectory.test(clause) && !scenarioDirectoryFiles.test(clause))));
}

function mentionsUi(fields: readonly (string | undefined)[]) {
  const text = fields.join(' ');
  return uiTerms.test(text) || prototypeRequests.test(text) || visualRequests.test(text) ||
    fields.some(field => field !== undefined && (uiDrawingRequests.test(field) || mentionsPrototypeFlow(field)));
}
const referenceRoot = '.agents/references/';
export const uiReferencePaths = [
  'ui-prototype-seam.md', 'ui-design-quality.md', 'ui-component-reuse.md',
].map(name => referenceRoot + name);

type DesignInput = { depth: DesignDepth; risks: readonly string[]; title?: string; description?: string };
const taskFields = (task: DesignInput) => [task.title, task.description, ...task.risks];
export const hasUiIntent = (task: DesignInput) => mentionsUi(taskFields(task));

export function routeDesign(task: DesignInput) {
  const fields = taskFields(task);
  const text = [task.title, withoutDocRefs(task.description ?? ''), ...task.risks].join(' ');
  const transactional = finance.test(text);
  const restricted = access.test(text);
  const critical = transactional || restricted;
  const shallow = task.depth === 'quick_change' || task.depth === 'bug_fix';
  const depth = critical && shallow ? 'feature' : task.depth;
  const destination = !critical && depth === 'quick_change' ? 'develop'
    : !critical && depth === 'bug_fix' ? 'fix' : 'design';
  const system = depth === 'system' || depth === 'arch';
  const architecture = system || (transactional && restricted) ? 'advanced' : critical || depth === 'module'
    ? 'lightweight-ddd' : 'simple';
  const tracks: Track[] = [];
  const references: string[] = [];
  const needsUi = mentionsUi(fields);
  if (destination === 'design') {
    references.push('design-router-and-tracks.md');
    if (critical || system) {
      tracks.push('A', 'B');
      references.push('domain-modeling.md', 'database-change.md', 'security-review.md', 'state-machine-and-events.md');
    } else {
      tracks.push('A');
      if (architecture === 'lightweight-ddd') references.push('domain-modeling.md');
    }
    if (needsUi || workflow.test(text)) tracks.push('C');
  }
  const paths = references.map(name => referenceRoot + name);
  if (destination === 'design' && needsUi) paths.push(...uiReferencePaths);
  return { depth, destination, architecture, tracks, references: paths };
}

export function routeTest(input: {
  requiredAcceptanceIds: readonly string[];
  risks?: readonly string[]; escalated?: boolean;
  supplementCommandIds?: readonly string[];
}) {
  const risks = input.risks ?? [];
  const text = risks.join(' ');
  const riskLevel = input.escalated || finance.test(text) || access.test(text) ? 'high' : mentionsUi(risks) || workflow.test(text) ? 'medium' : 'low';
  const evidenceLevel: EvidenceLevel = riskLevel === 'high' ? 4 : riskLevel === 'medium' ? 3 : 2;
  return {
    riskLevel, evidenceLevel, requiredAcceptanceIds: [...new Set(input.requiredAcceptanceIds)],
    supplementCommandIds: [...new Set(input.supplementCommandIds ?? [])],
  };
}

export interface EvidenceRef { level: EvidenceLevel; path: string; acceptanceId?: string }
export type LoadedEvidence = EvidenceRef & { text: string; truncated?: boolean };

function clipUtf8(value: string, limit: number): string {
  let size = 0;
  let result = '';
  for (const char of value) {
    size += Buffer.byteLength(char);
    if (size > limit) break;
    result += char;
  }
  return result;
}

export async function loadEvidence(
  root: string, refs: readonly EvidenceRef[], maxLevel: EvidenceLevel, maxBytes = 4096,
): Promise<LoadedEvidence[]> {
  if (![1, 2, 3, 4].includes(maxLevel)) throw new Error('Evidence level must be L1–L4');
  const selected = refs.filter(ref => ref.level <= maxLevel).sort((a, b) => a.level - b.level);
  if (!selected.length) return [];
  if (selected.length > 64) throw new Error('Too many evidence references');
  const base = await realpath(root);
  const secrets = environmentSecrets();
  const evidence: LoadedEvidence[] = [];
  let remainder = maxBytes;
  for (const ref of selected) {
    if (![1, 2, 3, 4].includes(ref.level) || ref.path.length > 512 ||
        /[:\\\u0000-\u001f]/u.test(ref.path) || ref.path.split('/').some(p => !p || p === '.' || p === '..')) {
      throw new Error('Invalid evidence reference');
    }
    if (redactText(ref.path, secrets) !== ref.path || (ref.acceptanceId !== undefined &&
        !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(ref.acceptanceId))) {
      throw new Error('Unsafe evidence metadata');
    }
    const path = await realpath(resolve(base, ref.path));
    const offset = relative(base, path);
    if (!offset || offset === '..' || offset.startsWith(`..${sep}`) || isAbsolute(offset)) {
      throw new Error('Evidence is outside the authorized directory');
    }
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1) throw new Error('Evidence must be an ordinary isolated file');
      // Keep raw binary and oversized artifacts out of the prompt, even at L3.
      const buffer = Buffer.alloc(65_537);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (info.size >= buffer.length || bytesRead >= buffer.length || bytesRead !== info.size) continue;
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead));
      } catch {
        continue;
      }
      if (text.includes('\0')) continue;
      const clean = redactText(text, secrets);
      text = clipUtf8(clean, remainder);
      evidence.push({ ...ref, text, ...(text.length < clean.length ? { truncated: true } : {}) });
      remainder -= Buffer.byteLength(text);
      if (!remainder) break;
    } finally {
      await file.close();
    }
  }
  return evidence;
}
