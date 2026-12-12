/**
 * Completely independent brute-force reference oracle for clearinghouse settlement.
 *
 * Intentionally shares ZERO code, helper functions, or algebraic shortcuts with src/solver.mjs.
 * Verifies sequential settlement by literally simulating every permutation of surviving
 * bilateral legs step-by-step, and verifies minimum intraday credit by enumerating
 * integer credit compositions in strictly increasing total-budget order (C = 0, 1, 2, ...).
 */

const MAX_ORACLE_PERMUTATION_LEGS = 8;

function validateOracleRules(rules) {
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) {
    throw new Error('Oracle requires a rules object');
  }
  if (
    rules.settlementMode !== 'BILATERAL_SEQUENTIAL' &&
    rules.settlementMode !== 'MULTILATERAL_SIMULTANEOUS'
  ) {
    throw new Error(`Oracle unsupported settlementMode: ${String(rules.settlementMode)}`);
  }
  if (typeof rules.openingFloorRequired !== 'boolean') {
    throw new Error('Oracle requires boolean openingFloorRequired');
  }
  if (rules.settlementMode === 'BILATERAL_SEQUENTIAL' && !rules.openingFloorRequired) {
    throw new Error('Oracle rejects BILATERAL_SEQUENTIAL with openingFloorRequired=false');
  }
  if (!Number.isSafeInteger(rules.reserveFloorCents) || rules.reserveFloorCents < 0) {
    throw new Error(`Oracle invalid reserveFloorCents: ${String(rules.reserveFloorCents)}`);
  }
}

function simulateSinglePermutation(bal, initialBalances, legs, order, floor, requireOpeningFloor) {
  const n = initialBalances.length;
  for (let i = 0; i < n; i++) {
    const v = initialBalances[i];
    if (requireOpeningFloor && v < floor) {
      return false;
    }
    bal[i] = v;
  }
  for (let step = 0; step < order.length; step++) {
    const leg = legs[order[step]];
    bal[leg.from] -= leg.amountCents;
    bal[leg.to] += leg.amountCents;
    if (bal[leg.from] < floor || bal[leg.to] < floor) {
      return false;
    }
  }
  for (let i = 0; i < n; i++) {
    if (bal[i] < floor) return false;
  }
  return true;
}

function generatePermutations(k) {
  if (k === 0) return [[]];
  if (k > MAX_ORACLE_PERMUTATION_LEGS) {
    throw new Error(`Oracle permutation enumeration exceeds safe bound (k=${k} > ${MAX_ORACLE_PERMUTATION_LEGS})`);
  }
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
  const bal = new Array(balances.length);
  let validCount = 0;
  let witness = null;
  for (let p = 0; p < perms.length; p++) {
    if (simulateSinglePermutation(bal, balances, legs, perms[p], floor, requireOpeningFloor)) {
      validCount++;
      if (witness === null) witness = perms[p];
    }
  }
  return { totalPermutations: perms.length, validOrderCount: validCount, witness };
}

function multilateralClears(balances, legs, floor, requireOpeningFloor) {
  const n = balances.length;
  const bal = new Array(n);
  for (let i = 0; i < n; i++) {
    const v = balances[i];
    if (requireOpeningFloor && v < floor) return false;
    bal[i] = v;
  }
  for (let idx = 0; idx < legs.length; idx++) {
    const leg = legs[idx];
    bal[leg.from] -= leg.amountCents;
    bal[leg.to] += leg.amountCents;
  }
  for (let i = 0; i < n; i++) {
    if (bal[i] < floor) return false;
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
  const bal = new Array(reserves.length);

  const checkFeasible = isSequential
    ? (boosted) => {
        const perms = permutationsFor(legs.length);
        for (let p = 0; p < perms.length; p++) {
          if (simulateSinglePermutation(bal, boosted, legs, perms[p], F, reqOpen)) {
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

function bilateralLegsFromRing(ringLegs) {
  const n = ringLegs.length;
  const legs = [];
  if (n === 2) {
    const diff = ringLegs[0] - ringLegs[1];
    if (diff > 0) legs.push({ from: 0, to: 1, amountCents: diff });
    else if (diff < 0) legs.push({ from: 1, to: 0, amountCents: -diff });
    return legs;
  }
  for (let i = 0; i < n; i++) {
    if (ringLegs[i] > 0) {
      legs.push({ from: i, to: (i + 1) % n, amountCents: ringLegs[i] });
    }
  }
  return legs;
}

function classifyOutcome(reserves, legs, rules, options = {}) {
  validateOracleRules(rules);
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

/**
 * Independently verify whether a proposed credit allocation vector clears the batch
 * via greedy step-by-step leg release (O(k^2)) or simultaneous netting (O(N)), without
 * enumerating k! permutations. Used as a fast witness verifier for arbitrarily large N.
 */
export function oracleVerifyCreditAllocation(batch, rules, creditVector) {
  validateOracleRules(rules);
  const reserves = batch.reservesCents;
  if (!Array.isArray(creditVector) || creditVector.length !== reserves.length) {
    return { feasible: false, witnessOrder: null };
  }
  const boosted = reserves.map((r, i) => r + creditVector[i]);
  const legs =
    batch.kind === 'three-bank-matrix'
      ? pairwiseLegsFromMatrix(batch.matrixCents)
      : batch.kind === 'ring'
        ? bilateralLegsFromRing(batch.ringLegsCents)
        : null;
  if (!legs) {
    throw new Error(`Oracle unsupported batch kind: ${String(batch.kind)}`);
  }

  const F = rules.reserveFloorCents;
  const reqOpen = rules.openingFloorRequired;
  if (rules.settlementMode === 'MULTILATERAL_SIMULTANEOUS') {
    const ok = multilateralClears(boosted, legs, F, reqOpen);
    return { feasible: ok, witnessOrder: ok ? [] : null };
  }

  // Greedy simulation: repeatedly fire any unfired leg whose sender stays >= floor
  const bal = boosted.slice();
  for (let i = 0; i < bal.length; i++) {
    if (reqOpen && bal[i] < F) return { feasible: false, witnessOrder: null };
  }
  const fired = new Array(legs.length).fill(false);
  const order = [];
  for (let round = 0; round < legs.length; round++) {
    let progressed = false;
    for (let idx = 0; idx < legs.length; idx++) {
      if (fired[idx]) continue;
      const leg = legs[idx];
      if (bal[leg.from] - leg.amountCents >= F && bal[leg.to] + leg.amountCents >= F) {
        bal[leg.from] -= leg.amountCents;
        bal[leg.to] += leg.amountCents;
        fired[idx] = true;
        order.push(idx);
        progressed = true;
        break;
      }
    }
    if (!progressed) {
      return { feasible: false, witnessOrder: null };
    }
  }
  for (let i = 0; i < bal.length; i++) {
    if (bal[i] < F) return { feasible: false, witnessOrder: null };
  }
  return { feasible: true, witnessOrder: order };
}

export function oracleSolveThreeBank(reserves, matrix, rules, options = {}) {
  const legs = pairwiseLegsFromMatrix(matrix);
  return classifyOutcome(reserves, legs, rules, options);
}

export function oracleSolveRing(reserves, ringLegs, rules, options = {}) {
  const legs = bilateralLegsFromRing(ringLegs);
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
