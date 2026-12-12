import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runHostDecision } from './host.mjs';
import { runVerify } from './replay.mjs';
import { oracleEvaluateBatch, oracleSolveRing, oracleSolveThreeBank } from './src/oracle.mjs';
import { CANONICAL_QUERY, extractRulesFromReceipt, parseRuleChunk } from './src/rules.mjs';
import { evaluateBatch, solveRingClosedForm, solveThreeBankClosedForm } from './src/solver.mjs';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROOF_DIR = path.join(ROOT_DIR, 'proof');
const BATCHES_DIR = path.join(ROOT_DIR, 'batches');

const EDITION_A_RULES = Object.freeze({
  editionId: 'bilateral-sequential-2026',
  settlementMode: 'BILATERAL_SEQUENTIAL',
  openingFloorRequired: true,
  reserveFloorCents: 2,
  maxSingleLegCents: 1_000_000,
});

const EDITION_B_RULES = Object.freeze({
  editionId: 'multilateral-ring-2026',
  settlementMode: 'MULTILATERAL_SIMULTANEOUS',
  openingFloorRequired: false,
  reserveFloorCents: 2,
  maxSingleLegCents: 1_000_000,
});

test('Combinatorial Suite A: 46,656 exhaustive 3-bank 6-leg bilateral states vs independent brute-force oracle', () => {
  const startMs = performance.now();

  let statesChecked = 0;
  let bilateralChecks = 0;
  let multilateralChecks = 0;
  let minCreditBruteChecked = 0;
  let divergentStates = 0;
  const verdictCountsA = { SETTLED: 0, BLOCKED_GRIDLOCK: 0, BLOCKED_SOLVENCY: 0 };
  const verdictCountsB = { SETTLED: 0, BLOCKED_GRIDLOCK: 0, BLOCKED_SOLVENCY: 0 };
  const topologyCounts = { DIRECTED_3_CYCLE_CW: 0, DIRECTED_3_CYCLE_CCW: 0, ACYCLIC_DAG: 0 };

  const reserveVals = [1, 2, 3, 4, 5, 6]; // includes 1 < floor=2 opening breach
  const netVals = [-3, -2, -1, 0, 1, 2];

  for (const r0 of reserveVals) {
    for (const r1 of reserveVals) {
      for (const r2 of reserveVals) {
        const reserves = [r0, r1, r2];
        for (const b01 of netVals) {
          for (const b12 of netVals) {
            for (const b20 of netVals) {
              // Add non-zero mutual gross offsets so pairwise bilateral cancellation is exercised
              const o01 = statesChecked % 3;
              const o12 = (statesChecked >> 2) % 3;
              const o20 = (statesChecked >> 4) % 3;

              const matrix = [
                [0, (b01 > 0 ? b01 : 0) + o01, (b20 < 0 ? -b20 : 0) + o20],
                [(b01 < 0 ? -b01 : 0) + o01, 0, (b12 > 0 ? b12 : 0) + o12],
                [(b20 > 0 ? b20 : 0) + o20, (b12 < 0 ? -b12 : 0) + o12, 0],
              ];

              // Edition A: Bilateral Sequential (100% exhaustive permutation + credit check)
              const solA = solveThreeBankClosedForm(reserves, matrix, EDITION_A_RULES);
              const oraA = oracleSolveThreeBank(reserves, matrix, EDITION_A_RULES, {
                computeMinCredit: true,
                maxBudget: 24,
              });

              assert.equal(oraA.verdict, solA.verdict, `3-bank EdA verdict mismatch on state #${statesChecked}`);
              assert.equal(
                oraA.validOrderCount,
                solA.validOrderCount,
                `3-bank EdA validOrderCount mismatch on state #${statesChecked}`
              );
              assert.equal(
                oraA.minCreditCents,
                solA.minCreditCents,
                `3-bank EdA minCreditCents mismatch on state #${statesChecked}`
              );
              minCreditBruteChecked++;

              // Verify solver's optimal credit allocation actually clears in the independent oracle
              const boostedA = [
                r0 + solA.optimalCreditAllocationCents[0],
                r1 + solA.optimalCreditAllocationCents[1],
                r2 + solA.optimalCreditAllocationCents[2],
              ];
              const sumAllocA =
                solA.optimalCreditAllocationCents[0] +
                solA.optimalCreditAllocationCents[1] +
                solA.optimalCreditAllocationCents[2];
              assert.equal(sumAllocA, solA.minCreditCents);
              const verifyBoostA = oracleSolveThreeBank(boostedA, matrix, EDITION_A_RULES, {
                computeMinCredit: false,
              });
              assert.equal(verifyBoostA.verdict, 'SETTLED', `EdA optimal allocation failed oracle check #${statesChecked}`);

              // Edition B: Multilateral Simultaneous (100% exhaustive credit check)
              const solB = solveThreeBankClosedForm(reserves, matrix, EDITION_B_RULES);
              const oraB = oracleSolveThreeBank(reserves, matrix, EDITION_B_RULES, {
                computeMinCredit: true,
                maxBudget: 24,
              });
              assert.equal(oraB.verdict, solB.verdict, `3-bank EdB verdict mismatch on state #${statesChecked}`);
              assert.equal(oraB.minCreditCents, solB.minCreditCents, `3-bank EdB minCredit mismatch #${statesChecked}`);

              verdictCountsA[solA.verdict]++;
              verdictCountsB[solB.verdict]++;
              topologyCounts[solA.topology]++;
              if (solA.verdict !== solB.verdict) divergentStates++;
              bilateralChecks++;
              multilateralChecks++;
              statesChecked++;
            }
          }
        }
      }
    }
  }

  const elapsedMs = Math.round(performance.now() - startMs);
  assert.equal(statesChecked, 46_656);
  assert.equal(bilateralChecks, 46_656);
  assert.equal(multilateralChecks, 46_656);
  assert.equal(minCreditBruteChecked, 46_656);
  assert.ok(verdictCountsA.SETTLED > 0);
  assert.ok(verdictCountsA.BLOCKED_GRIDLOCK > 0);
  assert.ok(verdictCountsA.BLOCKED_SOLVENCY > 0);
  assert.equal(verdictCountsB.BLOCKED_GRIDLOCK, 0, 'Multilateral simultaneous mode never gridlocks');
  assert.ok(topologyCounts.DIRECTED_3_CYCLE_CW > 0);
  assert.ok(topologyCounts.DIRECTED_3_CYCLE_CCW > 0);
  assert.ok(topologyCounts.ACYCLIC_DAG > 0);
  assert.ok(divergentStates > 1_000, `Expected substantial dual-edition divergence, got ${divergentStates}`);
  assert.ok(elapsedMs < 30_000, `Suite A sanity budget exceeded: ${elapsedMs}ms`);
});

test('Combinatorial Suite B: 65,536 exhaustive 4-bank clearing ring states (24 permutations/state) vs brute-force oracle', () => {
  const startMs = performance.now();

  const ringRulesA = { ...EDITION_A_RULES, reserveFloorCents: 1 };
  const ringRulesB = { ...EDITION_B_RULES, reserveFloorCents: 1 };

  let statesChecked = 0;
  let exactCreditChecked = 0;
  let gridlockStates = 0;
  let divergentStates = 0;

  const vals = [0, 1, 2, 3]; // reserves include 0 < floor=1; legs include 0 (acyclic paths) and >0 (4-cycles)

  for (const r0 of vals) {
    for (const r1 of vals) {
      for (const r2 of vals) {
        for (const r3 of vals) {
          const reserves = [r0, r1, r2, r3];
          for (const a0 of vals) {
            for (const a1 of vals) {
              for (const a2 of vals) {
                for (const a3 of vals) {
                  const legs = [a0, a1, a2, a3];

                  const solA = solveRingClosedForm(reserves, legs, ringRulesA);
                  // 100% exhaustive 4-variable brute-force credit composition search on ALL 65,536 states
                  const oraA = oracleSolveRing(reserves, legs, ringRulesA, {
                    computeMinCredit: true,
                    maxBudget: 16,
                  });

                  assert.equal(oraA.verdict, solA.verdict, `4-bank EdA verdict mismatch #${statesChecked}`);
                  assert.equal(oraA.minCreditCents, solA.minCreditCents, `4-bank EdA minCredit mismatch #${statesChecked}`);
                  exactCreditChecked++;

                  // Verify solver's optimal allocation settles in the independent 24-permutation oracle
                  if (solA.minCreditCents > 0) {
                    const boosted = [
                      r0 + solA.optimalCreditAllocationCents[0],
                      r1 + solA.optimalCreditAllocationCents[1],
                      r2 + solA.optimalCreditAllocationCents[2],
                      r3 + solA.optimalCreditAllocationCents[3],
                    ];
                    const checkBoost = oracleSolveRing(boosted, legs, ringRulesA, { computeMinCredit: false });
                    assert.equal(checkBoost.verdict, 'SETTLED', `4-bank optimal allocation failed oracle #${statesChecked}`);
                  }

                  const solB = solveRingClosedForm(reserves, legs, ringRulesB);
                  const oraB = oracleSolveRing(reserves, legs, ringRulesB, {
                    computeMinCredit: true,
                    maxBudget: 16,
                  });
                  assert.equal(oraB.verdict, solB.verdict, `4-bank EdB verdict mismatch #${statesChecked}`);
                  assert.equal(oraB.minCreditCents, solB.minCreditCents, `4-bank EdB minCredit mismatch #${statesChecked}`);

                  if (solA.verdict === 'BLOCKED_GRIDLOCK') gridlockStates++;
                  if (solA.verdict !== solB.verdict) divergentStates++;
                  statesChecked++;
                }
              }
            }
          }
        }
      }
    }
  }

  const elapsedMs = Math.round(performance.now() - startMs);
  assert.equal(statesChecked, 65_536);
  assert.equal(exactCreditChecked, 65_536);
  assert.ok(gridlockStates > 500, `Expected >500 4-bank gridlock states, got ${gridlockStates}`);
  assert.ok(divergentStates > 1_000);
  assert.ok(elapsedMs < 30_000, `Suite B sanity budget exceeded: ${elapsedMs}ms`);
});

test('Combinatorial Suite C: 5-bank ring (120 permutations/state) closed-form vs brute-force oracle', () => {
  const rulesA = { ...EDITION_A_RULES, reserveFloorCents: 40 };
  const rulesB = { ...EDITION_B_RULES, reserveFloorCents: 40 };

  const cases = [
    // Pure 5-bank gridlock (0 of 120 orders survive; minimum credit = 5)
    { reserves: [75, 70, 68, 66, 65], legs: [40, 40, 40, 40, 40], expectedA: 'BLOCKED_GRIDLOCK', expectedCreditA: 5, expectedB: 'SETTLED' },
    // Single initiator bank 0 unlocks all 5 legs sequentially
    { reserves: [80, 60, 60, 60, 60], legs: [40, 40, 40, 40, 40], expectedA: 'SETTLED', expectedCreditA: 0, expectedB: 'SETTLED' },
    // Degenerate 5-bank ring with one zero leg -> acyclic path -> zero gridlock
    { reserves: [75, 70, 68, 66, 65], legs: [0, 30, 30, 30, 30], expectedA: 'SETTLED', expectedCreditA: 0, expectedB: 'SETTLED' },
    // True solvency deficit at bank 4
    { reserves: [80, 80, 80, 80, 45], legs: [10, 10, 10, 10, 20], expectedA: 'BLOCKED_SOLVENCY', expectedCreditA: 5, expectedB: 'BLOCKED_SOLVENCY' },
  ];

  for (const tc of cases) {
    const solA = solveRingClosedForm(tc.reserves, tc.legs, rulesA);
    const oraA = oracleSolveRing(tc.reserves, tc.legs, rulesA, { computeMinCredit: true, maxBudget: 15 });
    assert.equal(solA.verdict, tc.expectedA);
    assert.equal(solA.minCreditCents, tc.expectedCreditA);
    assert.equal(oraA.verdict, solA.verdict);
    assert.equal(oraA.minCreditCents, solA.minCreditCents);

    const solB = solveRingClosedForm(tc.reserves, tc.legs, rulesB);
    const oraB = oracleSolveRing(tc.reserves, tc.legs, rulesB, { computeMinCredit: true, maxBudget: 15 });
    assert.equal(solB.verdict, tc.expectedB);
    assert.equal(oraB.verdict, solB.verdict);
    assert.equal(oraB.minCreditCents, solB.minCreditCents);
  }
});

test('Repository batch fixtures match independent oracle under both pinned editions', async () => {
  const rulesA = { ...EDITION_A_RULES, reserveFloorCents: 40 };
  const rulesB = { ...EDITION_B_RULES, reserveFloorCents: 40 };
  const expected = [
    { file: 'flagship-ring.json', a: 'BLOCKED_GRIDLOCK', creditA: 10, b: 'SETTLED', creditB: 0 },
    { file: 'four-bank-ring.json', a: 'BLOCKED_GRIDLOCK', creditA: 12, b: 'SETTLED', creditB: 0 },
    { file: 'acyclic-dag.json', a: 'SETTLED', creditA: 0, b: 'SETTLED', creditB: 0 },
    { file: 'solvency-deficit.json', a: 'BLOCKED_SOLVENCY', creditA: 20, b: 'BLOCKED_SOLVENCY', creditB: 20 },
  ];

  for (const item of expected) {
    const batch = JSON.parse(await readFile(path.join(BATCHES_DIR, item.file), 'utf8'));
    const solA = evaluateBatch(batch, rulesA);
    const oraA = oracleEvaluateBatch(batch, rulesA, { computeMinCredit: true, maxBudget: 30 });
    assert.equal(solA.verdict, item.a);
    assert.equal(solA.minCreditCents, item.creditA);
    assert.equal(oraA.verdict, solA.verdict);
    assert.equal(oraA.minCreditCents, solA.minCreditCents);

    const solB = evaluateBatch(batch, rulesB);
    const oraB = oracleEvaluateBatch(batch, rulesB, { computeMinCredit: true, maxBudget: 30 });
    assert.equal(solB.verdict, item.b);
    assert.equal(solB.minCreditCents, item.creditB);
    assert.equal(oraB.verdict, solB.verdict);
    assert.equal(oraB.minCreditCents, solB.minCreditCents);
  }
});

test('Solver input validation rejects malformed, non-integer, negative-leg, self-payment, and ceiling-breaching batches', () => {
  const rules = { ...EDITION_A_RULES, reserveFloorCents: 40, maxSingleLegCents: 100 };
  const zeroMat = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];

  // Empty zero-leg clearing batch settles cleanly
  const emptyRes = solveThreeBankClosedForm([40, 40, 40], zeroMat, rules);
  assert.equal(emptyRes.verdict, 'SETTLED');
  assert.equal(emptyRes.validOrderCount, 1);
  assert.equal(emptyRes.minCreditCents, 0);

  // Floating point reserve rejected
  assert.throws(() => solveThreeBankClosedForm([40.5, 40, 40], zeroMat, rules), /safe integer/);
  // NaN leg rejected
  assert.throws(() => solveThreeBankClosedForm([40, 40, 40], [[0, Number.NaN, 0], [0, 0, 0], [0, 0, 0]], rules), /safe integer/);
  // Negative leg rejected
  assert.throws(() => solveThreeBankClosedForm([40, 40, 40], [[0, -1, 0], [0, 0, 0], [0, 0, 0]], rules), /non-negative/);
  // Self-payment diagonal rejected
  assert.throws(() => solveThreeBankClosedForm([40, 40, 40], [[5, 0, 0], [0, 0, 0], [0, 0, 0]], rules), /Self-payment/);
  // Leg exceeding rule ceiling rejected
  assert.throws(() => solveThreeBankClosedForm([40, 40, 40], [[0, 101, 0], [0, 0, 0], [0, 0, 0]], rules), /exceeds rule ceiling/);
  // Malformed chunk directives rejected
  assert.throws(() => parseRuleChunk(''), /non-empty/);
  assert.throws(() => parseRuleChunk('RULE_ID: x\nRULE_ID: y\nEDITION_ID: z'), /Duplicate directive/);
});

test('Adversarial redacted-receipt mutation & substitution attacks fail closed with ABSTAIN', async () => {
  const packBytes = await readFile(path.join(PROOF_DIR, 'edition-b.v5'));
  const baseBundle = JSON.parse(await readFile(path.join(PROOF_DIR, 'edition-b.receipt.json'), 'utf8'));
  const pins = JSON.parse(await readFile(path.join(PROOF_DIR, 'pins.json'), 'utf8'));
  const edBPin = { edition: 'edition-b', ...pins.editions['edition-b'] };
  const edAPin = { edition: 'edition-a', ...pins.editions['edition-a'] };

  // Baseline valid extraction succeeds
  const ok = extractRulesFromReceipt(baseBundle, packBytes, { expectedPin: edBPin });
  assert.equal(ok.ok, true);
  assert.equal(ok.rules.settlementMode, 'MULTILATERAL_SIMULTANEOUS');
  assert.equal(ok.rules.reserveFloorCents, 40);

  // 1. Expected edition pin mismatch
  const wrongPin = extractRulesFromReceipt(baseBundle, packBytes, { expectedPin: edAPin });
  assert.equal(wrongPin.ok, false);
  assert.equal(wrongPin.verdict, 'ABSTAIN');
  assert.equal(wrongPin.reason, 'PIN_EDITION_MISMATCH');

  // 2. Redacted receipt.query modified to a different question
  const badQuery = structuredClone(baseBundle);
  badQuery.receipt.query = 'unrelated treasury guidance';
  const r2 = extractRulesFromReceipt(badQuery, packBytes, { expectedPin: edBPin });
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'QUERY_MISMATCH');

  // 3. Redacted receipt.match downgraded from all to any
  const badMatch = structuredClone(baseBundle);
  badMatch.receipt.match = 'any';
  const r3 = extractRulesFromReceipt(badMatch, packBytes, { expectedPin: edBPin });
  assert.equal(r3.ok, false);
  assert.equal(r3.reason, 'MATCH_MODE_MISMATCH');

  // 4. Plan terms disagree with expected query
  const badPlan = structuredClone(baseBundle);
  badPlan.receipt.queryResult.plan.textQuery.terms = [{ text: 'clearing', phrase: false }];
  const r4 = extractRulesFromReceipt(badPlan, packBytes, { expectedPin: edBPin });
  assert.equal(r4.ok, false);
  assert.equal(r4.reason, 'PLAN_QUERY_MISMATCH');

  // 5. Truncated returned span [0, 0]
  const truncSpan = structuredClone(baseBundle);
  truncSpan.receipt.returned[0].end = 0;
  const r5 = extractRulesFromReceipt(truncSpan, packBytes, { expectedPin: edBPin });
  assert.equal(r5.ok, false);
  assert.equal(r5.reason, 'TRUNCATED_OBJECT_SPAN');

  // 6. Duplicate returned span
  const dupSpan = structuredClone(baseBundle);
  dupSpan.receipt.returned[1] = { ...dupSpan.receipt.returned[0] };
  const r6 = extractRulesFromReceipt(dupSpan, packBytes, { expectedPin: edBPin });
  assert.equal(r6.ok, false);
  assert.equal(r6.reason, 'DUPLICATE_RETURNED_SPAN');

  // 7. Authorization decision switched to deny
  const denied = structuredClone(baseBundle);
  denied.receipt.authorization.decision = 'deny';
  const r7 = extractRulesFromReceipt(denied, packBytes, { expectedPin: edBPin });
  assert.equal(r7.ok, false);
  assert.equal(r7.reason, 'RECEIPT_DECISION_NOT_ALLOW');

  // 8. Unauthorized objectId substituted into returned
  const fakeObj = structuredClone(baseBundle);
  fakeObj.receipt.returned[0].objectId = 'sha256-0000000000000000000000000000000000000000000000000000000000000000';
  const r8 = extractRulesFromReceipt(fakeObj, packBytes, { expectedPin: edBPin });
  assert.equal(r8.ok, false);
  assert.equal(r8.reason, 'UNAUTHORIZED_RETURNED_SPAN');

  // 9. Valid truncated receipt (limit=2) omits reserve-floor -> ABSTAIN
  const truncBundle = JSON.parse(await readFile(path.join(PROOF_DIR, 'edition-b-truncated.receipt.json'), 'utf8'));
  const r9 = extractRulesFromReceipt(truncBundle, packBytes, { expectedPin: edBPin, expectedQuery: CANONICAL_QUERY });
  assert.equal(r9.ok, false);
  assert.equal(r9.verdict, 'ABSTAIN');
  assert.equal(r9.reason, 'MISSING_REQUIRED_RULE');
  assert.deepEqual(r9.missingRules, ['reserve-floor']);
});

test('Host decision engine enforces dual-edition divergence and exit-code-1 abstentions via live CLI verify', async () => {
  const edA = await runHostDecision({
    receiptPath: path.join(PROOF_DIR, 'edition-a.receipt.json'),
    packPath: path.join(PROOF_DIR, 'edition-a.v5'),
    batchPath: path.join(BATCHES_DIR, 'flagship-ring.json'),
    expectedEdition: 'edition-a',
  });
  assert.equal(edA.exitCode, 0);
  assert.equal(edA.receiptVerified, true);
  assert.equal(edA.verdict, 'BLOCKED_GRIDLOCK');

  const edB = await runHostDecision({
    receiptPath: path.join(PROOF_DIR, 'edition-b.receipt.json'),
    packPath: path.join(PROOF_DIR, 'edition-b.v5'),
    batchPath: path.join(BATCHES_DIR, 'flagship-ring.json'),
    expectedEdition: 'edition-b',
  });
  assert.equal(edB.exitCode, 0);
  assert.equal(edB.receiptVerified, true);
  assert.equal(edB.verdict, 'SETTLED');

  const swap = await runHostDecision({
    receiptPath: path.join(PROOF_DIR, 'edition-a.receipt.json'),
    packPath: path.join(PROOF_DIR, 'edition-a.v5'),
    batchPath: path.join(BATCHES_DIR, 'flagship-ring.json'),
    expectedEdition: 'edition-b',
  });
  assert.equal(swap.exitCode, 1);
  assert.equal(swap.receiptVerified, true);
  assert.equal(swap.verdict, 'ABSTAIN');
  assert.equal(swap.reason, 'PIN_EDITION_MISMATCH');

  const incomplete = await runHostDecision({
    receiptPath: path.join(PROOF_DIR, 'edition-incomplete.receipt.json'),
    packPath: path.join(PROOF_DIR, 'edition-incomplete.v5'),
    batchPath: path.join(BATCHES_DIR, 'flagship-ring.json'),
    expectedEdition: 'edition-incomplete',
  });
  assert.equal(incomplete.exitCode, 1);
  assert.equal(incomplete.receiptVerified, true);
  assert.equal(incomplete.verdict, 'ABSTAIN');
  assert.equal(incomplete.reason, 'MISSING_REQUIRED_RULE');
  assert.deepEqual(incomplete.missingRules, ['reserve-floor']);
});

test('Full end-to-end Knolo V5 rebuild, live stdio MCP multi-mount, CLI verify/cite, swaps, and 1-byte tamper suite', async () => {
  const summary = await runVerify();
  assert.equal(summary.editionsVerified, 3);
  assert.equal(summary.receiptsVerified, 4);
  assert.equal(summary.crossPackRejected, 8);
  assert.equal(summary.tamperRejected, 3);
});
