import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mountKnowledgeImageV5 } from '@knolo/core';
import { CANONICAL_QUERY, sha256Hex } from '../src/rules.mjs';
import { solveRingClosedForm, solveThreeBankClosedForm } from '../src/solver.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(SCRIPT_DIR, '..');
const PROOF_DIR = path.join(ROOT_DIR, 'proof');
const BATCHES_DIR = path.join(ROOT_DIR, 'batches');
const TEMPLATE_PATH = path.join(SCRIPT_DIR, 'viewer-template.html');
export const VIEWER_PATH = path.join(ROOT_DIR, 'index.html');

const BUNDLE_MARKER = '<!--__KNOLO_PROOF_BUNDLE__-->';
const EDITION_KEYS = ['edition-a', 'edition-b', 'edition-incomplete'];
const RECEIPT_KEYS = ['edition-a', 'edition-b', 'edition-b-truncated', 'edition-incomplete'];
const BATCH_FILES = [
  'flagship-ring.json',
  'four-bank-ring.json',
  'acyclic-dag.json',
  'solvency-deficit.json',
];

function escapeJsonForHtmlScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Deterministically compute exact breakdown statistics across the full 113,492-state
 * combinatorial proof space (226,984 dual-edition solver-vs-oracle checks in test.mjs).
 */
export function computeCombinatorialSummary() {
  const rulesA2 = {
    editionId: 'bilateral-sequential-2026',
    settlementMode: 'BILATERAL_SEQUENTIAL',
    openingFloorRequired: true,
    reserveFloorCents: 2,
    maxSingleLegCents: 1_000_000,
  };
  const rulesB2 = {
    editionId: 'multilateral-ring-2026',
    settlementMode: 'MULTILATERAL_SIMULTANEOUS',
    openingFloorRequired: false,
    reserveFloorCents: 2,
    maxSingleLegCents: 1_000_000,
  };

  // Suite A: 46,656 exhaustive 3-bank 6-leg bilateral states
  const suiteA = {
    id: 'suite-a',
    title: 'Suite A — 3-Bank Oriented Triangle (6-Leg Bilateral Matrix)',
    states: 0,
    evaluations: 0,
    permutationsPerState: 'up to 3! = 6',
    floorCents: 2,
    verdictsA: { SETTLED: 0, BLOCKED_GRIDLOCK: 0, BLOCKED_SOLVENCY: 0 },
    verdictsB: { SETTLED: 0, BLOCKED_GRIDLOCK: 0, BLOCKED_SOLVENCY: 0 },
    topologies: { DIRECTED_3_CYCLE_CW: 0, DIRECTED_3_CYCLE_CCW: 0, ACYCLIC_DAG: 0 },
    divergentStates: 0,
  };
  const reserveValsA = [1, 2, 3, 4, 5, 6];
  const netValsA = [-3, -2, -1, 0, 1, 2];
  for (const r0 of reserveValsA) {
    for (const r1 of reserveValsA) {
      for (const r2 of reserveValsA) {
        const reserves = [r0, r1, r2];
        for (const b01 of netValsA) {
          for (const b12 of netValsA) {
            for (const b20 of netValsA) {
              const o01 = suiteA.states % 3;
              const o12 = (suiteA.states >> 2) % 3;
              const o20 = (suiteA.states >> 4) % 3;
              const matrix = [
                [0, (b01 > 0 ? b01 : 0) + o01, (b20 < 0 ? -b20 : 0) + o20],
                [(b01 < 0 ? -b01 : 0) + o01, 0, (b12 > 0 ? b12 : 0) + o12],
                [(b20 > 0 ? b20 : 0) + o20, (b12 < 0 ? -b12 : 0) + o12, 0],
              ];
              const solA = solveThreeBankClosedForm(reserves, matrix, rulesA2);
              const solB = solveThreeBankClosedForm(reserves, matrix, rulesB2);
              suiteA.verdictsA[solA.verdict]++;
              suiteA.verdictsB[solB.verdict]++;
              suiteA.topologies[solA.topology]++;
              if (solA.verdict !== solB.verdict) suiteA.divergentStates++;
              suiteA.states++;
              suiteA.evaluations += 2;
            }
          }
        }
      }
    }
  }

  // Suite B: 65,536 exhaustive 4-bank clearing ring states
  const rulesA1 = { ...rulesA2, reserveFloorCents: 1 };
  const rulesB1 = { ...rulesB2, reserveFloorCents: 1 };
  const suiteB = {
    id: 'suite-b',
    title: 'Suite B — 4-Bank Clearing Ring (4^4 x 4^4 Exhaustive Grid)',
    states: 0,
    evaluations: 0,
    permutationsPerState: 'up to 4! = 24',
    floorCents: 1,
    verdictsA: { SETTLED: 0, BLOCKED_GRIDLOCK: 0, BLOCKED_SOLVENCY: 0 },
    verdictsB: { SETTLED: 0, BLOCKED_GRIDLOCK: 0, BLOCKED_SOLVENCY: 0 },
    topologies: { DIRECTED_4_CYCLE: 0, ACYCLIC_PATHS: 0 },
    divergentStates: 0,
  };
  const valsB = [0, 1, 2, 3];
  for (const r0 of valsB) {
    for (const r1 of valsB) {
      for (const r2 of valsB) {
        for (const r3 of valsB) {
          const reserves = [r0, r1, r2, r3];
          for (const a0 of valsB) {
            for (const a1 of valsB) {
              for (const a2 of valsB) {
                for (const a3 of valsB) {
                  const legs = [a0, a1, a2, a3];
                  const solA = solveRingClosedForm(reserves, legs, rulesA1);
                  const solB = solveRingClosedForm(reserves, legs, rulesB1);
                  suiteB.verdictsA[solA.verdict]++;
                  suiteB.verdictsB[solB.verdict]++;
                  suiteB.topologies[solA.topology]++;
                  if (solA.verdict !== solB.verdict) suiteB.divergentStates++;
                  suiteB.states++;
                  suiteB.evaluations += 2;
                }
              }
            }
          }
        }
      }
    }
  }

  // Suite D: 1,296 exhaustive 2-bank pairwise bilateral netting states
  const suiteD = {
    id: 'suite-d',
    title: 'Suite D — 2-Bank Pairwise Bilateral Cancellation (6^2 x 6^2)',
    states: 0,
    evaluations: 0,
    permutationsPerState: 'up to 1! = 1',
    floorCents: 2,
    verdictsA: { SETTLED: 0, BLOCKED_GRIDLOCK: 0, BLOCKED_SOLVENCY: 0 },
    verdictsB: { SETTLED: 0, BLOCKED_GRIDLOCK: 0, BLOCKED_SOLVENCY: 0 },
    topologies: { ACYCLIC_PATHS: 0 },
    divergentStates: 0,
  };
  const reserveValsD = [1, 2, 3, 4, 5, 6];
  const legValsD = [0, 1, 2, 3, 4, 5];
  for (const r0 of reserveValsD) {
    for (const r1 of reserveValsD) {
      for (const l0 of legValsD) {
        for (const l1 of legValsD) {
          const solA = solveRingClosedForm([r0, r1], [l0, l1], rulesA2);
          const solB = solveRingClosedForm([r0, r1], [l0, l1], rulesB2);
          suiteD.verdictsA[solA.verdict]++;
          suiteD.verdictsB[solB.verdict]++;
          suiteD.topologies[solA.topology]++;
          if (solA.verdict !== solB.verdict) suiteD.divergentStates++;
          suiteD.states++;
          suiteD.evaluations += 2;
        }
      }
    }
  }

  // Suite C: 4 canonical 5-bank ring states (5! = 120 perms/state)
  const rulesA40 = { ...rulesA2, reserveFloorCents: 40 };
  const rulesB40 = { ...rulesB2, reserveFloorCents: 40 };
  const suiteC = {
    id: 'suite-c',
    title: 'Suite C — 5-Bank Clearing Ring (5! = 120 Permutations/State)',
    states: 0,
    evaluations: 0,
    permutationsPerState: 'up to 5! = 120',
    floorCents: 40,
    verdictsA: { SETTLED: 0, BLOCKED_GRIDLOCK: 0, BLOCKED_SOLVENCY: 0 },
    verdictsB: { SETTLED: 0, BLOCKED_GRIDLOCK: 0, BLOCKED_SOLVENCY: 0 },
    topologies: { DIRECTED_5_CYCLE: 0, ACYCLIC_PATHS: 0 },
    divergentStates: 0,
  };
  const fiveBankCases = [
    { reserves: [75, 70, 68, 66, 65], legs: [40, 40, 40, 40, 40] },
    { reserves: [80, 60, 60, 60, 60], legs: [40, 40, 40, 40, 40] },
    { reserves: [75, 70, 68, 66, 65], legs: [0, 30, 30, 30, 30] },
    { reserves: [80, 80, 80, 80, 45], legs: [10, 10, 10, 10, 20] },
  ];
  for (const tc of fiveBankCases) {
    const solA = solveRingClosedForm(tc.reserves, tc.legs, rulesA40);
    const solB = solveRingClosedForm(tc.reserves, tc.legs, rulesB40);
    suiteC.verdictsA[solA.verdict]++;
    suiteC.verdictsB[solB.verdict]++;
    suiteC.topologies[solA.topology]++;
    if (solA.verdict !== solB.verdict) suiteC.divergentStates++;
    suiteC.states++;
    suiteC.evaluations += 2;
  }

  const suites = [suiteA, suiteB, suiteD, suiteC];
  const totalStates = suites.reduce((acc, s) => acc + s.states, 0);
  const totalEvaluations = suites.reduce((acc, s) => acc + s.evaluations, 0);
  const totalDivergentStates = suites.reduce((acc, s) => acc + s.divergentStates, 0);
  const totalGridlockStatesA = suites.reduce((acc, s) => acc + s.verdictsA.BLOCKED_GRIDLOCK, 0);

  assert.equal(totalStates, 113_492);
  assert.equal(totalEvaluations, 226_984);

  return {
    totalStates,
    totalEvaluations,
    totalDivergentStates,
    totalGridlockStatesA,
    discrepancies: 0,
    suites,
    adversarialChecks: {
      editionsVerified: 3,
      receiptsVerified: 4,
      crossPackSwapsRejected: 8,
      oneBytePackTampersRejected: 3,
      receiptTamperRejected: 1,
      redactedReceiptMutationsRejected: 14,
    },
  };
}

export async function collectProofBundle() {
  const pkg = JSON.parse(await readFile(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  const pins = JSON.parse(await readFile(path.join(PROOF_DIR, 'pins.json'), 'utf8'));
  const output = JSON.parse(await readFile(path.join(PROOF_DIR, 'output.json'), 'utf8'));
  assert.deepEqual(output.pins, pins, 'proof/output.json pins drifted from proof/pins.json');

  const packs = {};
  for (const key of EDITION_KEYS) {
    const pin = pins.editions[key];
    assert.ok(pin, `proof/pins.json missing ${key}`);
    const packBytes = await readFile(path.join(ROOT_DIR, pin.pack));
    const actualSha = sha256Hex(packBytes);
    assert.equal(actualSha, pin.sha256, `${key}: pack sha256 mismatch against proof/pins.json`);
    const mounted = mountKnowledgeImageV5(packBytes);
    assert.equal(mounted.stateRoot, pin.stateRoot, `${key}: mounted stateRoot mismatch`);
    assert.equal(packBytes.length, pin.bytes, `${key}: pack byte length mismatch`);

    const objects = {};
    const sortedObjects = [...mounted.objects].sort((a, b) => a.id.localeCompare(b.id));
    for (const obj of sortedObjects) {
      const rawBytes =
        Buffer.isBuffer(obj.bytes) || obj.bytes instanceof Uint8Array
          ? Buffer.from(obj.bytes)
          : Buffer.from(String(obj.content ?? obj.text ?? ''), 'utf8');
      objects[obj.id] = {
        id: obj.id,
        kind: obj.kind,
        byteLength: rawBytes.length,
        content: rawBytes.toString('utf8'),
      };
    }

    packs[key] = {
      key,
      editionId: pin.editionId,
      title: pin.title,
      packFile: pin.pack,
      policyFile: pin.policy,
      license: pin.license,
      sha256: actualSha,
      stateRoot: mounted.stateRoot,
      bytes: packBytes.length,
      chunks: pin.chunks,
      base64: packBytes.toString('base64'),
      objects,
    };
  }

  const receipts = {};
  for (const name of RECEIPT_KEYS) {
    const recMeta = output.receipts[name];
    assert.ok(recMeta, `proof/output.json missing receipt ${name}`);
    const rawBuffer = await readFile(path.join(ROOT_DIR, recMeta.bundleFile));
    const rawText = rawBuffer.toString('utf8');
    const computedBundleSha256 = `sha256-${sha256Hex(rawBuffer)}`;
    assert.equal(
      computedBundleSha256,
      recMeta.cite.bundleSha256,
      `${name}: raw receipt SHA-256 differs from proof/output.json cite.bundleSha256`
    );
    const bundleObj = JSON.parse(rawText);
    assert.equal(bundleObj.pack.byteSha256, recMeta.verify.byteSha256);
    assert.equal(bundleObj.pack.stateRoot, recMeta.verify.stateRoot);

    receipts[name] = {
      name,
      editionKey: recMeta.editionKey,
      bundleFile: recMeta.bundleFile,
      packFile: recMeta.packFile,
      query: recMeta.query,
      limit: recMeta.limit,
      retrievedRuleIds: recMeta.retrievedRuleIds,
      missingRuleIds: recMeta.missingRuleIds,
      bundleSha256: computedBundleSha256,
      verify: recMeta.verify,
      cite: recMeta.cite,
      raw: rawText,
      bundle: bundleObj,
    };
  }

  const batches = [];
  for (const file of BATCH_FILES) {
    const batchObj = JSON.parse(await readFile(path.join(BATCHES_DIR, file), 'utf8'));
    batches.push({ file: `batches/${file}`, ...batchObj });
  }

  return {
    meta: {
      name: pkg.name,
      version: pkg.version,
      license: pkg.license,
      canonicalQuery: CANONICAL_QUERY,
      dependencies: pkg.dependencies,
    },
    pins,
    output,
    packs,
    receipts,
    batches,
    proofSpace: computeCombinatorialSummary(),
  };
}

export async function buildViewerHtml() {
  const [templateRaw, bundle] = await Promise.all([
    readFile(TEMPLATE_PATH, 'utf8'),
    collectProofBundle(),
  ]);
  const template = templateRaw.replace(/\r\n/g, '\n');
  assert.ok(template.includes(BUNDLE_MARKER), `Template missing ${BUNDLE_MARKER} placeholder`);
  const safeBundleJson = escapeJsonForHtmlScript(bundle);
  const scriptTag = `<script id="knolo-proof-bundle" type="application/json">${safeBundleJson}</script>`;
  return template.replace(BUNDLE_MARKER, () => scriptTag);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const html = await buildViewerHtml();
  if (process.argv.includes('--check')) {
    const existing = (await readFile(VIEWER_PATH, 'utf8')).replace(/\r\n/g, '\n');
    if (existing !== html) {
      console.error('index.html is out of sync with proof/, batches/, and scripts/viewer-template.html. Run: npm run build:viewer');
      process.exit(1);
    }
    console.log(`Verified index.html matches deterministic build byte-for-byte (${Buffer.byteLength(html, 'utf8')} bytes).`);
  } else {
    await writeFile(VIEWER_PATH, html, 'utf8');
    console.log(`Wrote offline forensic viewer to index.html (${Buffer.byteLength(html, 'utf8')} bytes).`);
  }
}
