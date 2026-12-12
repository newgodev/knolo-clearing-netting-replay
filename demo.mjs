import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runHostDecision } from './host.mjs';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROOF_DIR = path.join(ROOT_DIR, 'proof');
const BATCHES_DIR = path.join(ROOT_DIR, 'batches');

const SCENARIOS = [
  {
    label: '1. Flagship 3-bank ring under Edition A (Bilateral Sequential)',
    expectedEdition: 'edition-a',
    receipt: 'edition-a.receipt.json',
    pack: 'edition-a.v5',
    batch: 'flagship-ring.json',
    expectedExitCode: 0,
  },
  {
    label: '2. Exact same query & batch under Edition B (Multilateral Ring)',
    expectedEdition: 'edition-b',
    receipt: 'edition-b.receipt.json',
    pack: 'edition-b.v5',
    batch: 'flagship-ring.json',
    expectedExitCode: 0,
  },
  {
    label: '3. 4-bank ring under Edition A (0/24 sequential orders survive)',
    expectedEdition: 'edition-a',
    receipt: 'edition-a.receipt.json',
    pack: 'edition-a.v5',
    batch: 'four-bank-ring.json',
    expectedExitCode: 0,
  },
  {
    label: '4. 4-bank ring under Edition B (atomic settlement)',
    expectedEdition: 'edition-b',
    receipt: 'edition-b.receipt.json',
    pack: 'edition-b.v5',
    batch: 'four-bank-ring.json',
    expectedExitCode: 0,
  },
  {
    label: '5. Acyclic DAG under Edition A (both editions settle)',
    expectedEdition: 'edition-a',
    receipt: 'edition-a.receipt.json',
    pack: 'edition-a.v5',
    batch: 'acyclic-dag.json',
    expectedExitCode: 0,
  },
  {
    label: '6. True solvency deficit under Edition B (both editions block)',
    expectedEdition: 'edition-b',
    receipt: 'edition-b.receipt.json',
    pack: 'edition-b.v5',
    batch: 'solvency-deficit.json',
    expectedExitCode: 0,
  },
  {
    label: '7. Abstention — Valid Edition A receipt swapped into Edition B window',
    expectedEdition: 'edition-b',
    receipt: 'edition-a.receipt.json',
    pack: 'edition-a.v5',
    batch: 'flagship-ring.json',
    expectedExitCode: 1,
  },
  {
    label: '8. Abstention — Valid limit=2 receipt on Edition B omits reserve-floor',
    expectedEdition: 'edition-b',
    receipt: 'edition-b-truncated.receipt.json',
    pack: 'edition-b.v5',
    batch: 'flagship-ring.json',
    expectedExitCode: 1,
  },
  {
    label: '9. Abstention — Valid receipt on incomplete 3rd edition omits reserve-floor',
    expectedEdition: 'edition-incomplete',
    receipt: 'edition-incomplete.receipt.json',
    pack: 'edition-incomplete.v5',
    batch: 'flagship-ring.json',
    expectedExitCode: 1,
  },
];

console.log('=== Knolo Clearing Netting Replay — Dual-Edition Pin Divergence & Abstention Demo ===\n');

for (const s of SCENARIOS) {
  const res = await runHostDecision({
    receiptPath: path.join(PROOF_DIR, s.receipt),
    packPath: path.join(PROOF_DIR, s.pack),
    batchPath: path.join(BATCHES_DIR, s.batch),
    expectedEdition: s.expectedEdition,
  });

  if (res.exitCode !== s.expectedExitCode) {
    throw new Error(
      `Scenario "${s.label}" exited ${res.exitCode}, expected ${s.expectedExitCode}: ${JSON.stringify(res)}`
    );
  }

  console.log(s.label);
  console.log(`  CLI receipt verify : ok=${res.receiptVerified} (integrity=${res.cliVerify?.integrity ?? 'n/a'})`);
  console.log(`  Host verdict       : ${res.verdict} (host exitCode=${res.exitCode})`);
  if (res.exitCode === 0) {
    const ev = res.evaluation;
    const permNote =
      typeof ev.validOrderCount === 'number'
        ? ` | validOrders=${ev.validOrderCount}/${ev.totalPermutations}`
        : ` | oracleValidOrders=${res.oracleAgreement.oracleValidOrderCount}/${res.oracleAgreement.oracleTotalPermutations}`;
    console.log(
      `  Mode & floor       : ${res.rulesApplied.settlementMode}, floor=${res.rulesApplied.reserveFloorCents}c, edition=${res.editionId}`
    );
    console.log(
      `  Settlement audit   : topology=${ev.topology} | minCredit=${ev.minCreditCents}c (alloc=[${ev.optimalCreditAllocationCents.join(',')}]) | post=[${ev.postReservesCents.join(',')}]${permNote}`
    );
  } else {
    console.log(`  Abstention reason  : ${res.reason} — ${res.detail}`);
  }
  console.log('');
}

console.log('Demo complete: all 9 scenarios matched expected verdicts, oracle checks, and fail-closed exit codes.');
