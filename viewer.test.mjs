import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { buildViewerHtml, VIEWER_PATH } from './scripts/build-viewer.mjs';
import { oracleEvaluateBatch } from './src/oracle.mjs';
import { evaluateBatch } from './src/solver.mjs';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROOF_DIR = path.join(ROOT_DIR, 'proof');
const BATCHES_DIR = path.join(ROOT_DIR, 'batches');

function extractScriptTags(html) {
  const tags = [];
  const re = /<script([^>]*)>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = re.exec(html)) !== null) {
    tags.push({ attrs: match[1], body: match[2] });
  }
  return tags;
}

test('Offline forensic viewer index.html exists, uses LF endings, and matches deterministic build byte-for-byte', async () => {
  const [diskHtml, builtHtml] = await Promise.all([
    readFile(VIEWER_PATH, 'utf8'),
    buildViewerHtml(),
  ]);
  assert.ok(diskHtml.length > 50_000, 'index.html appears unexpectedly small');
  assert.equal((diskHtml.match(/\r/g) || []).length, 0, 'index.html must use LF line endings');
  assert.equal(
    diskHtml,
    builtHtml,
    'index.html is out of sync with proof/, batches/, and scripts/viewer-template.html (run npm run build:viewer)'
  );
});

test('Offline forensic viewer has ZERO external network, CDN, font, or fetch dependencies', async () => {
  const html = await readFile(VIEWER_PATH, 'utf8');

  // Zero http:// or https:// anywhere in index.html
  assert.equal(
    /https?:\/\//i.test(html),
    false,
    'index.html must contain zero http:// or https:// external URLs'
  );

  // Zero external script src, link href, img/iframe/audio/video src, or CSS @import/url()
  assert.equal(/<script[^>]*\bsrc\s*=/i.test(html), false, 'index.html must not load external scripts');
  assert.equal(/<link\b/i.test(html), false, 'index.html must not contain <link> stylesheet/font tags');
  assert.equal(/<(?:img|iframe|audio|video|source)\b[^>]*\bsrc\s*=/i.test(html), false, 'index.html must not load external media');
  assert.equal(/@import\b/i.test(html), false, 'index.html must not contain CSS @import');
  assert.equal(/\bfetch\s*\(/i.test(html), false, 'index.html must not call fetch()');
  assert.equal(/\bXMLHttpRequest\b/i.test(html), false, 'index.html must not use XMLHttpRequest');
  assert.equal(/\bWebSocket\b/i.test(html), false, 'index.html must not use WebSocket');
  assert.equal(/\bEventSource\b/i.test(html), false, 'index.html must not use EventSource');
  assert.equal(/\bsendBeacon\b/i.test(html), false, 'index.html must not call sendBeacon');
});

test('Every embedded SHA-256 pin, stateRoot, .v5 pack, receipt, and batch in index.html matches proof/ byte-for-byte', async () => {
  const html = await readFile(VIEWER_PATH, 'utf8');
  const scripts = extractScriptTags(html);
  const bundleTag = scripts.find((t) => /id=["']knolo-proof-bundle["']/.test(t.attrs));
  assert.ok(bundleTag, 'index.html missing #knolo-proof-bundle JSON script');
  const bundle = JSON.parse(bundleTag.body);

  const [diskPins, diskOutput] = await Promise.all([
    readFile(path.join(PROOF_DIR, 'pins.json'), 'utf8').then(JSON.parse),
    readFile(path.join(PROOF_DIR, 'output.json'), 'utf8').then(JSON.parse),
  ]);

  assert.deepEqual(bundle.pins, diskPins, 'Embedded pins drifted from proof/pins.json');
  assert.deepEqual(bundle.output, diskOutput, 'Embedded output drifted from proof/output.json');

  // Verify every .v5 image byte-for-byte
  for (const [editionKey, pin] of Object.entries(diskPins.editions)) {
    const embeddedPack = bundle.packs[editionKey];
    assert.ok(embeddedPack, `Missing embedded pack ${editionKey}`);
    const diskBytes = await readFile(path.join(ROOT_DIR, pin.pack));
    const decodedBytes = Buffer.from(embeddedPack.base64, 'base64');
    assert.equal(Buffer.compare(decodedBytes, diskBytes), 0, `${editionKey}: embedded .v5 bytes differ from disk`);
    assert.equal(embeddedPack.sha256, pin.sha256);
    assert.equal(embeddedPack.stateRoot, pin.stateRoot);
    assert.equal(embeddedPack.bytes, diskBytes.length);
  }

  // Verify every receipt raw text, verify output, cite output, and bundleSha256 byte-for-byte
  for (const [receiptName, recMeta] of Object.entries(diskOutput.receipts)) {
    const embeddedRec = bundle.receipts[receiptName];
    assert.ok(embeddedRec, `Missing embedded receipt ${receiptName}`);
    const diskRaw = await readFile(path.join(ROOT_DIR, recMeta.bundleFile), 'utf8');
    assert.equal(embeddedRec.raw, diskRaw, `${receiptName}: embedded raw receipt text differs from ${recMeta.bundleFile}`);
    assert.deepEqual(embeddedRec.verify, recMeta.verify);
    assert.deepEqual(embeddedRec.cite, recMeta.cite);
    assert.equal(embeddedRec.bundleSha256, recMeta.cite.bundleSha256);
  }

  // Verify all 4 committed clearing batches match batches/*.json
  assert.equal(bundle.batches.length, 4);
  for (const b of bundle.batches) {
    const diskBatch = JSON.parse(await readFile(path.join(ROOT_DIR, b.file), 'utf8'));
    const { file: _ignored, ...embeddedBatch } = b;
    assert.deepEqual(embeddedBatch, diskBatch, `Embedded batch ${b.file} drifted from disk`);
  }

  // Verify exhaustive proof space totals
  assert.equal(bundle.proofSpace.totalStates, 113_492);
  assert.equal(bundle.proofSpace.totalEvaluations, 226_984);
  assert.equal(bundle.proofSpace.discrepancies, 0);
});

test('Embedded browser scripts parse cleanly and match Node SHA-256, solver, oracle, and fail-closed host gates', async () => {
  const html = await readFile(VIEWER_PATH, 'utf8');
  const scripts = extractScriptTags(html);
  const jsScripts = scripts.filter((t) => !/type=["']application\/json["']/i.test(t.attrs));
  assert.equal(jsScripts.length, 2, 'Expected exactly 2 inline JS script blocks (#knolo-engine and #knolo-ui)');

  for (let i = 0; i < jsScripts.length; i++) {
    // Verify clean parse via both vm.Script and Function constructor
    new vm.Script(jsScripts[i].body, { filename: `index.html#js-${i + 1}` });
    new Function(jsScripts[i].body);
  }

  const bundleTag = scripts.find((t) => /id=["']knolo-proof-bundle["']/.test(t.attrs));
  const bundle = JSON.parse(bundleTag.body);

  // Execute #knolo-engine in an isolated vm context
  const engineScript = scripts.find((t) => /id=["']knolo-engine["']/.test(t.attrs));
  const ctx = vm.createContext({
    Uint8Array,
    Uint32Array,
    Int16Array,
    TextEncoder,
    Array,
    Object,
    Number,
    Math,
    JSON,
    String,
    Error,
    RegExp,
    Set,
    Map,
  });
  ctx.globalThis = ctx;
  new vm.Script(engineScript.body, { filename: 'knolo-engine' }).runInContext(ctx);
  const E = ctx.__KNOLO_ENGINE__;
  assert.ok(E, '#knolo-engine failed to export __KNOLO_ENGINE__');

  // 1. Cross-check pure-JS SHA-256 against Node crypto on edge lengths + UTF-8 + all real artifacts
  const testVectors = [
    '',
    'abc',
    'a'.repeat(55),
    'a'.repeat(56),
    'a'.repeat(63),
    'a'.repeat(64),
    'a'.repeat(65),
    'Edition A — Bilateral Pairwise Netting + Sequential Release',
  ];
  for (const vec of testVectors) {
    const expected = createHash('sha256').update(vec, 'utf8').digest('hex');
    assert.equal(E.sha256Utf8(vec), expected, `Pure-JS SHA-256 mismatch on vector length ${vec.length}`);
  }
  for (const [key, pack] of Object.entries(bundle.packs)) {
    const sha = E.sha256Bytes(E.base64ToBytes(pack.base64));
    assert.equal(sha, pack.sha256, `Pure-JS SHA-256 mismatch on ${key}.v5`);
  }
  for (const [name, rec] of Object.entries(bundle.receipts)) {
    const sha = `sha256-${E.sha256Utf8(rec.raw)}`;
    assert.equal(sha, rec.bundleSha256, `Pure-JS SHA-256 mismatch on ${name} receipt`);
  }

  // 2. Verify all forensic scenarios (Ed 1, Ed 2, Swaps A->B & B->A, Truncated, Ed 3, Tampers)
  const ed1 = E.evaluateForensicScenario(bundle, {
    expectedEditionKey: 'edition-a',
    receiptName: 'edition-a',
    suppliedPackKey: 'edition-a',
    tamperMode: 'none',
  });
  assert.equal(ed1.receiptVerified, true);
  assert.equal(ed1.hostExitCode, 0);
  assert.equal(ed1.extractedRules.settlementMode, 'BILATERAL_SEQUENTIAL');
  assert.equal(ed1.extractedRules.reserveFloorCents, 40);

  const ed2 = E.evaluateForensicScenario(bundle, {
    expectedEditionKey: 'edition-b',
    receiptName: 'edition-b',
    suppliedPackKey: 'edition-b',
    tamperMode: 'none',
  });
  assert.equal(ed2.receiptVerified, true);
  assert.equal(ed2.hostExitCode, 0);
  assert.equal(ed2.extractedRules.settlementMode, 'MULTILATERAL_SIMULTANEOUS');
  assert.equal(ed2.extractedRules.reserveFloorCents, 40);

  const swapAB = E.evaluateForensicScenario(bundle, {
    expectedEditionKey: 'edition-b',
    receiptName: 'edition-a',
    suppliedPackKey: 'edition-a',
    tamperMode: 'none',
  });
  assert.equal(swapAB.receiptVerified, true);
  assert.equal(swapAB.hostExitCode, 1);
  assert.equal(swapAB.hostVerdict, 'ABSTAIN');
  assert.equal(swapAB.hostReason, 'PIN_EDITION_MISMATCH');

  const swapBA = E.evaluateForensicScenario(bundle, {
    expectedEditionKey: 'edition-a',
    receiptName: 'edition-b',
    suppliedPackKey: 'edition-b',
    tamperMode: 'none',
  });
  assert.equal(swapBA.receiptVerified, true);
  assert.equal(swapBA.hostExitCode, 1);
  assert.equal(swapBA.hostVerdict, 'ABSTAIN');
  assert.equal(swapBA.hostReason, 'PIN_EDITION_MISMATCH');

  const trunc = E.evaluateForensicScenario(bundle, {
    expectedEditionKey: 'edition-b',
    receiptName: 'edition-b-truncated',
    suppliedPackKey: 'edition-b',
    tamperMode: 'none',
  });
  assert.equal(trunc.receiptVerified, true);
  assert.equal(trunc.hostExitCode, 1);
  assert.equal(trunc.hostVerdict, 'ABSTAIN');
  assert.equal(trunc.hostReason, 'MISSING_REQUIRED_RULE');
  assert.deepEqual([...trunc.missingRuleIds], ['reserve-floor']);

  const ed3 = E.evaluateForensicScenario(bundle, {
    expectedEditionKey: 'edition-incomplete',
    receiptName: 'edition-incomplete',
    suppliedPackKey: 'edition-incomplete',
    tamperMode: 'none',
  });
  assert.equal(ed3.receiptVerified, true);
  assert.equal(ed3.hostExitCode, 1);
  assert.equal(ed3.hostVerdict, 'ABSTAIN');
  assert.equal(ed3.hostReason, 'MISSING_REQUIRED_RULE');
  assert.deepEqual([...ed3.missingRuleIds], ['reserve-floor']);

  for (const vector of [
    { expectedEditionKey: 'edition-a', receiptName: 'edition-a', suppliedPackKey: 'edition-a', tamperMode: 'receipt-root' },
    { expectedEditionKey: 'edition-a', receiptName: 'edition-a', suppliedPackKey: 'edition-a', tamperMode: 'pack-byte' },
    { expectedEditionKey: 'edition-b', receiptName: 'edition-a', suppliedPackKey: 'edition-b', tamperMode: 'none' },
  ]) {
    const res = E.evaluateForensicScenario(bundle, vector);
    assert.equal(res.receiptVerified, false, `Expected tamper/cross-pack verify failure for ${JSON.stringify(vector)}`);
    assert.equal(res.hostExitCode, 1);
    assert.equal(res.hostVerdict, 'ABSTAIN');
    assert.equal(res.hostReason, 'RECEIPT_VERIFY_FAILED');
  }

  // 3. Cross-check browser solver + permutation simulator against Node src/solver.mjs & src/oracle.mjs
  for (const batch of bundle.batches) {
    for (const rules of [ed1.extractedRules, ed2.extractedRules]) {
      const nodeSol = evaluateBatch(batch, rules);
      const browserSol = E.evaluateBatch(batch, rules);
      assert.equal(browserSol.verdict, nodeSol.verdict);
      assert.equal(browserSol.minCreditCents, nodeSol.minCreditCents);
      assert.equal(browserSol.topology, nodeSol.topology);
      assert.deepEqual([...browserSol.postReservesCents], nodeSol.postReservesCents);
      assert.deepEqual([...browserSol.optimalCreditAllocationCents], nodeSol.optimalCreditAllocationCents);

      if (rules.settlementMode === 'BILATERAL_SEQUENTIAL') {
        const nodeOra = oracleEvaluateBatch(batch, rules, { computeMinCredit: false });
        const browserOra = E.simulateSequentialOracle(batch, rules);
        assert.equal(browserOra.totalPermutations, nodeOra.totalPermutations);
        assert.equal(browserOra.validOrderCount, nodeOra.validOrderCount);
      }
    }
  }
});
