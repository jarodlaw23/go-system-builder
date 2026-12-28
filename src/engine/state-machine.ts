import { isSha } from '../integrations/git.js';

const editable = ['Developing', 'FixingProduct', 'FixingTest'] as const;
const pauseSources = ['ReadyForDev', 'StaticGating', 'SelfChecking', 'ReadyForTest', 'Testing', ...editable] as const;

const edges = {
  Pending: ['Designing', 'ReadyForDev'],
  Designing: ['AwaitingApproval'],
  AwaitingApproval: ['Designing', 'ReadyForDev'],
  ReadyForDev: ['Developing', 'Paused'],
  Developing: ['StaticGating', 'Paused'],
  StaticGating: ['PausedRedline', 'Paused', 'SelfChecking'],
  SelfChecking: ['Developing', 'Paused', 'ReadyForTest'],
  ReadyForTest: ['Testing', 'FixingProduct', 'Paused'],
  Testing: ['AwaitingMerge', 'FixingProduct', 'FixingTest', 'PausedDesign', 'Paused'],
  FixingProduct: ['StaticGating', 'Paused'],
  FixingTest: ['StaticGating', 'Paused'],
  AwaitingMerge: ['StaticGating', 'Done'],
  PausedDesign: ['ReadyForDev'],
  PausedRedline: ['StaticGating'],
  Paused: pauseSources,
  Cancelled: [],
  Done: [],
} as const;

export type WorkflowStage = keyof typeof edges;
export type PauseSource = typeof pauseSources[number];

export interface WorkflowState {
  stage: WorkflowStage;
  stageStartedAt?: string;
  stageDeadlineAt?: string;
  candidateSha?: string;
  passedQaSha?: string;
  paused_from_stage?: PauseSource;
  productFixes: number;
  testFixes: number;
  selfFixes: number;
  qa?: string;
  pause_reason?: 'budget' | 'manual';
}

export interface TransitionOptions {
  action?: 'advance' | 'approve' | 'resume' | 'submit' | 'merge' | 'stale' | 'cancel' | 'pause';
  candidateSha?: string;
  passedQaSha?: string;
  mrHeadSha?: string;
  designApproved?: boolean;
  redlineReviewed?: boolean;
  stageStartedAt?: string;
  priorFixes?: Pick<WorkflowState, 'productFixes' | 'testFixes' | 'selfFixes'>;
}

export function isPauseSource(stage: string | undefined): stage is PauseSource {
  return stage !== undefined && (pauseSources as readonly string[]).includes(stage);
}

export function isEditableStage(stage: WorkflowStage): stage is typeof editable[number] {
  return (editable as readonly WorkflowStage[]).includes(stage);
}

export function isTerminal(stage: WorkflowStage): boolean {
  return stage === 'Cancelled' || stage === 'Done';
}

function validateBudget(state: WorkflowState): void {
  const { productFixes: product, testFixes: tests, selfFixes: self } = state;
  if ([product, tests, self].some(count => !Number.isInteger(count) || count < 0) ||
      product > 2 || tests > 2 || self > 1 || product + tests + self > 3) {
    throw new Error('Invalid persisted repair budget');
  }
}

function requireSha(value: string | undefined, message: string): string {
  if (!value || !isSha(value)) throw new Error(message);
  return value;
}

/** Pure transition. The caller persists its result before starting the next side effect. */
export function transition<T extends WorkflowState>(state: T, to: WorkflowStage, options: TransitionOptions = {}): T {
  const from = state.stage;
  const action = options.action ?? 'advance';
  validateBudget(state);
  if (!Object.hasOwn(edges, from) || !Object.hasOwn(edges, to) || isTerminal(from) ||
      (to !== 'Cancelled' && !(edges[from] as readonly WorkflowStage[]).includes(to))) {
    throw new Error(`Illegal transition ${from} → ${to}`);
  }
  if (from === 'Paused' && !isPauseSource(state.paused_from_stage)) {
    throw new Error('Paused state requires a valid paused_from_stage');
  }
  const next: WorkflowState = { ...state, stage: to };
  delete next.stageDeadlineAt;
  delete next.stageStartedAt;
  if (options.stageStartedAt !== undefined) next.stageStartedAt = options.stageStartedAt;
  delete next.paused_from_stage;
  delete next.pause_reason;
  if (to === 'Cancelled') {
    if (action !== 'cancel') throw new Error('Cancellation requires a cancel action');
    return next as T;
  }
  if (action === 'cancel') throw new Error('Cancel cannot advance work');
  if (action === 'pause' && to !== 'Paused') throw new Error('Pause cannot advance work');
  if ((action === 'resume' && from !== 'Paused' && from !== 'PausedDesign' && from !== 'PausedRedline') ||
      (action === 'approve' && (from !== 'AwaitingApproval' || to !== 'ReadyForDev')) ||
      (action === 'merge' && (from !== 'AwaitingMerge' || to !== 'Done')) ||
      (action === 'stale' && (from !== 'AwaitingMerge' || to !== 'StaticGating'))) {
    throw new Error(`Action ${action} cannot cause the transition ${from} → ${to}`);
  }
  if (from === 'Paused') {
    if (action === 'submit' && to === 'StaticGating') {
      next.candidateSha = requireSha(options.candidateSha, 'Submit requires a new candidate SHA');
      if (next.candidateSha === state.candidateSha) throw new Error('Submit cannot reuse the paused candidate SHA');
      delete next.passedQaSha;
      delete next.qa;
    } else if (action !== 'resume' || state.paused_from_stage !== to ||
        (options.candidateSha !== undefined && options.candidateSha !== state.candidateSha)) {
      throw new Error(`Resume must return to paused_from_stage (${state.paused_from_stage})`);
    }
  } else if (action === 'submit') {
    throw new Error('Submit requires a paused run and a return to StaticGating');
  }
  if ((from === 'AwaitingApproval' && to === 'ReadyForDev' && action !== 'approve') ||
      (from === 'PausedDesign' && (action !== 'resume' || !options.designApproved))) {
    throw new Error('Design approval required for this transition');
  }
  if (from === 'PausedDesign' && to === 'ReadyForDev') {
    next.productFixes = 0;
    next.testFixes = 0;
    next.selfFixes = 0;
    delete next.qa;
    delete next.passedQaSha;
  }
  if (from === 'PausedRedline' && (action !== 'resume' || !options.redlineReviewed)) {
    throw new Error('Redline recovery requires an explicit human-reviewed resume');
  }
  if (to === 'Paused') {
    if (!isPauseSource(from)) throw new Error('This stage cannot pause');
    next.paused_from_stage = from;
    if (action === 'pause') next.pause_reason = 'manual';
  }

  const repair = (from === 'Testing' || from === 'ReadyForTest') && to === 'FixingProduct' ? 'productFixes'
    : from === 'Testing' && to === 'FixingTest' ? 'testFixes'
    : from === 'SelfChecking' && to === 'Developing' ? 'selfFixes' : undefined;
  if (repair) {
    const maximum = repair === 'selfFixes' ? 1 : 2;
    const prior = options.priorFixes;
    const used = state[repair] + (prior?.[repair] ?? 0);
    const total = state.productFixes + state.testFixes + state.selfFixes +
      (prior ? prior.productFixes + prior.testFixes + prior.selfFixes : 0);
    if (used >= maximum || total >= 3) {
      next.stage = 'Paused';
      next.paused_from_stage = from as PauseSource;
      next.pause_reason = 'budget';
    } else next[repair]++;
  }

  if (options.candidateSha !== undefined && to !== 'StaticGating') {
    throw new Error('A new candidate must enter StaticGating');
  }
  if (to === 'StaticGating' && options.candidateSha !== undefined) {
    next.candidateSha = requireSha(options.candidateSha, 'Invalid candidate SHA');
  }
  if (from === 'FixingProduct' || from === 'FixingTest') {
    if (to === 'StaticGating' && (!options.candidateSha || options.candidateSha === state.candidateSha)) {
      throw new Error('A completed repair requires a new candidate SHA');
    }
  }
  if (to === 'AwaitingMerge') {
    const passed = requireSha(options.passedQaSha ?? state.passedQaSha, 'Passing QA SHA required');
    if (passed !== state.candidateSha) throw new Error('QA SHA must match the candidate');
    next.passedQaSha = passed;
    next.qa = 'passed';
  }
  if (from === 'AwaitingMerge') {
    const head = requireSha(options.mrHeadSha, 'Current merge head SHA required');
    const passed = requireSha(state.passedQaSha, 'Missing validated QA SHA');
    if (to === 'Done') {
      if (action !== 'merge' || head !== passed) throw new Error('Merge requires human confirmation at the passing QA SHA');
    } else {
      if (action !== 'stale' || head === passed || (options.candidateSha && options.candidateSha !== head)) {
        throw new Error('A different merge head is required to mark QA stale');
      }
      next.candidateSha = head;
      next.qa = 'stale';
      delete next.passedQaSha;
    }
  }
  return next as T;
}
