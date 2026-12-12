import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runHostDecision } from './host.mjs';
import { runVerify } from './replay.mjs';
import { runNode } from './src/knolo-harness.mjs';
import {
  oracleEvaluateBatch,
  oracleSolveRing,
  oracleSolveThreeBank,
  oracleVerifyCreditAllocation,
} from './src/oracle.mjs';
import { CANONICAL_QUERY, extractRulesFromReceipt, parseRuleChunk } from './src/rules.mjs';
import { evaluateBatch, solveRingClosedForm, solveThreeBankClosedForm } from './src/solver.mjs';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROOF_DIR = path.join(ROOT_DIR, 'proof');
const BATCHES_DIR = path.join(ROOT_DIR, 'batches');
const HOST_SCRIPT = path.join(ROOT_DIR, 'host.mjs');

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
              if (solB.minCreditCents > 0) {
                const boostedB = [
                  r0 + solB.optimalCreditAllocationCents[0],
                  r1 + solB.optimalCreditAllocationCents[1],
                  r2 + solB.optimalCreditAllocationCents[2],
                ];
                const verifyBoostB = oracleSolveThreeBank(boostedB, matrix, EDITION_B_RULES, {
                  computeMinCredit: false,
                });
                assert.equal(verifyBoostB.verdict, 'SETTLED', `EdB optimal allocation failed oracle check #${statesChecked}`);
              }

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

test('Combinatorial Suite D: 1,296 exhaustive 2-bank pairwise bilateral netting states never falsely gridlock', () => {
  const rulesA = { ...EDITION_A_RULES, reserveFloorCents: 2 };
  const rulesB = { ...EDITION_B_RULES, reserveFloorCents: 2 };

  // Direct mutual pair [100, 100] with gross [80, 80] must offset bilaterally to 0 legs (SETTLED, 0c)
  const symmetric = solveRingClosedForm([100, 100], [80, 80], { ...EDITION_A_RULES, reserveFloorCents: 40 });
  assert.equal(symmetric.verdict, 'SETTLED');
  assert.equal(symmetric.topology, 'ACYCLIC_PATHS');
  assert.equal(symmetric.bilateralLegs.length, 0);
  assert.equal(symmetric.minCreditCents, 0);

  const asymmetric = solveRingClosedForm([100, 100], [80, 50], { ...EDITION_A_RULES, reserveFloorCents: 40 });
  assert.equal(asymmetric.verdict, 'SETTLED');
  assert.deepEqual(asymmetric.bilateralLegs, [{ from: 0, to: 1, amountCents: 30 }]);
  assert.equal(asymmetric.minCreditCents, 0);

  let statesChecked = 0;
  const reserveVals = [1, 2, 3, 4, 5, 6];
  const legVals = [0, 1, 2, 3, 4, 5];

  for (const r0 of reserveVals) {
    for (const r1 of reserveVals) {
      for (const l0 of legVals) {
        for (const l1 of legVals) {
          const reserves = [r0, r1];
          const legs = [l0, l1];
          const solA = solveRingClosedForm(reserves, legs, rulesA);
          const oraA = oracleSolveRing(reserves, legs, rulesA, { computeMinCredit: true, maxBudget: 12 });
          assert.notEqual(solA.verdict, 'BLOCKED_GRIDLOCK', `2-bank pair must never gridlock (#${statesChecked})`);
          assert.ok(solA.bilateralLegs.length <= 1);
          assert.equal(oraA.verdict, solA.verdict);
          assert.equal(oraA.minCreditCents, solA.minCreditCents);

          const solB = solveRingClosedForm(reserves, legs, rulesB);
          const oraB = oracleSolveRing(reserves, legs, rulesB, { computeMinCredit: true, maxBudget: 12 });
          assert.equal(oraB.verdict, solB.verdict);
          assert.equal(oraB.minCreditCents, solB.minCreditCents);
          statesChecked++;
        }
      }
    }
  }
  assert.equal(statesChecked, 1_296);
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

test('Solver & oracle reject invalid rule combinations, safe-integer overflow, malformed batches, and handle negative opening overdrafts', () => {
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

  // BILATERAL_SEQUENTIAL with openingFloorRequired=false must fail closed in BOTH solver and oracle
  const badSeqRules = { ...rules, openingFloorRequired: false };
  assert.throws(
    () => solveThreeBankClosedForm([30, 100, 100], [[0, 0, 0], [5, 0, 0], [5, 0, 0]], badSeqRules),
    /openingFloorRequired=true/
  );
  assert.throws(
    () => oracleSolveThreeBank([30, 100, 100], [[0, 0, 0], [5, 0, 0], [5, 0, 0]], badSeqRules),
    /openingFloorRequired=false/
  );

  // Negative opening reserve (intraday overdraft): Edition B cures via inflow; Edition A requires opening credit
  const overdraftMat = [
    [0, 0, 0],
    [50, 0, 0],
    [0, 0, 0],
  ];
  const rulesA40 = { ...EDITION_A_RULES, reserveFloorCents: 40 };
  const rulesB40 = { ...EDITION_B_RULES, reserveFloorCents: 40 };
  const ovA = solveThreeBankClosedForm([-10, 100, 100], overdraftMat, rulesA40);
  const ovOraA = oracleSolveThreeBank([-10, 100, 100], overdraftMat, rulesA40, { computeMinCredit: true, maxBudget: 55 });
  assert.equal(ovA.verdict, 'BLOCKED_SOLVENCY');
  assert.equal(ovA.minCreditCents, 50);
  assert.equal(ovOraA.verdict, ovA.verdict);
  assert.equal(ovOraA.minCreditCents, ovA.minCreditCents);

  const ovB = solveThreeBankClosedForm([-10, 100, 100], overdraftMat, rulesB40);
  const ovOraB = oracleSolveThreeBank([-10, 100, 100], overdraftMat, rulesB40, { computeMinCredit: true, maxBudget: 10 });
  assert.equal(ovB.verdict, 'SETTLED');
  assert.equal(ovB.minCreditCents, 0);
  assert.equal(ovOraB.verdict, ovB.verdict);
  assert.equal(ovOraB.minCreditCents, ovB.minCreditCents);

  // Safe integer overflow rejected explicitly (never misreported as cash conservation failure)
  assert.throws(
    () =>
      solveThreeBankClosedForm(
        [Number.MAX_SAFE_INTEGER, 100, 100],
        [[0, 0, 0], [10, 0, 0], [0, 0, 0]],
        { ...EDITION_A_RULES, reserveFloorCents: 40, maxSingleLegCents: Number.MAX_SAFE_INTEGER }
      ),
    /Safe integer overflow/
  );
  assert.throws(
    () =>
      solveRingClosedForm(
        [Number.MAX_SAFE_INTEGER - 2, 10, 0],
        [0, 0, 6],
        { ...EDITION_A_RULES, reserveFloorCents: 40, maxSingleLegCents: Number.MAX_SAFE_INTEGER }
      ),
    /Safe integer overflow/
  );

  // Missing reservesCents and mismatched members array rejected cleanly (no raw TypeError)
  assert.throws(() => evaluateBatch({ kind: 'ring' }, rules), /N >= 2/);
  assert.throws(
    () => evaluateBatch({ kind: 'ring', members: ['ONLY_ONE'], reservesCents: [100, 100, 100], ringLegsCents: [10, 10, 10] }, rules),
    /batch\.members must be an array of length 3/
  );
  assert.throws(
    () => evaluateBatch({ kind: 'ring', members: ['A', 'A', 'B'], reservesCents: [100, 100, 100], ringLegsCents: [10, 10, 10] }, rules),
    /Duplicate member/
  );

  // Floating point reserve, NaN leg, negative leg, self-payment, ceiling breach, zero ceiling
  assert.throws(() => solveThreeBankClosedForm([40.5, 40, 40], zeroMat, rules), /safe integer/);
  assert.throws(() => solveThreeBankClosedForm([40, 40, 40], [[0, Number.NaN, 0], [0, 0, 0], [0, 0, 0]], rules), /safe integer/);
  assert.throws(() => solveThreeBankClosedForm([40, 40, 40], [[0, -1, 0], [0, 0, 0], [0, 0, 0]], rules), /non-negative/);
  assert.throws(() => solveThreeBankClosedForm([40, 40, 40], [[5, 0, 0], [0, 0, 0], [0, 0, 0]], rules), /Self-payment/);
  assert.throws(() => solveThreeBankClosedForm([40, 40, 40], [[0, 101, 0], [0, 0, 0], [0, 0, 0]], rules), /exceeds rule ceiling/);
  assert.throws(() => solveThreeBankClosedForm([40, 40, 40], zeroMat, { ...rules, maxSingleLegCents: 0 }), /strictly positive/);

  // Malformed chunk directives (empty chunk, empty directive value, duplicate directive)
  assert.throws(() => parseRuleChunk(''), /non-empty/);
  assert.throws(() => parseRuleChunk('RULE_ID: settlement-mode\nEDITION_ID: x\nRESERVE_FLOOR_CENTS:   '), /Empty value for directive/);
  assert.throws(() => parseRuleChunk('RULE_ID: x\nRULE_ID: y\nEDITION_ID: z'), /Duplicate directive/);

  // Large ring witness verifier handles N=10 without factorial OOM
  const tenRing = {
    batchId: 'TEN-BANK-RING',
    kind: 'ring',
    reservesCents: new Array(10).fill(100),
    ringLegsCents: new Array(10).fill(70),
  };
  const sol10 = evaluateBatch(tenRing, rulesA40);
  assert.equal(sol10.verdict, 'BLOCKED_GRIDLOCK');
  assert.equal(sol10.minCreditCents, 10);
  const witness10 = oracleVerifyCreditAllocation(tenRing, rulesA40, sol10.optimalCreditAllocationCents);
  assert.equal(witness10.feasible, true);
  assert.equal(witness10.witnessOrder.length, 10);
});

test('Adversarial redacted-receipt mutation, forgery & substitution attacks fail closed with ABSTAIN', async () => {
  const packBytes = await readFile(path.join(PROOF_DIR, 'edition-b.v5'));
  const baseBundle = JSON.parse(await readFile(path.join(PROOF_DIR, 'edition-b.receipt.json'), 'utf8'));
  const pins = JSON.parse(await readFile(path.join(PROOF_DIR, 'pins.json'), 'utf8'));
  const edBPin = { edition: 'edition-b', ...pins.editions['edition-b'] };
  const edAPin = { edition: 'edition-a', ...pins.editions['edition-a'] };

  // Baseline valid extraction succeeds WITH full in-process cryptographic bundle replay
  const ok = extractRulesFromReceipt(baseBundle, packBytes, { expectedPin: edBPin });
  assert.equal(ok.ok, true);
  assert.equal(ok.rules.settlementMode, 'MULTILATERAL_SIMULTANEOUS');
  assert.equal(ok.rules.reserveFloorCents, 40);

  // 1. Expected edition pin mismatch
  const wrongPin = extractRulesFromReceipt(baseBundle, packBytes, { expectedPin: edAPin });
  assert.equal(wrongPin.ok, false);
  assert.equal(wrongPin.verdict, 'ABSTAIN');
  assert.equal(wrongPin.reason, 'PIN_EDITION_MISMATCH');

  // 2. Malformed expectedPin fails closed without throwing
  const badPinObj = extractRulesFromReceipt(baseBundle, packBytes, { expectedPin: { edition: 'broken' } });
  assert.equal(badPinObj.ok, false);
  assert.equal(badPinObj.reason, 'INVALID_EXPECTED_PIN');

  // 3. Redacted receipt.query modified to a different question (passes crypto verify, caught by semantic check)
  const badQuery = structuredClone(baseBundle);
  badQuery.receipt.query = 'unrelated treasury guidance';
  const r3 = extractRulesFromReceipt(badQuery, packBytes, { expectedPin: edBPin });
  assert.equal(r3.ok, false);
  assert.equal(r3.reason, 'QUERY_MISMATCH');

  // 4. Redacted receipt.match downgraded from all to any (passes crypto verify, caught by semantic check)
  const badMatch = structuredClone(baseBundle);
  badMatch.receipt.match = 'any';
  const r4 = extractRulesFromReceipt(badMatch, packBytes, { expectedPin: edBPin });
  assert.equal(r4.ok, false);
  assert.equal(r4.reason, 'MATCH_MODE_MISMATCH');

  // 5. Truncated returned span [0, 0] (passes crypto verify, caught by full-chunk byte-span check)
  const truncSpan = structuredClone(baseBundle);
  truncSpan.receipt.returned[0].end = 0;
  const r5 = extractRulesFromReceipt(truncSpan, packBytes, { expectedPin: edBPin });
  assert.equal(r5.ok, false);
  assert.equal(r5.reason, 'TRUNCATED_OBJECT_SPAN');

  // 6. Duplicate returned span (passes crypto verify, caught by deduplication check)
  const dupSpan = structuredClone(baseBundle);
  dupSpan.receipt.returned[1] = { ...dupSpan.receipt.returned[0] };
  const r6 = extractRulesFromReceipt(dupSpan, packBytes, { expectedPin: edBPin });
  assert.equal(r6.ok, false);
  assert.equal(r6.reason, 'DUPLICATE_RETURNED_SPAN');

  // 7. Forged planRoot / resultRoot / authorization caught immediately by in-process crypto verify
  const badPlan = structuredClone(baseBundle);
  badPlan.receipt.queryResult.plan.textQuery.terms = [{ text: 'clearing', phrase: false }];
  const r7Crypto = extractRulesFromReceipt(badPlan, packBytes, { expectedPin: edBPin });
  assert.equal(r7Crypto.ok, false);
  assert.equal(r7Crypto.reason, 'CRYPTO_BUNDLE_VERIFY_FAILED');
  // Defense-in-depth semantic check also rejects even when verifyBundle=false
  const r7Semantic = extractRulesFromReceipt(badPlan, packBytes, { expectedPin: edBPin, verifyBundle: false });
  assert.equal(r7Semantic.ok, false);
  assert.equal(r7Semantic.reason, 'PLAN_QUERY_MISMATCH');

  // 8. Non-empty plan.filters rejected (defense-in-depth + crypto)
  const withFilters = structuredClone(baseBundle);
  withFilters.receipt.queryResult.plan.filters = [{ field: 'scope', op: 'eq', value: 'files' }];
  assert.equal(extractRulesFromReceipt(withFilters, packBytes, { expectedPin: edBPin }).reason, 'CRYPTO_BUNDLE_VERIFY_FAILED');
  assert.equal(extractRulesFromReceipt(withFilters, packBytes, { expectedPin: edBPin, verifyBundle: false }).reason, 'PLAN_FILTER_UNSUPPORTED');

  // 9. Phrase term flag mutated rejected
  const withPhrase = structuredClone(baseBundle);
  withPhrase.receipt.queryResult.plan.textQuery.terms[0].phrase = true;
  assert.equal(extractRulesFromReceipt(withPhrase, packBytes, { expectedPin: edBPin }).reason, 'CRYPTO_BUNDLE_VERIFY_FAILED');
  assert.equal(extractRulesFromReceipt(withPhrase, packBytes, { expectedPin: edBPin, verifyBundle: false }).reason, 'PLAN_QUERY_MISMATCH');

  // 10. Non-empty deniedHits rejected
  const withDenied = structuredClone(baseBundle);
  withDenied.receipt.authorization.deniedHits = [{ objectId: 'sha256-' + '1'.repeat(64), kind: 'chunk' }];
  assert.equal(extractRulesFromReceipt(withDenied, packBytes, { expectedPin: edBPin }).reason, 'CRYPTO_BUNDLE_VERIFY_FAILED');
  assert.equal(extractRulesFromReceipt(withDenied, packBytes, { expectedPin: edBPin, verifyBundle: false }).reason, 'POLICY_DENIED_HITS');

  // 11. Inner receipt byteSha256 mismatch rejected
  const badInner = structuredClone(baseBundle);
  badInner.receipt.byteSha256 = '0'.repeat(64);
  assert.equal(extractRulesFromReceipt(badInner, packBytes, { expectedPin: edBPin }).reason, 'CRYPTO_BUNDLE_VERIFY_FAILED');
  assert.equal(extractRulesFromReceipt(badInner, packBytes, { expectedPin: edBPin, verifyBundle: false }).reason, 'RECEIPT_INNER_PIN_MISMATCH');

  // 12. Authorization decision switched to deny
  const denied = structuredClone(baseBundle);
  denied.receipt.authorization.decision = 'deny';
  assert.equal(extractRulesFromReceipt(denied, packBytes, { expectedPin: edBPin }).reason, 'CRYPTO_BUNDLE_VERIFY_FAILED');
  assert.equal(extractRulesFromReceipt(denied, packBytes, { expectedPin: edBPin, verifyBundle: false }).reason, 'RECEIPT_DECISION_NOT_ALLOW');

  // 13. Unauthorized objectId substituted into returned
  const fakeObj = structuredClone(baseBundle);
  fakeObj.receipt.returned[0].objectId = 'sha256-' + '0'.repeat(64);
  assert.equal(extractRulesFromReceipt(fakeObj, packBytes, { expectedPin: edBPin }).reason, 'CRYPTO_BUNDLE_VERIFY_FAILED');
  assert.equal(extractRulesFromReceipt(fakeObj, packBytes, { expectedPin: edBPin, verifyBundle: false }).reason, 'UNAUTHORIZED_RETURNED_SPAN');

  // 14. Valid truncated receipt (limit=2) passes crypto verify yet omits reserve-floor -> ABSTAIN
  const truncBundle = JSON.parse(await readFile(path.join(PROOF_DIR, 'edition-b-truncated.receipt.json'), 'utf8'));
  const r14 = extractRulesFromReceipt(truncBundle, packBytes, { expectedPin: edBPin, expectedQuery: CANONICAL_QUERY });
  assert.equal(r14.ok, false);
  assert.equal(r14.verdict, 'ABSTAIN');
  assert.equal(r14.reason, 'MISSING_REQUIRED_RULE');
  assert.deepEqual(r14.missingRules, ['reserve-floor']);
});

test('Host decision engine enforces divergence, exit-1 abstentions, malformed-batch fail-closed, and large-ring oracle bounds', async () => {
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

  // Malformed batch returns structured ABSTAIN with receiptVerified=true (never throws or lies)
  const badBatch = await runHostDecision({
    receiptPath: path.join(PROOF_DIR, 'edition-a.receipt.json'),
    packPath: path.join(PROOF_DIR, 'edition-a.v5'),
    batchPath: path.join(ROOT_DIR, 'README.md'),
    expectedEdition: 'edition-a',
  });
  assert.equal(badBatch.exitCode, 1);
  assert.equal(badBatch.receiptVerified, true);
  assert.equal(badBatch.verdict, 'ABSTAIN');
  assert.equal(badBatch.reason, 'INVALID_BATCH');

  // Missing CLI flag values fail cleanly with descriptive HOST_CLI_ERROR
  const missingVal = await runNode(HOST_SCRIPT, ['--receipt']);
  assert.equal(missingVal.code, 1);
  const missingJson = JSON.parse(missingVal.stderr);
  assert.equal(missingJson.reason, 'HOST_CLI_ERROR');
  assert.match(missingJson.detail, /Missing value for --receipt/);

  const flagAsVal = await runNode(HOST_SCRIPT, [
    '--expected-edition',
    '--receipt',
    path.join(PROOF_DIR, 'edition-a.receipt.json'),
    '--pack',
    path.join(PROOF_DIR, 'edition-a.v5'),
  ]);
  assert.equal(flagAsVal.code, 1);
  assert.match(JSON.parse(flagAsVal.stderr).detail, /Missing value for --expected-edition/);

  // Large N=10 ring & high-budget N=5 ring execute in <1s without factorial OOM or composition hang
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'knolo-host-edge-'));
  try {
    const tenRingPath = path.join(tmpDir, 'ten-ring.json');
    await writeFile(
      tenRingPath,
      JSON.stringify({
        batchId: 'CUSTOM-10-BANK-RING',
        kind: 'ring',
        reservesCents: new Array(10).fill(100),
        ringLegsCents: new Array(10).fill(70),
      }),
      'utf8'
    );
    const t0 = performance.now();
    const res10 = await runHostDecision({
      receiptPath: path.join(PROOF_DIR, 'edition-a.receipt.json'),
      packPath: path.join(PROOF_DIR, 'edition-a.v5'),
      batchPath: tenRingPath,
      expectedEdition: 'edition-a',
    });
    assert.equal(res10.exitCode, 0);
    assert.equal(res10.verdict, 'BLOCKED_GRIDLOCK');
    assert.equal(res10.evaluation.minCreditCents, 10);
    assert.equal(res10.oracleAgreement.allocationWitnessVerified, true);
    assert.equal(res10.oracleAgreement.checked, false);
    assert.ok(performance.now() - t0 < 10_000);

    const highBudgetFivePath = path.join(tmpDir, 'five-high-budget.json');
    await writeFile(
      highBudgetFivePath,
      JSON.stringify({
        batchId: 'CUSTOM-5-BANK-HIGH-CREDIT',
        kind: 'ring',
        reservesCents: [50, 50, 50, 50, 50],
        ringLegsCents: [60, 60, 60, 60, 60],
      }),
      'utf8'
    );
    const t1 = performance.now();
    const res5 = await runHostDecision({
      receiptPath: path.join(PROOF_DIR, 'edition-a.receipt.json'),
      packPath: path.join(PROOF_DIR, 'edition-a.v5'),
      batchPath: highBudgetFivePath,
      expectedEdition: 'edition-a',
    });
    assert.equal(res5.exitCode, 0);
    assert.equal(res5.verdict, 'BLOCKED_GRIDLOCK');
    assert.equal(res5.evaluation.minCreditCents, 50);
    assert.equal(res5.oracleAgreement.checked, true);
    assert.equal(res5.oracleAgreement.minCreditChecked, false);
    assert.equal(res5.oracleAgreement.allocationWitnessVerified, true);
    assert.ok(performance.now() - t1 < 10_000);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Full end-to-end Knolo V5 rebuild, live stdio MCP multi-mount, CLI verify/cite, swaps, and 1-byte tamper suite', async () => {
  const summary = await runVerify();
  assert.equal(summary.editionsVerified, 3);
  assert.equal(summary.receiptsVerified, 4);
  assert.equal(summary.crossPackRejected, 8);
  assert.equal(summary.tamperRejected, 3);
  assert.equal(summary.receiptTamperRejected, 1);
});
