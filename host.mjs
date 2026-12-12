import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliReceiptVerify } from './src/knolo-harness.mjs';
import { oracleEvaluateBatch, oracleVerifyCreditAllocation } from './src/oracle.mjs';
import { CANONICAL_QUERY, extractRulesFromReceipt } from './src/rules.mjs';
import { evaluateBatch } from './src/solver.mjs';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BATCH_PATH = path.join(ROOT_DIR, 'batches', 'flagship-ring.json');
const DEFAULT_PINS_PATH = path.join(ROOT_DIR, 'proof', 'pins.json');

const MAX_INLINE_ORACLE_LEGS = 7;
const MAX_INLINE_ORACLE_WORK = 250_000;
const KNOWN_FLAGS = new Set([
  '--receipt',
  '--pack',
  '--batch',
  '--expected-edition',
  '--pins',
  '--skip-oracle',
  '--help',
  '-h',
]);

function factorial(k) {
  let acc = 1;
  for (let i = 2; i <= k; i++) acc *= i;
  return acc;
}

/**
 * Compute C(n, k) capped at `cap + 1` to bound brute-force composition work cleanly.
 */
function cappedBinomial(n, k, cap) {
  const r = Math.min(k, n - k);
  if (r < 0) return 0;
  let res = 1;
  for (let i = 1; i <= r; i++) {
    res = Math.floor((res * (n - r + i)) / i);
    if (res > cap) return cap + 1;
  }
  return res;
}

/**
 * Fail-closed clearinghouse verifying host.
 *
 * 1. Verifies the portable receipt cryptographically with published @knolo/cli receipt verify.
 * 2. Checks the pack pin against the caller's expected edition (if specified).
 * 3. Re-verifies the in-memory bundle against pack bytes (`verifyKnoloReceiptBundleV1`) and
 *    parses normative clearing rules EXCLUSIVELY from the objects returned by the receipt.
 * 4. Fails closed with verdict "ABSTAIN" (exitCode 1) if verification fails, the edition pin
 *    mismatches, any required rule is omitted, or the clearing batch is malformed — even when
 *    `knolo receipt verify` returned `ok: true`.
 * 5. Evaluates the clearing batch purely from the extracted rules and cross-checks against
 *    the independent brute-force permutation/credit oracle (plus O(k^2) witness check).
 */
export async function runHostDecision({
  receiptPath,
  packPath,
  batchPath = DEFAULT_BATCH_PATH,
  expectedEdition = null,
  pinsPath = DEFAULT_PINS_PATH,
  verifyOracle = true,
}) {
  // Step 1: Cryptographic receipt verification via published @knolo/cli
  const cliVerify = await cliReceiptVerify(receiptPath, packPath);
  const receiptVerified =
    cliVerify.ok &&
    cliVerify.json?.ok === true &&
    cliVerify.json?.integrity === 'record-and-replay' &&
    cliVerify.json?.decision === 'allow';

  if (!receiptVerified) {
    return {
      exitCode: 1,
      receiptVerified: false,
      verdict: 'ABSTAIN',
      reason: 'RECEIPT_VERIFY_FAILED',
      detail: (cliVerify.stderr || cliVerify.stdout || 'knolo receipt verify failed').trim(),
      cliVerify: cliVerify.json,
    };
  }

  // Step 2: Optional expected edition pin lookup
  let expectedPin = null;
  if (expectedEdition !== null) {
    let pinsDoc;
    try {
      pinsDoc = JSON.parse(await readFile(pinsPath, 'utf8'));
    } catch (error) {
      return {
        exitCode: 1,
        receiptVerified: true,
        verdict: 'ABSTAIN',
        reason: 'INVALID_PINS_FILE',
        detail: `Failed to load pins manifest "${pinsPath}": ${error instanceof Error ? error.message : String(error)}`,
        cliVerify: cliVerify.json,
      };
    }
    const entry = pinsDoc?.editions?.[expectedEdition];
    if (!entry) {
      return {
        exitCode: 1,
        receiptVerified: true,
        verdict: 'ABSTAIN',
        reason: 'UNKNOWN_EXPECTED_EDITION',
        detail: `Expected edition "${expectedEdition}" is not present in ${pinsPath}`,
        cliVerify: cliVerify.json,
      };
    }
    expectedPin = { edition: expectedEdition, sha256: entry.sha256, stateRoot: entry.stateRoot };
  }

  // Step 3: Read receipt & pack bytes, re-verify in memory (eliminating TOCTOU), extract rules
  let bundleObj;
  let packBytes;
  try {
    const [bundleText, rawPack] = await Promise.all([
      readFile(receiptPath, 'utf8'),
      readFile(packPath),
    ]);
    bundleObj = JSON.parse(bundleText);
    packBytes = rawPack;
  } catch (error) {
    return {
      exitCode: 1,
      receiptVerified: false,
      verdict: 'ABSTAIN',
      reason: 'RECEIPT_OR_PACK_READ_FAILED',
      detail: error instanceof Error ? error.message : String(error),
      cliVerify: cliVerify.json,
    };
  }

  const extracted = extractRulesFromReceipt(bundleObj, packBytes, {
    expectedPin,
    expectedQuery: CANONICAL_QUERY,
    verifyBundle: true,
  });

  if (!extracted.ok) {
    return {
      exitCode: 1,
      receiptVerified: extracted.reason !== 'CRYPTO_BUNDLE_VERIFY_FAILED',
      verdict: 'ABSTAIN',
      reason: extracted.reason,
      detail: extracted.detail,
      expectedEdition,
      editionId: extracted.editionId ?? null,
      retrievedRuleIds: extracted.retrievedRuleIds ?? [],
      missingRules: extracted.missingRules ?? [],
      pin: extracted.actualPin ?? extracted.pin ?? null,
      expectedPin: extracted.expectedPin ?? null,
      cliVerify: cliVerify.json,
    };
  }

  // Step 4: Load and evaluate clearing batch purely from receipt-extracted rules
  let batch;
  let result;
  try {
    const batchText = await readFile(batchPath, 'utf8');
    batch = JSON.parse(batchText);
    result = evaluateBatch(batch, extracted.rules);
  } catch (error) {
    return {
      exitCode: 1,
      receiptVerified: true,
      verdict: 'ABSTAIN',
      reason: 'INVALID_BATCH',
      detail: error instanceof Error ? error.message : String(error),
      expectedEdition,
      editionId: extracted.editionId,
      pin: extracted.pin,
      retrievedRuleIds: extracted.retrievedRuleIds,
      cliVerify: cliVerify.json,
    };
  }

  // Step 5: Independent reference oracle cross-check with exact work-bound guards
  let oracleAgreement = null;
  if (verifyOracle) {
    const n = batch.reservesCents.length;
    const k = result.bilateralLegs.length;
    const isMultilateral = extracted.rules.settlementMode === 'MULTILATERAL_SIMULTANEOUS';
    const canRunPermutations = isMultilateral || k <= MAX_INLINE_ORACLE_LEGS;
    const permWork = isMultilateral ? 1 : canRunPermutations ? factorial(k) : Infinity;
    const compositions =
      Number.isFinite(permWork) && result.minCreditCents >= 0
        ? cappedBinomial(result.minCreditCents + n, n, MAX_INLINE_ORACLE_WORK)
        : MAX_INLINE_ORACLE_WORK + 1;
    const canRunMinCredit =
      canRunPermutations &&
      compositions <= MAX_INLINE_ORACLE_WORK &&
      compositions * permWork <= MAX_INLINE_ORACLE_WORK;

    // Always verify in O(k^2)/O(N) that the solver's optimal allocation sums to minCredit and settles
    const allocSum = result.optimalCreditAllocationCents.reduce((acc, v) => acc + v, 0);
    assert.equal(allocSum, result.minCreditCents, 'Optimal credit allocation sum mismatch');
    const witnessCheck = oracleVerifyCreditAllocation(
      batch,
      extracted.rules,
      result.optimalCreditAllocationCents
    );
    assert.equal(witnessCheck.feasible, true, 'Solver optimal credit allocation failed oracle witness simulation');

    if (canRunPermutations) {
      const oracle = oracleEvaluateBatch(batch, extracted.rules, {
        computeMinCredit: canRunMinCredit,
        maxBudget: Math.max(0, result.minCreditCents),
      });
      assert.equal(oracle.verdict, result.verdict, 'Solver/oracle verdict disagreement');
      if (typeof result.validOrderCount === 'number') {
        assert.equal(oracle.validOrderCount, result.validOrderCount, 'Solver/oracle validOrderCount disagreement');
      }
      if (oracle.minCreditCents !== null) {
        assert.equal(oracle.minCreditCents, result.minCreditCents, 'Solver/oracle minCreditCents disagreement');
      }
      oracleAgreement = {
        checked: true,
        verdictMatch: true,
        minCreditChecked: oracle.minCreditCents !== null,
        allocationWitnessVerified: true,
        oracleValidOrderCount: oracle.validOrderCount,
        oracleTotalPermutations: oracle.totalPermutations,
        witnessOrder: oracle.witnessOrder,
      };
    } else {
      oracleAgreement = {
        checked: false,
        verdictMatch: null,
        minCreditChecked: false,
        allocationWitnessVerified: true,
        skippedReason: `Permutation count ${k}! exceeds inline oracle bound (${MAX_INLINE_ORACLE_LEGS}!)`,
        witnessOrder: witnessCheck.witnessOrder,
      };
    }
  }

  return {
    exitCode: 0,
    receiptVerified: true,
    expectedEdition,
    editionId: extracted.editionId,
    pin: extracted.pin,
    retrievedRuleIds: extracted.retrievedRuleIds,
    retrievedObjectIds: extracted.retrievedObjectIds,
    rulesApplied: extracted.rules,
    batchId: result.batchId,
    verdict: result.verdict,
    evaluation: result,
    oracleAgreement,
    cliVerify: cliVerify.json,
  };
}

function requireFlagValue(argv, idx, flagName) {
  if (idx + 1 >= argv.length) {
    throw new Error(`Missing value for ${flagName}`);
  }
  const value = argv[idx + 1];
  if (!value || KNOWN_FLAGS.has(value)) {
    throw new Error(`Missing value for ${flagName} (got "${value}")`);
  }
  return value;
}

function parseArgs(argv) {
  const opts = {
    receiptPath: null,
    packPath: null,
    batchPath: DEFAULT_BATCH_PATH,
    expectedEdition: null,
    pinsPath: DEFAULT_PINS_PATH,
    verifyOracle: true,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--receipt') {
      opts.receiptPath = path.resolve(requireFlagValue(argv, i, '--receipt'));
      i++;
    } else if (arg === '--pack') {
      opts.packPath = path.resolve(requireFlagValue(argv, i, '--pack'));
      i++;
    } else if (arg === '--batch') {
      opts.batchPath = path.resolve(requireFlagValue(argv, i, '--batch'));
      i++;
    } else if (arg === '--expected-edition') {
      opts.expectedEdition = requireFlagValue(argv, i, '--expected-edition');
      i++;
    } else if (arg === '--pins') {
      opts.pinsPath = path.resolve(requireFlagValue(argv, i, '--pins'));
      i++;
    } else if (arg === '--skip-oracle') {
      opts.verifyOracle = false;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: node host.mjs --receipt <bundle.json> --pack <edition.v5> [options]',
          '',
          'Options:',
          '  --expected-edition <edition-a|edition-b|edition-incomplete>  Enforce pinned edition',
          '  --batch <path>       Clearing batch JSON (default: batches/flagship-ring.json)',
          '  --pins <path>        Pins manifest JSON (default: proof/pins.json)',
          '  --skip-oracle        Skip inline brute-force oracle cross-check',
        ].join('\n')
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (!opts.receiptPath || !opts.packPath) {
    throw new Error('Both --receipt and --pack are required (run with --help for usage)');
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const report = await runHostDecision(opts);
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.exitCode);
  } catch (error) {
    console.error(
      JSON.stringify(
        {
          exitCode: 1,
          receiptVerified: false,
          verdict: 'ABSTAIN',
          reason: 'HOST_CLI_ERROR',
          detail: error instanceof Error ? error.message : String(error),
        },
        null,
        2
      )
    );
    process.exit(1);
  }
}
