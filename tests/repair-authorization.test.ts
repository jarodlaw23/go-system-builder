import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { repairHistory } from '../dist/engine/repair-history.js';
import { FileStateStore } from '../dist/engine/store.js';

test('repair history counts sibling branches once, honors cumulative rework starts and isolates other deliveries', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'delivery-repair-history-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const store = new FileStateStore(repo);
  const spec = 'a'.repeat(40), landed = 'b'.repeat(40);
  const save = async (id: string, productFixes: number, options: {
    parent?: string; rework?: string; selfFixes?: number; revision?: string; planKey?: string;
  } = {}) => {
    const specRevision = options.revision ?? spec;
    const planKey = options.planKey ?? 'receipt';
    const state = { runId: id, specRevision, stage: 'Paused', candidateSha: landed,
      productFixes, selfFixes: options.selfFixes ?? 0, testFixes: 0, reverifyFromRunId: options.parent,
      ...(options.rework && { reworkLanding: landed }) };
    await store.writeState(id, state);
    await store.writeArtifact(id, 'delivery-input.json', JSON.stringify({
      task: { plan_key: planKey }, approval: { specRevision }, reverifyFromRunId: options.parent,
    }));
    await store.writeArtifact(id, 'local-recipe.json', JSON.stringify({ recipe: {
      planKey, reworkOrigin: options.rework, gitlabIssue: '7', mrIid: 4,
    } }));
  };
  await save('root', 1);
  await save('old', 0, { parent: 'root', selfFixes: 1 });
  await save('new', 0, { parent: 'root' });
  await save('rework', 2, { rework: 'new' });
  await save('again', 0, { parent: 'rework' });
  await save('different-plan', 2, { planKey: 'ledger' });
  await save('different-version', 2, { revision: 'c'.repeat(40) });
  await save('separate-start', 2);
  await store.writeArtifact('root', 'reverify-children.json', JSON.stringify(['old', 'new', 'old']));
  const total = { productFixes: 2, testFixes: 0, selfFixes: 1 };
  assert.deepEqual((await repairHistory(store, 'again')).lineageFixes, total);
  assert.deepEqual((await repairHistory(store, 'root')).total, total);
  assert.deepEqual((await repairHistory(store, 'rework')).lineageFixes, { ...total, productFixes: 0 });
  await store.writeArtifact('root', 'reverify-children.json', '[]');
  assert.deepEqual((await repairHistory(store, 'new')).total, total);
  await store.writeArtifact('old', 'state.json', '{');
  await assert.rejects(repairHistory(store, 'again'), /AW_REPAIR_HISTORY/);
  await save('old', 0, { parent: 'root', selfFixes: 1 });
  await store.writeArtifact('root', 'reverify-children.json', '["lost-child"]');
  await assert.rejects(repairHistory(store, 'new'), /AW_REPAIR_HISTORY/);
});
