import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

const placeholder = /^(?:unknown|n\/?a|none|null|tbd|pending|not[ _-]?(?:tested|run)|skipped|failed|未知|不适用|未验证|未执行|未实测|未测试|待验(?:证)?|跳过|待定|失败)$/iu;

function validateEvidenceText(field: string, value: unknown, sanitize: (text: string) => string) {
  if (typeof value !== 'string' || value.length > (field === 'record' ? 512 : 128) ||
      value.trim() !== value || placeholder.test(value) || !/[\p{L}\p{N}]/u.test(value) || sanitize(value) !== value ||
      /[\p{C}\p{Zl}\p{Zp}`<>@\\]|[#!]\d|:\/\/|(?:^|\s)\//u.test(value)) {
    throw new Error(`Supply a public, nonempty one-line ${field} in --evidence with actual details and without credentials, paths or active markup`);
  }
}

const recordPrefix = (planKey: string, tested: string) => `- \`${planKey}\` 对应候选 \`${tested}\`。实测操作及观察结果为 \``;

// Each participant has its own observed result. Only the job, verification
// stage, environment and version are shared across the deployment batch.
export function relatedEvidence(evidence: string, planKey: string, tested: string, line: string | undefined,
  sanitize: (text: string) => string) {
  const prefix = recordPrefix(planKey, tested);
  if (!line?.startsWith(prefix) || !line.endsWith('`')) throw new Error('Missing verified environment record');
  validateEvidenceText('record', line.slice(prefix.length, -1), sanitize);
  return evidence.slice(0, evidence.lastIndexOf('\n') + 1) + line;
}

// This is the operator's account of a deployed test, never an auto-detected deployment.
export async function environmentEvidence(
  path: string | undefined, stage: string, planKey: string, tested: string, sanitize: (text: string) => string,
  deployment?: { environment: string; verify: (jobId: number) => Promise<string> },
): Promise<string> {
  if (!path) throw new Error('Environment verification required. Use gitlab close --plan-key KEY --evidence FILE');
  let batch: Record<string, unknown>;
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW || 0));
    try {
      const stat = await file.stat();
      const buffer = Buffer.alloc(65_537);
      if (!stat.isFile() || stat.size >= buffer.length) throw new Error();
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== stat.size) throw new Error();
      batch = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)));
    } finally { await file.close(); }
  } catch {
    throw new Error('Cannot read --evidence. Supply a regular UTF-8 JSON file of at most 64 KiB');
  }
  if (!batch || typeof batch !== 'object' ||
      batch.stage !== stage || batch.result !== 'passed') {
    throw new Error('Expected --evidence for the configured post_merge_stage. Supply stage, environment, version, result (passed), record and candidates');
  }
  const { candidates, environment, version, record, deployment_job_id: jobId } = batch;
  if (Object.keys(batch).length !== (deployment ? 7 : 6) || (deployment &&
      (environment !== deployment.environment || typeof jobId !== 'number' || !Number.isSafeInteger(jobId) || jobId < 1))) {
    throw new Error(deployment ? 'Expected --evidence with the configured environment and a positive integer deployment_job_id'
      : 'Unexpected --evidence fields');
  }
  if (!candidates || typeof candidates !== 'object' || Array.isArray(candidates) ||
      !Object.hasOwn(candidates, planKey) || (candidates as Record<string, unknown>)[planKey] !== tested ||
      !Object.entries(candidates).every(([key, value]) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(key) &&
        typeof value === 'string' && /^[a-f0-9]{40}$/.test(value))) {
    throw new Error('Expected --evidence candidates to map the task to its complete QA-approved commit');
  }
  // Keep all user-provided values in single-line code spans. Never publish the file or other batch entries.
  for (const [field, value] of Object.entries({ environment, version, record })) {
    validateEvidenceText(field, value, sanitize);
  }
  return [
    ...(deployment ? [await deployment.verify(jobId as number)] : []),
    `- 验收人记录 \`${stage}\` · 环境 \`${environment}\` · 部署版本 \`${version}\` · 结果 \`passed\``,
    recordPrefix(planKey, tested) + record + '`',
  ].join('\n');
}
