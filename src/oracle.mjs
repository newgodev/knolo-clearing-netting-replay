/**
 * Completely independent brute-force reference oracle for clearinghouse settlement.
 *
 * Intentionally shares ZERO code, helper functions, or algebraic shortcuts with src/solver.mjs.
 * Verifies sequential settlement by literally simulating every permutation of surviving
 * bilateral legs step-by-step, and verifies minimum intraday credit by enumerating
 * integer credit compositions in strictly increasing total-budget order (C = 0, 1, 2, ...).
 */

const SCRATCH_BAL = [];

function simulateSinglePermutation(initialBalances, legs, order, floor, requireOpeningFloor) {
  const n = initialBalances.length;
  for (let i = 0; i < n; i++) {
    const v = initialBalances[i];
    if (requireOpeningFloor && v < floor) {
      return false;
    }
    SCRATCH_BAL[i] = v;
  }
  for (let step = 0; step < order.length; step++) {
    const leg = legs[order[step]];
    SCRATCH_BAL[leg.from] -= leg.amountCents;
    SCRATCH_BAL[leg.to] += leg.amountCents;
    if (SCRATCH_BAL[leg.from] < floor || SCRATCH_BAL[leg.to] < floor) {
      return false;
    }
  }
  for (let i = 0; i < n; i++) {
    if (SCRATCH_BAL[i] < floor) return false;
  }
  return true;
}

function generatePermutations(k) {
  if (k === 0) return [[]];
  const result = [];
  const used = new Array(k).fill(false);
  const current = new Array(k);

  function backtrack(depth) {
    if (depth === k) {
      result.push(current.slice());
      return;
    }
    for (let i = 0; i < k; i++) {
      if (used[i]) continue;
      used[i] = true;
      current[depth] = i;
      backtrack(depth + 1);
      used[i] = false;
    }
  }

  backtrack(0);
  return result;
}

const PERM_CACHE = new Map();
function permutationsFor(k) {
  let perms = PERM_CACHE.get(k);
  if (!perms) {
    perms = generatePermutations(k);
    PERM_CACHE.set(k, perms);
  }
  return perms;
}

function countValidSequentialOrders(balances, legs, floor, requireOpeningFloor) {
  const perms = permutationsFor(legs.length);
  let validCount = 0;
  let witness = null;
  for (let p = 0; p < perms.length; p++) {
    if (simulateSinglePermutation(balances, legs, perms[p], floor, requireOpeningFloor)) {
      validCount++;
      if (witness === null) witness = perms[p];
    }
  }
  return { totalPermutations: perms.length, validOrderCount: validCount, witness };
}

function multilateralClears(balances, legs, floor, requireOpeningFloor) {
  const n = balances.length;
  for (let i = 0; i < n; i++) {
    const v = balances[i];
    if (requireOpeningFloor && v < floor) return false;
    SCRATCH_BAL[i] = v;
  }
  for (let idx = 0; idx < legs.length; idx++) {
    const leg = legs[idx];
    SCRATCH_BAL[leg.from] -= leg.amountCents;
    SCRATCH_BAL[leg.to] += leg.amountCents;
  }
  for (let i = 0; i < n; i++) {
    if (SCRATCH_BAL[i] < floor) return false;
  }
  return true;
}

/**
 * Enumerate all non-negative integer credit vectors c[0..n-1] summing to totalBudget,
 * invoking predicate(boostedBalances, c). Stops on the first feasible vector.
 */
function findFeasibleCreditVectorForBudget(reserves, totalBudget, predicate) {
  const n = reserves.length;
  const credit = new Array(n).fill(0);
  const boosted = new Array(n);
  let found = null;

  function recurse(idx, remaining) {
    if (found !== null) return;
    if (idx === n - 1) {
      credit[idx] = remaining;
      for (let i = 0; i < n; i++) boosted[i] = reserves[i] + credit[i];
      if (predicate(boosted, credit)) {
        found = credit.slice();
      }
      return;
    }
    for (let v = 0; v <= remaining; v++) {
      credit[idx] = v;
      recurse(idx + 1, remaining - v);
      if (found !== null) return;
    }
  }

  recurse(0, totalBudget);
  return found;
}

function bruteForceFindMinCredit(reserves, legs, rules, maxBudget = 60) {
  const F = rules.reserveFloorCents;
  const reqOpen = rules.openingFloorRequired;
  const isSequential = rules.settlementMode === 'BILATERAL_SEQUENTIAL';

  const checkFeasible = isSequential
    ? (boosted) => {
        const perms = permutationsFor(legs.length);
        for (let p = 0; p < perms.length; p++) {
          if (simulateSinglePermutation(boosted, legs, perms[p], F, reqOpen)) {
            return true;
          }
        }
        return false;
      }
    : (boosted) => multilateralClears(boosted, legs, F, reqOpen);

  for (let budget = 0; budget <= maxBudget; budget++) {
    const vec = findFeasibleCreditVectorForBudget(reserves, budget, checkFeasible);
    if (vec !== null) {
      return { minCreditCents: budget, creditVector: vec };
    }
  }
  throw new Error(`Brute-force credit search exceeded maxBudget=${maxBudget}`);
}

function pairwiseLegsFromMatrix(matrix) {
  const n = matrix.length;
  const legs = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const diff = matrix[i][j] - matrix[j][i];
      if (diff > 0) {
        legs.push({ from: i, to: j, amountCents: diff });
      } else if (diff < 0) {
        legs.push({ from: j, to: i, amountCents: -diff });
      }
    }
  }
  return legs;
}

function grossLegsFromRing(ringLegs) {
  const n = ringLegs.length;
  const legs = [];
  for (let i = 0; i < n; i++) {
    if (ringLegs[i] > 0) {
      legs.push({ from: i, to: (i + 1) % n, amountCents: ringLegs[i] });
    }
  }
  return legs;
}

function classifyOutcome(reserves, legs, rules, options = {}) {
  const { computeMinCredit = true, maxBudget = 60 } = options;
  const F = rules.reserveFloorCents;
  const reqOpen = rules.openingFloorRequired;

  const multilateralOk = multilateralClears(reserves, legs, F, reqOpen);
  if (rules.settlementMode === 'MULTILATERAL_SIMULTANEOUS') {
    const verdict = multilateralOk ? 'SETTLED' : 'BLOCKED_SOLVENCY';
    const credit = computeMinCredit
      ? bruteForceFindMinCredit(reserves, legs, rules, maxBudget)
      : null;
    return {
      verdict,
      totalPermutations: 1,
      validOrderCount: multilateralOk ? 1 : 0,
      witnessOrder: multilateralOk ? [] : null,
      minCreditCents: credit ? credit.minCreditCents : null,
      creditVector: credit ? credit.creditVector : null,
    };
  }

  // BILATERAL_SEQUENTIAL
  const seq = countValidSequentialOrders(reserves, legs, F, reqOpen);
  let verdict;
  if (!multilateralOk) {
    verdict = 'BLOCKED_SOLVENCY';
  } else if (seq.validOrderCount === 0) {
    verdict = 'BLOCKED_GRIDLOCK';
  } else {
    verdict = 'SETTLED';
  }

  const credit = computeMinCredit
    ? bruteForceFindMinCredit(reserves, legs, rules, maxBudget)
    : null;

  return {
    verdict,
    totalPermutations: seq.totalPermutations,
    validOrderCount: seq.validOrderCount,
    witnessOrder: seq.witness,
    minCreditCents: credit ? credit.minCreditCents : null,
    creditVector: credit ? credit.creditVector : null,
  };
}

export function oracleSolveThreeBank(reserves, matrix, rules, options = {}) {
  const legs = pairwiseLegsFromMatrix(matrix);
  return classifyOutcome(reserves, legs, rules, options);
}

export function oracleSolveRing(reserves, ringLegs, rules, options = {}) {
  const legs = grossLegsFromRing(ringLegs);
  return classifyOutcome(reserves, legs, rules, options);
}

export function oracleEvaluateBatch(batch, rules, options = {}) {
  if (batch.kind === 'three-bank-matrix') {
    return oracleSolveThreeBank(batch.reservesCents, batch.matrixCents, rules, options);
  }
  if (batch.kind === 'ring') {
    return oracleSolveRing(batch.reservesCents, batch.ringLegsCents, rules, options);
  }
  throw new Error(`Oracle unsupported batch kind: ${String(batch.kind)}`);
}
