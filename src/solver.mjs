/**
 * Closed-form algebraic and graph-theoretic clearinghouse settlement solver.
 *
 * All calculations use exact safe integers (cents) with zero floating-point arithmetic
 * and explicit safe-integer overflow checks on every intermediate sum and difference.
 * Shares no implementation logic with src/oracle.mjs.
 */

function assertSafeInt(value, label) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error(`${label} must be a safe integer, got ${String(value)}`);
  }
  return value;
}

function assertNonNegSafeInt(value, label, maxValue = Number.MAX_SAFE_INTEGER) {
  assertSafeInt(value, label);
  if (value < 0) {
    throw new Error(`${label} must be non-negative, got ${value}`);
  }
  if (value > maxValue) {
    throw new Error(`${label} (${value}) exceeds rule ceiling ${maxValue}`);
  }
  return value;
}

function safeAdd(a, b, label) {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) {
    throw new Error(`Safe integer overflow in ${label}`);
  }
  return sum;
}

function safeSub(a, b, label) {
  const diff = a - b;
  if (!Number.isSafeInteger(diff)) {
    throw new Error(`Safe integer overflow in ${label}`);
  }
  return diff;
}

function validateRules(rules) {
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) {
    throw new Error('Rules object is required');
  }
  if (
    rules.settlementMode !== 'BILATERAL_SEQUENTIAL' &&
    rules.settlementMode !== 'MULTILATERAL_SIMULTANEOUS'
  ) {
    throw new Error(`Unknown settlementMode: ${String(rules.settlementMode)}`);
  }
  if (typeof rules.openingFloorRequired !== 'boolean') {
    throw new Error('rules.openingFloorRequired must be boolean');
  }
  if (rules.settlementMode === 'BILATERAL_SEQUENTIAL' && !rules.openingFloorRequired) {
    throw new Error('BILATERAL_SEQUENTIAL requires openingFloorRequired=true');
  }
  assertNonNegSafeInt(rules.reserveFloorCents, 'rules.reserveFloorCents');
  if (rules.maxSingleLegCents !== undefined) {
    assertNonNegSafeInt(rules.maxSingleLegCents, 'rules.maxSingleLegCents');
    if (rules.maxSingleLegCents <= 0) {
      throw new Error('rules.maxSingleLegCents must be strictly positive');
    }
  }
}

function validateMembers(members, expectedLength) {
  if (members === undefined) {
    return Array.from({ length: expectedLength }, (_, idx) => `M${idx}`);
  }
  if (!Array.isArray(members) || members.length !== expectedLength) {
    throw new Error(`batch.members must be an array of length ${expectedLength}`);
  }
  const seen = new Set();
  for (let i = 0; i < expectedLength; i++) {
    const name = members[i];
    if (typeof name !== 'string' || name.trim().length === 0) {
      throw new Error(`batch.members[${i}] must be a non-empty string`);
    }
    if (seen.has(name)) {
      throw new Error(`Duplicate member identifier "${name}" in batch.members`);
    }
    seen.add(name);
  }
  return members.slice();
}

/**
 * Closed-form solver for a general 3-bank, 6-leg bilateral clearing matrix.
 *
 * Pairwise bilateral netting on 3 vertices produces an oriented triangle whose
 * topology is exhaustively either:
 *   1. Acyclic (0, 1, 2, or 3 edges forming a DAG / transitive tournament), where
 *      sequential release never deadlocks once opening and post-netting floors hold; or
 *   2. A directed 3-cycle (clockwise or counter-clockwise), where sequential release
 *      succeeds iff all opening and post-netting floors hold AND at least one vertex k
 *      satisfies (reserves[k] - floor) >= outCycle[k].
 *      Moreover, the exact count of valid sequential permutations of the 3 net legs is
 *      s * (s + 1) / 2, where s is the number of cycle members able to initiate first.
 */
export function solveThreeBankClosedForm(reserves, matrix, rules) {
  validateRules(rules);
  if (!Array.isArray(reserves) || reserves.length !== 3) {
    throw new Error('Three-bank solver requires exactly 3 reserves');
  }
  if (!Array.isArray(matrix) || matrix.length !== 3) {
    throw new Error('Three-bank solver requires a 3x3 payment matrix');
  }
  const maxLeg = rules.maxSingleLegCents ?? Number.MAX_SAFE_INTEGER;
  for (let i = 0; i < 3; i++) {
    assertSafeInt(reserves[i], `reserves[${i}]`);
    if (!Array.isArray(matrix[i]) || matrix[i].length !== 3) {
      throw new Error(`matrix[${i}] must have length 3`);
    }
    for (let j = 0; j < 3; j++) {
      assertNonNegSafeInt(matrix[i][j], `matrix[${i}][${j}]`, maxLeg);
    }
    if (matrix[i][i] !== 0) {
      throw new Error(`Self-payment matrix[${i}][${i}] must be 0`);
    }
  }

  const F = rules.reserveFloorCents;
  const in0 = safeAdd(matrix[1][0], matrix[2][0], 'inflow[0]');
  const out0 = safeAdd(matrix[0][1], matrix[0][2], 'outflow[0]');
  const in1 = safeAdd(matrix[0][1], matrix[2][1], 'inflow[1]');
  const out1 = safeAdd(matrix[1][0], matrix[1][2], 'outflow[1]');
  const in2 = safeAdd(matrix[0][2], matrix[1][2], 'inflow[2]');
  const out2 = safeAdd(matrix[2][0], matrix[2][1], 'outflow[2]');

  const netDelta = [
    safeSub(in0, out0, 'netDelta[0]'),
    safeSub(in1, out1, 'netDelta[1]'),
    safeSub(in2, out2, 'netDelta[2]'),
  ];
  const postReserves = [
    safeAdd(reserves[0], netDelta[0], 'postReserves[0]'),
    safeAdd(reserves[1], netDelta[1], 'postReserves[1]'),
    safeAdd(reserves[2], netDelta[2], 'postReserves[2]'),
  ];

  const totalBefore = safeAdd(safeAdd(reserves[0], reserves[1], 'totalBefore'), reserves[2], 'totalBefore');
  const totalAfter = safeAdd(safeAdd(postReserves[0], postReserves[1], 'totalAfter'), postReserves[2], 'totalAfter');
  if (totalBefore !== totalAfter) {
    throw new Error(`Cash conservation violated: before=${totalBefore}, after=${totalAfter}`);
  }

  // Pairwise bilateral nets along (0->1), (1->2), (2->0)
  const b01 = safeSub(matrix[0][1], matrix[1][0], 'b01');
  const b12 = safeSub(matrix[1][2], matrix[2][1], 'b12');
  const b20 = safeSub(matrix[2][0], matrix[0][2], 'b20');

  const bilateralLegs = [];
  if (b01 > 0) bilateralLegs.push({ from: 0, to: 1, amountCents: b01 });
  else if (b01 < 0) bilateralLegs.push({ from: 1, to: 0, amountCents: -b01 });

  if (b12 > 0) bilateralLegs.push({ from: 1, to: 2, amountCents: b12 });
  else if (b12 < 0) bilateralLegs.push({ from: 2, to: 1, amountCents: -b12 });

  if (b20 > 0) bilateralLegs.push({ from: 2, to: 0, amountCents: b20 });
  else if (b20 < 0) bilateralLegs.push({ from: 0, to: 2, amountCents: -b20 });

  const isClockwiseCycle = b01 > 0 && b12 > 0 && b20 > 0;
  const isCounterCycle = b01 < 0 && b12 < 0 && b20 < 0;
  const topology = isClockwiseCycle
    ? 'DIRECTED_3_CYCLE_CW'
    : isCounterCycle
      ? 'DIRECTED_3_CYCLE_CCW'
      : 'ACYCLIC_DAG';

  const d = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const postShortfall = Math.max(0, safeSub(F, postReserves[i], `postShortfall[${i}]`));
    const openShortfall = rules.openingFloorRequired
      ? Math.max(0, safeSub(F, reserves[i], `openShortfall[${i}]`))
      : 0;
    d[i] = Math.max(openShortfall, postShortfall);
  }
  const solvencyCreditCents = safeAdd(safeAdd(d[0], d[1], 'solvencyCreditCents'), d[2], 'solvencyCreditCents');

  if (rules.settlementMode === 'MULTILATERAL_SIMULTANEOUS') {
    const verdict = solvencyCreditCents === 0 ? 'SETTLED' : 'BLOCKED_SOLVENCY';
    return {
      verdict,
      settlementMode: rules.settlementMode,
      reserveFloorCents: F,
      topology,
      netDeltaCents: netDelta,
      postReservesCents: postReserves,
      bilateralLegs,
      totalPermutations: 1,
      validOrderCount: verdict === 'SETTLED' ? 1 : 0,
      solvencyCreditCents,
      gridlockSupplementCents: 0,
      minCreditCents: solvencyCreditCents,
      optimalCreditAllocationCents: d,
      conservedTotalCashCents: totalBefore,
    };
  }

  // BILATERAL_SEQUENTIAL mode (openingFloorRequired is guaranteed true)
  const k = bilateralLegs.length;
  const totalPermutations = k === 0 ? 1 : k === 1 ? 1 : k === 2 ? 2 : 6;
  const hInit = [
    safeSub(reserves[0], F, 'hInit[0]'),
    safeSub(reserves[1], F, 'hInit[1]'),
    safeSub(reserves[2], F, 'hInit[2]'),
  ];
  const hBoost = [
    safeSub(safeAdd(reserves[0], d[0], 'boosted[0]'), F, 'hBoost[0]'),
    safeSub(safeAdd(reserves[1], d[1], 'boosted[1]'), F, 'hBoost[1]'),
    safeSub(safeAdd(reserves[2], d[2], 'boosted[2]'), F, 'hBoost[2]'),
  ];
  const creditAllocation = [...d];

  let gridlockSupplementCents = 0;
  let validOrderCount = 0;

  if (isClockwiseCycle || isCounterCycle) {
    // Outgoing bilateral leg per bank [0, 1, 2]
    const out = isClockwiseCycle ? [b01, b12, b20] : [-b20, -b01, -b12];

    let bestBank = 0;
    let bestNeed = Math.max(0, safeSub(out[0], hBoost[0], 'gridlockNeed[0]'));
    for (let i = 1; i < 3; i++) {
      const need = Math.max(0, safeSub(out[i], hBoost[i], `gridlockNeed[${i}]`));
      if (need < bestNeed) {
        bestNeed = need;
        bestBank = i;
      }
    }
    gridlockSupplementCents = bestNeed;
    if (gridlockSupplementCents > 0) {
      creditAllocation[bestBank] = safeAdd(
        creditAllocation[bestBank],
        gridlockSupplementCents,
        `creditAllocation[${bestBank}]`
      );
    }

    if (solvencyCreditCents === 0) {
      let initiators = 0;
      for (let i = 0; i < 3; i++) {
        if (hInit[i] >= out[i]) initiators++;
      }
      validOrderCount = (initiators * (initiators + 1)) / 2;
    }
  } else if (solvencyCreditCents === 0) {
    // Acyclic 3-bank bilateral graph: exact closed-form valid order count
    if (k <= 1) {
      validOrderCount = 1;
    } else if (k === 2) {
      const [e0, e1] = bilateralLegs;
      if (e0.to === e1.from) {
        // Chain e0.from -> e0.to -> e1.to
        validOrderCount = hInit[e1.from] >= e1.amountCents ? 2 : 1;
      } else if (e1.to === e0.from) {
        // Chain e1.from -> e1.to -> e0.to
        validOrderCount = hInit[e0.from] >= e0.amountCents ? 2 : 1;
      } else {
        // Fork (shared sender) or join (shared receiver): both orders valid
        validOrderCount = 2;
      }
    } else {
      // k === 3 acyclic => transitive tournament with unique middle vertex (inDeg=1, outDeg=1)
      const inDeg = [0, 0, 0];
      const outDeg = [0, 0, 0];
      for (const leg of bilateralLegs) {
        outDeg[leg.from]++;
        inDeg[leg.to]++;
      }
      const mid = [0, 1, 2].find((i) => inDeg[i] === 1 && outDeg[i] === 1);
      const midOutLeg = bilateralLegs.find((leg) => leg.from === mid);
      validOrderCount = hInit[mid] >= midOutLeg.amountCents ? 6 : 3;
    }
  }

  const minCreditCents = safeAdd(solvencyCreditCents, gridlockSupplementCents, 'minCreditCents');
  const verdict =
    solvencyCreditCents > 0
      ? 'BLOCKED_SOLVENCY'
      : gridlockSupplementCents > 0
        ? 'BLOCKED_GRIDLOCK'
        : 'SETTLED';

  return {
    verdict,
    settlementMode: rules.settlementMode,
    reserveFloorCents: F,
    topology,
    netDeltaCents: netDelta,
    postReservesCents: postReserves,
    bilateralLegs,
    totalPermutations,
    validOrderCount,
    solvencyCreditCents,
    gridlockSupplementCents,
    minCreditCents,
    optimalCreditAllocationCents: creditAllocation,
    conservedTotalCashCents: totalBefore,
  };
}

/**
 * Closed-form N-bank Ring Clearing Theorem solver (for any N >= 2).
 *
 * Directed ring: member i submits gross instruction ringLegs[i] to member (i + 1) mod N.
 * - For N === 2, the two legs share the single unordered pair {0, 1} and therefore
 *   undergo pairwise bilateral netting into at most one net leg (never gridlocks).
 * - For N >= 3, every edge {i, (i + 1) mod N} is a distinct unordered pair.
 *   When all ringLegs[i] > 0 (strict N-cycle):
 *     * MULTILATERAL_SIMULTANEOUS settles iff all post-settlement headrooms >= 0
 *       (and opening headrooms >= 0 if openingFloorRequired).
 *     * BILATERAL_SEQUENTIAL settles iff all opening and post-settlement headrooms >= 0
 *       AND there exists k with opening headroom >= ringLegs[k].
 *     * Minimum total credit under BILATERAL_SEQUENTIAL is
 *       sum_i d_i + min_k max(0, ringLegs[k] - (reserves[k] + d_k - F)).
 *   When any ringLegs[i] === 0, the positive legs form an acyclic union of paths, so
 *   gridlockSupplementCents === 0.
 */
export function solveRingClosedForm(reserves, ringLegs, rules) {
  validateRules(rules);
  if (!Array.isArray(reserves) || !Array.isArray(ringLegs) || reserves.length < 2) {
    throw new Error('Ring solver requires N >= 2 members');
  }
  if (reserves.length !== ringLegs.length) {
    throw new Error('reserves and ringLegs must have equal length');
  }

  const N = reserves.length;
  const F = rules.reserveFloorCents;
  const maxLeg = rules.maxSingleLegCents ?? Number.MAX_SAFE_INTEGER;

  for (let i = 0; i < N; i++) {
    assertSafeInt(reserves[i], `reserves[${i}]`);
    assertNonNegSafeInt(ringLegs[i], `ringLegs[${i}]`, maxLeg);
  }

  const netDelta = new Array(N);
  const postReserves = new Array(N);
  let totalBefore = 0;
  let totalAfter = 0;

  for (let i = 0; i < N; i++) {
    const prev = (i + N - 1) % N;
    netDelta[i] = safeSub(ringLegs[prev], ringLegs[i], `netDelta[${i}]`);
    postReserves[i] = safeAdd(reserves[i], netDelta[i], `postReserves[${i}]`);
    totalBefore = safeAdd(totalBefore, reserves[i], 'totalBefore');
    totalAfter = safeAdd(totalAfter, postReserves[i], 'totalAfter');
  }
  if (totalBefore !== totalAfter) {
    throw new Error(`Cash conservation violated: before=${totalBefore}, after=${totalAfter}`);
  }

  // Pairwise bilateral netting: N=2 collapses mutual pair {0,1}; N>=3 pairs are distinct.
  const bilateralLegs = [];
  if (N === 2) {
    const net01 = safeSub(ringLegs[0], ringLegs[1], 'net01');
    if (net01 > 0) bilateralLegs.push({ from: 0, to: 1, amountCents: net01 });
    else if (net01 < 0) bilateralLegs.push({ from: 1, to: 0, amountCents: -net01 });
  } else {
    for (let i = 0; i < N; i++) {
      if (ringLegs[i] > 0) {
        bilateralLegs.push({ from: i, to: (i + 1) % N, amountCents: ringLegs[i] });
      }
    }
  }

  const isStrictCycle = N >= 3 && bilateralLegs.length === N;
  const topology = isStrictCycle ? `DIRECTED_${N}_CYCLE` : 'ACYCLIC_PATHS';

  const d = new Array(N);
  let solvencyCreditCents = 0;
  for (let i = 0; i < N; i++) {
    const postShortfall = Math.max(0, safeSub(F, postReserves[i], `postShortfall[${i}]`));
    const openShortfall = rules.openingFloorRequired
      ? Math.max(0, safeSub(F, reserves[i], `openShortfall[${i}]`))
      : 0;
    d[i] = Math.max(openShortfall, postShortfall);
    solvencyCreditCents = safeAdd(solvencyCreditCents, d[i], 'solvencyCreditCents');
  }

  if (rules.settlementMode === 'MULTILATERAL_SIMULTANEOUS') {
    const verdict = solvencyCreditCents === 0 ? 'SETTLED' : 'BLOCKED_SOLVENCY';
    return {
      verdict,
      settlementMode: rules.settlementMode,
      reserveFloorCents: F,
      topology,
      netDeltaCents: netDelta,
      postReservesCents: postReserves,
      bilateralLegs,
      solvencyCreditCents,
      gridlockSupplementCents: 0,
      minCreditCents: solvencyCreditCents,
      optimalCreditAllocationCents: d,
      conservedTotalCashCents: totalBefore,
    };
  }

  const creditAllocation = [...d];
  let gridlockSupplementCents = 0;

  if (isStrictCycle) {
    let bestBank = 0;
    let bestNeed = Math.max(
      0,
      safeSub(ringLegs[0], safeSub(safeAdd(reserves[0], d[0], 'boosted[0]'), F, 'hBoost[0]'), 'gridlockNeed[0]')
    );
    for (let i = 1; i < N; i++) {
      const hBoostI = safeSub(safeAdd(reserves[i], d[i], `boosted[${i}]`), F, `hBoost[${i}]`);
      const need = Math.max(0, safeSub(ringLegs[i], hBoostI, `gridlockNeed[${i}]`));
      if (need < bestNeed) {
        bestNeed = need;
        bestBank = i;
      }
    }
    gridlockSupplementCents = bestNeed;
    if (gridlockSupplementCents > 0) {
      creditAllocation[bestBank] = safeAdd(
        creditAllocation[bestBank],
        gridlockSupplementCents,
        `creditAllocation[${bestBank}]`
      );
    }
  }

  const minCreditCents = safeAdd(solvencyCreditCents, gridlockSupplementCents, 'minCreditCents');
  const verdict =
    solvencyCreditCents > 0
      ? 'BLOCKED_SOLVENCY'
      : gridlockSupplementCents > 0
        ? 'BLOCKED_GRIDLOCK'
        : 'SETTLED';

  return {
    verdict,
    settlementMode: rules.settlementMode,
    reserveFloorCents: F,
    topology,
    netDeltaCents: netDelta,
    postReservesCents: postReserves,
    bilateralLegs,
    solvencyCreditCents,
    gridlockSupplementCents,
    minCreditCents,
    optimalCreditAllocationCents: creditAllocation,
    conservedTotalCashCents: totalBefore,
  };
}

export function evaluateBatch(batch, rules) {
  if (!batch || typeof batch !== 'object' || Array.isArray(batch)) {
    throw new Error('Batch definition object is required');
  }
  if (batch.batchId !== undefined && (typeof batch.batchId !== 'string' || batch.batchId.trim().length === 0)) {
    throw new Error('batch.batchId must be a non-empty string when provided');
  }
  if (batch.kind === 'three-bank-matrix') {
    const solved = solveThreeBankClosedForm(batch.reservesCents, batch.matrixCents, rules);
    const members = validateMembers(batch.members, 3);
    return {
      batchId: batch.batchId ?? 'unnamed-three-bank',
      members,
      ...solved,
    };
  }
  if (batch.kind === 'ring') {
    const solved = solveRingClosedForm(batch.reservesCents, batch.ringLegsCents, rules);
    const members = validateMembers(batch.members, batch.reservesCents.length);
    return {
      batchId: batch.batchId ?? 'unnamed-ring',
      members,
      ...solved,
    };
  }
  throw new Error(`Unsupported batch kind: ${String(batch.kind)}`);
}
