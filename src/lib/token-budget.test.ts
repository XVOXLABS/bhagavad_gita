import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bindReservation,
  canSpendTokens,
  cancelReservation,
  pendingTokenReservations,
  recordTokenUsage,
  releaseUnusedReservation,
  reserveStages,
  reserveTokens,
  resetTokenWindowForTests,
  settleReservation,
  tokensUsedInWindow,
} from './token-budget';

function pinProviderBudget(): void {
  process.env.LLM_TPM_BUDGET = '8000';
}

test('token window records usage and enforces ceiling', () => {
  pinProviderBudget();
  resetTokenWindowForTests();
  assert.equal(tokensUsedInWindow(), 0);
  recordTokenUsage(3_000, 200);
  recordTokenUsage(3_500, 100);
  assert.equal(tokensUsedInWindow(), 6_800);
  assert.equal(canSpendTokens(2_000), false);
  assert.equal(canSpendTokens(100), false);
  assert.equal(canSpendTokens(50), false);
});

test('overlapping reservations settle independently', async () => {
  pinProviderBudget();
  resetTokenWindowForTests();
  const situation = reserveTokens({ estimate: 1_700, stage: 'situation', sessionId: 's', generationId: 1 });
  const converse = reserveTokens({ estimate: 2_400, stage: 'converse', sessionId: 's', generationId: 2 });
  assert.ok(situation && converse && situation !== converse);
  await bindReservation(situation, async () => {
    recordTokenUsage(1_400, 100);
  });
  assert.equal(pendingTokenReservations(), 2_400);
  await bindReservation(converse, async () => {
    recordTokenUsage(2_500, 80);
  });
  assert.equal(pendingTokenReservations(), 0);
  assert.equal(tokensUsedInWindow(), 1_500 + 2_580);
});

test('cancelling a provider call does not refund its estimate', () => {
  pinProviderBudget();
  resetTokenWindowForTests();
  const id = reserveTokens({ estimate: 2_400, stage: 'converse', generationId: 3 });
  assert.ok(id);
  assert.equal(cancelReservation(id!), true);
  assert.equal(cancelReservation(id!), false);
  assert.equal(pendingTokenReservations(), 0);
  assert.equal(tokensUsedInWindow(), 2_400);
  assert.equal(canSpendTokens(5_000), false);
});

test('a classification hold is refused when the answer cannot also be reserved', () => {
  pinProviderBudget();
  resetTokenWindowForTests();
  recordTokenUsage(5_844, 0);
  assert.equal(
    reserveStages([
      { estimate: 550, stage: 'situation' },
      { estimate: 1_100, stage: 'converse' },
    ]),
    null,
  );
  assert.equal(pendingTokenReservations(), 0);
  assert.equal(tokensUsedInWindow(), 5_844);
});

test('an optimized conversational pair fits after one measured turn', () => {
  pinProviderBudget();
  resetTokenWindowForTests();
  recordTokenUsage(4_262, 0);
  assert.ok(
    reserveStages([
      { estimate: 550, stage: 'situation' },
      { estimate: 1_100, stage: 'converse' },
    ]),
  );
});

test('unused holds are released and missing usage keeps the estimate', () => {
  pinProviderBudget();
  resetTokenWindowForTests();
  const id = reserveTokens({ estimate: 1_700, stage: 'situation', now: Date.now() - 61_000 });
  assert.ok(id);
  assert.equal(pendingTokenReservations(), 0);
  const live = reserveTokens({ estimate: 900, stage: 'extract_memory' });
  assert.ok(live);
  assert.equal(releaseUnusedReservation(live!), true);
  assert.equal(pendingTokenReservations(), 0);
  const missing = reserveTokens({ estimate: 500, stage: 'converse' });
  assert.equal(settleReservation(missing!, null), true);
  assert.equal(tokensUsedInWindow(), 500);
});