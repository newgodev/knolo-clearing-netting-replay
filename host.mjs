import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliReceiptVerify } from './src/knolo-harness.mjs';
import { oracleEvaluateBatch } from './src/oracle.mjs';
import { CANONICAL_QUERY, extractRulesFromReceipt } from './src/rules.mjs';
import { evaluateBatch } from './src/solver.mjs';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BATCH_PATH = path.join(ROOT_DIR, 'batches', 'flagship-ring.json');
const DEFAULT_PINS_PATH = path.join(ROOT_DIR, 'proof', 'pins.json');

/**
 * Fail-closed clearinghouse verifying host.
 *
 * 1. Verifies the portable receipt cryptographically with published @knolo/cli receipt verify.
 * 2. Checks the pack pin against the caller's expected edition (if specified).
 * 3. Parses normative clearing rules EXCLUSIVELY from the objects returned by the receipt.
 * 4. Fails closed with verdict "ABSTAIN" (exitCode 1) if the edition pin mismatches or any
 *    required rule (settlement-mode, reserve-floor, conservation-verdicts) is omitted —
 *    even when `knolo receipt verify` returned `ok: true`.
 * 5. Evaluates the clearing batch purely from the extracted rules and cross-checks against
 *    the independent brute-force permutation/credit oracle.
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
    const pinsDoc = JSON.parse(await readFile(pinsPath, 'utf8'));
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

  // Step 3: Extract normative rules ONLY from receipt-bound objects
  const [bundleText, packBytes, batchText] = await Promise.all([
    readFile(receiptPath, 'utf8'),
    readFile(packPath),
    readFile(batchPath, 'utf8'),
  ]);
  const bundleObj = JSON.parse(bundleText);
  const batch = JSON.parse(batchText);

  const extracted = extractRulesFromReceipt(bundleObj, packBytes, {
    expectedPin,
    expectedQuery: CANONICAL_QUERY,
  });

  if (!extracted.ok) {
    return {
      exitCode: 1,
      receiptVerified: true,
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

  // Step 4: Evaluate clearing batch purely from receipt-extracted rules
  const result = evaluateBatch(batch, extracted.rules);

  // Step 5: Independent brute-force reference oracle cross-check
  let oracleAgreement = null;
  if (verifyOracle) {
    const maxBudget = Math.max(60, result.minCreditCents + 2);
    const oracle = oracleEvaluateBatch(batch, extracted.rules, {
      computeMinCredit: result.minCreditCents <= 60,
      maxBudget,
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
      oracleValidOrderCount: oracle.validOrderCount,
      oracleTotalPermutations: oracle.totalPermutations,
      witnessOrder: oracle.witnessOrder,
    };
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
    if (arg === '--receipt') opts.receiptPath = path.resolve(argv[++i]);
    else if (arg === '--pack') opts.packPath = path.resolve(argv[++i]);
    else if (arg === '--batch') opts.batchPath = path.resolve(argv[++i]);
    else if (arg === '--expected-edition') opts.expectedEdition = argv[++i];
    else if (arg === '--pins') opts.pinsPath = path.resolve(argv[++i]);
    else if (arg === '--skip-oracle') opts.verifyOracle = false;
    else if (arg === '--help' || arg === '-h') {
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
          reason: 'HOST_ERROR',
          detail: error instanceof Error ? error.message : String(error),
        },
        null,
        2
      )
    );
    process.exit(1);
  }
}
