import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { digestBytes, digestDomain, inspectKnowledgeImageV5, mountKnowledgeImageV5 } from '@knolo/core';
import { buildViewerHtml, VIEWER_PATH } from './scripts/build-viewer.mjs';
import { oracleEvaluateBatch, oracleVerifyCreditAllocation } from './src/oracle.mjs';
import { CANONICAL_QUERY, extractRulesFromReceipt } from './src/rules.mjs';
import { evaluateBatch } from './src/solver.mjs';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROOF_DIR = path.join(ROOT_DIR, 'proof');

function extractScriptTags(html) {
  const tags = [];
  const re = /<script([^>]*)>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = re.exec(html)) !== null) {
    tags.push({ attrs: match[1], body: match[2] });
  }
  return tags;
}

/**
 * Scan JS source string literals (ignoring comments and regex literals) for mojibake
 * separators (` ? `) or Unicode replacement character (`U+FFFD`).
 */
function findMojibakeInJsStrings(code) {
  const hits = [];
  let i = 0;
  let prevNonSpace = '';
  const regexPreceders = new Set(['(', ',', '=', '!', ':', '?', '&', '|', ';', '{', '[', '\n', '']);
  while (i < code.length) {
    const ch = code[i];
    if (ch === '/' && code[i + 1] === '/') {
      while (i < code.length && code[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      i += 2;
      while (i + 1 < code.length && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '/' && regexPreceders.has(prevNonSpace)) {
      i++;
      let inClass = false;
      while (i < code.length && code[i] !== '\n') {
        if (code[i] === '\\') {
          i += 2;
          continue;
        }
        if (code[i] === '[') inClass = true;
        else if (code[i] === ']') inClass = false;
        else if (code[i] === '/' && !inClass) {
          i++;
          while (i < code.length && /[gimsuyd]/.test(code[i])) i++;
          break;
        }
        i++;
      }
      prevNonSpace = ')';
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      let j = i + 1;
      let str = '';
      while (j < code.length && code[j] !== quote && (quote === '`' || code[j] !== '\n')) {
        if (code[j] === '\\' && j + 1 < code.length) {
          str += code[j] + code[j + 1];
          j += 2;
        } else {
          str += code[j++];
        }
      }
      if (str.includes(' ? ') || str.includes('\uFFFD')) {
        hits.push(str);
      }
      i = j + 1;
      prevNonSpace = ')';
      continue;
    }
    if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
      prevNonSpace = ch;
    }
    i++;
  }
  return hits;
}

function loadEngineFromHtml(html) {
  const scripts = extractScriptTags(html);
  const jsScripts = scripts.filter((t) => !/type=["']application\/json["']/i.test(t.attrs));
  assert.equal(jsScripts.length, 2, 'Expected exactly 2 inline JS script blocks (#knolo-engine and #knolo-ui)');

  for (let i = 0; i < jsScripts.length; i++) {
    new vm.Script(jsScripts[i].body, { filename: `index.html#js-${i + 1}` });
    new Function(jsScripts[i].body);
  }

  const bundleTag = scripts.find((t) => /id=["']knolo-proof-bundle["']/.test(t.attrs));
  assert.ok(bundleTag, 'index.html missing #knolo-proof-bundle JSON script');
  const bundle = JSON.parse(bundleTag.body);

  const engineScript = scripts.find((t) => /id=["']knolo-engine["']/.test(t.attrs));
  const ctx = vm.createContext({
    Uint8Array,
    Uint32Array,
    Int16Array,
    TextEncoder,
    TextDecoder,
    Array,
    Object,
    Number,
    Math,
    JSON,
    String,
    Boolean,
    Error,
    RegExp,
    Set,
    Map,
  });
  ctx.globalThis = ctx;
  new vm.Script(engineScript.body, { filename: 'knolo-engine' }).runInContext(ctx);
  assert.ok(ctx.__KNOLO_ENGINE__, '#knolo-engine failed to export __KNOLO_ENGINE__');
  return { E: ctx.__KNOLO_ENGINE__, bundle, jsScripts };
}

test('Offline forensic viewer index.html exists, uses LF endings, and matches deterministic build byte-for-byte', async () => {
  const [diskHtml, builtHtml] = await Promise.all([
    readFile(VIEWER_PATH, 'utf8'),
    buildViewerHtml(),
  ]);
  assert.ok(diskHtml.length > 50_000, 'index.html appears unexpectedly small');
  assert.equal((diskHtml.match(/\r/g) || []).length, 0, 'index.html must use strict LF line endings');
  assert.equal(
    diskHtml,
    builtHtml,
    'index.html is out of sync with proof/, batches/, and scripts/viewer-template.html (run npm run build:viewer)'
  );
});

test('Offline forensic viewer enforces strict CSP, zero external requests, zero mojibake, and unified Edition A/B/Incomplete terminology', async () => {
  const html = await readFile(VIEWER_PATH, 'utf8');

  // Strict CSP forbidding all network/external loads
  assert.ok(
    html.includes('<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\';">'),
    'index.html must include strict offline Content-Security-Policy meta tag'
  );

  // Zero http:// or https:// anywhere in index.html
  assert.equal(/https?:\/\//i.test(html), false, 'index.html must contain zero http:// or https:// external URLs');
  assert.equal(/<script[^>]*\bsrc\s*=/i.test(html), false, 'index.html must not load external scripts');
  assert.equal(/<link\b/i.test(html), false, 'index.html must not contain <link> stylesheet/font tags');
  assert.equal(/<(?:img|iframe|audio|video|source)\b[^>]*\bsrc\s*=/i.test(html), false, 'index.html must not load external media');
  assert.equal(/@import\b/i.test(html), false, 'index.html must not contain CSS @import');
  assert.equal(/\bfetch\s*\(/i.test(html), false, 'index.html must not call fetch()');
  assert.equal(/\bXMLHttpRequest\b/i.test(html), false, 'index.html must not use XMLHttpRequest');
  assert.equal(/\bWebSocket\b/i.test(html), false, 'index.html must not use WebSocket');
  assert.equal(/\bEventSource\b/i.test(html), false, 'index.html must not use EventSource');
  assert.equal(/\bsendBeacon\b/i.test(html), false, 'index.html must not call sendBeacon');

  // Zero U+FFFD or mojibake " ? " separators anywhere in HTML or JS string literals
  assert.equal(html.includes('\uFFFD'), false, 'index.html must contain zero U+FFFD replacement characters');
  const nonScriptHtml = html.replace(/<script[\s\S]*?<\/script>/gi, '');
  assert.equal(nonScriptHtml.includes(' ? '), false, 'Non-script HTML must contain zero " ? " mojibake');
  for (const tag of extractScriptTags(html)) {
    if (/application\/json/i.test(tag.attrs)) {
      assert.equal(tag.body.includes(' ? '), false, 'Embedded proof bundle JSON must contain zero " ? " mojibake');
      assert.equal(tag.body.includes('\uFFFD'), false, 'Embedded proof bundle JSON must contain zero U+FFFD');
      continue;
    }
    const hits = findMojibakeInJsStrings(tag.body);
    assert.deepEqual(hits, [], `Found mojibake " ? " or U+FFFD inside JS string literals: ${JSON.stringify(hits)}`);
  }
  // Sanity-check that our mojibake scanner genuinely catches injected single, double, and template literal mojibake
  assert.equal(findMojibakeInJsStrings("var x = 'R=' + r + 'c ? h=' + h;").length, 1);
  assert.equal(findMojibakeInJsStrings('var y = `a ? b`;').length, 1);

  // Unified terminology: strictly Edition A / Edition B / Edition Incomplete (no Edition 1/2/3)
  assert.equal(/\bEd(?:ition)?\s*[123]\b/i.test(html), false, 'index.html must not use Edition 1/2/3 or Ed 1/2/3');
});

test('Every embedded SHA-256 pin, stateRoot, .v5 pack, receipt, and batch matches proof/ byte-for-byte with zero dead duplicate JSON', async () => {
  const html = await readFile(VIEWER_PATH, 'utf8');
  const { bundle } = loadEngineFromHtml(html);

  // Dead duplicate fields must stay stripped
  assert.equal(bundle.output, undefined, 'Embedded bundle must not duplicate proof/output.json');

  const [diskPins, diskOutput] = await Promise.all([
    readFile(path.join(PROOF_DIR, 'pins.json'), 'utf8').then(JSON.parse),
    readFile(path.join(PROOF_DIR, 'output.json'), 'utf8').then(JSON.parse),
  ]);

  assert.deepEqual(bundle.pins, diskPins, 'Embedded pins drifted from proof/pins.json');

  // Verify every .v5 image byte-for-byte
  for (const [editionKey, pin] of Object.entries(diskPins.editions)) {
    const embeddedPack = bundle.packs[editionKey];
    assert.ok(embeddedPack, `Missing embedded pack ${editionKey}`);
    const diskBytes = await readFile(path.join(ROOT_DIR, pin.pack));
    const decodedBytes = Buffer.from(embeddedPack.base64, 'base64');
    assert.equal(Buffer.compare(decodedBytes, diskBytes), 0, `${editionKey}: embedded .v5 bytes differ from disk`);
    assert.equal(embeddedPack.objects, undefined, `${editionKey}: pack must not duplicate pre-extracted objects JSON (mounted live from .v5 bytes)`);
    assert.equal(embeddedPack.sha256, pin.sha256);
    assert.equal(embeddedPack.stateRoot, pin.stateRoot);
    assert.equal(embeddedPack.bytes, diskBytes.length);
  }

  // Verify every receipt raw text, verify output, cite output, and bundleSha256 byte-for-byte
  for (const [receiptName, recMeta] of Object.entries(diskOutput.receipts)) {
    const embeddedRec = bundle.receipts[receiptName];
    assert.ok(embeddedRec, `Missing embedded receipt ${receiptName}`);
    assert.equal(embeddedRec.bundle, undefined, `${receiptName}: embedded receipt must not duplicate parsed bundle alongside raw`);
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
  assert.equal(bundle.proofSpace.adversarialChecks.hostReceiptGuardChecks, 14);
});

test('Live pure-JS .v5 binary superblock + KSEG + commit/stateRoot verifier matches @knolo/core and rejects every binary mutation', async () => {
  const html = await readFile(VIEWER_PATH, 'utf8');
  const { E, bundle } = loadEngineFromHtml(html);

  for (const [key, pack] of Object.entries(bundle.packs)) {
    const bytes = E.base64ToBytes(pack.base64);
    const coreInfo = inspectKnowledgeImageV5(bytes);
    const coreMounted = mountKnowledgeImageV5(bytes);
    const browserInfo = E.verifyKnowledgeImageV5Binary(bytes);

    assert.equal(browserInfo.ok, true, `${key}: browser .v5 verifier failed: ${browserInfo.error}`);
    assert.equal(browserInfo.activeSuperblock, coreInfo.activeSuperblock);
    assert.equal(browserInfo.stateRoot, coreInfo.stateRoot);
    assert.equal(browserInfo.commitDigest, coreInfo.commitDigest);
    assert.equal(browserInfo.commit.objectRoot, coreMounted.commit.objectRoot);
    assert.equal(browserInfo.commit.eventRoot, coreMounted.commit.eventRoot);
    assert.equal(browserInfo.commit.policyRoot, coreMounted.commit.policyRoot);
    assert.equal(browserInfo.objectCount, coreMounted.objects.length);
    assert.equal(browserInfo.eventCount, coreMounted.events.length);
    assert.equal(browserInfo.segments.length, coreInfo.segments.length);
    for (let i = 0; i < coreInfo.segments.length; i++) {
      assert.equal(browserInfo.segments[i].kind, coreInfo.segments[i].kind);
      assert.equal(browserInfo.segments[i].offset, coreInfo.segments[i].offset);
      assert.equal(browserInfo.segments[i].length, coreInfo.segments[i].length);
      assert.equal(browserInfo.segments[i].payloadLength, coreInfo.segments[i].payloadLength);
      assert.equal(browserInfo.segments[i].digest, coreInfo.segments[i].digest);
    }
    // Live-mounted objects directly from .v5 bytes must match @knolo/core byte-for-byte
    for (const obj of coreMounted.objects) {
      const bObj = browserInfo.objects[obj.id];
      assert.ok(bObj, `${key}: browser live mount missing object ${obj.id}`);
      assert.equal(bObj.kind, obj.kind);
      assert.equal(bObj.byteLength, obj.bytes.length);
      assert.equal(bObj.content, Buffer.from(obj.bytes).toString('utf8'));
    }

    // Mutate header magic
    const badMagic = bytes.slice();
    badMagic[0] ^= 0x01;
    assert.equal(E.verifyKnowledgeImageV5Binary(badMagic).ok, false, `${key}: corrupted magic must fail`);

    // Mutate superblock A byte (inside bytes 16..112 protected by knolo:superblock:v1)
    const badSb = bytes.slice();
    badSb[16 + 40] ^= 0x01;
    assert.equal(E.verifyKnowledgeImageV5Binary(badSb).ok, false, `${key}: corrupted superblock must fail`);

    // Mutate each of the 3 KSEG segment payloads (OBJECT, EVENT, COMMIT)
    for (const seg of coreInfo.segments) {
      const badSeg = bytes.slice();
      badSeg[seg.offset + 48 + Math.min(10, seg.payloadLength - 1)] ^= 0x01;
      assert.equal(
        E.verifyKnowledgeImageV5Binary(badSeg).ok,
        false,
        `${key}: corrupted KSEG kind=${seg.kind} payload must fail`
      );
    }

    // Adversarial forged OBJECT & EVENT KSEG segments with recomputed KSEG header digest (COMMIT untouched)
    for (const forgedKind of [1, 2]) {
      const seg = coreInfo.segments.find((s) => s.kind === forgedKind);
      const forged = bytes.slice();
      forged[seg.offset + 48 + Math.min(10, seg.payloadLength - 1)] ^= 0xff;
      const newPayload = forged.subarray(seg.offset + 48, seg.offset + seg.length);
      forged.set(digestBytes(digestDomain('segment', newPayload)), seg.offset + 16);
      assert.throws(() => inspectKnowledgeImageV5(forged), /commit segment digest mismatch/);
      const res = E.verifyKnowledgeImageV5Binary(forged);
      assert.equal(res.ok, false, `${key}: forged KSEG kind=${forgedKind} with updated header digest must fail`);
      assert.match(res.error, /commit segment digest mismatch/i);
    }

    // Mutate segment flags to non-zero (VQF1) -> fail closed
    const badFlags = bytes.slice();
    badFlags[coreInfo.segments[0].offset + 6] = 1;
    assert.equal(E.verifyKnowledgeImageV5Binary(badFlags).ok, false, `${key}: non-zero segment flags must fail`);

    // Truncated image -> fail closed
    assert.equal(E.verifyKnowledgeImageV5Binary(bytes.slice(0, 100)).ok, false, `${key}: truncated image must fail`);

    // Trailing byte -> alignment check fails
    const withTail = new Uint8Array(bytes.length + 1);
    withTail.set(bytes, 0);
    assert.equal(E.verifyKnowledgeImageV5Binary(withTail).ok, false, `${key}: trailing byte must fail`);
  }
});

test('Embedded browser SHA-256, fail-closed host gates, and adversarial receipt mutations match Node src/rules.mjs', async () => {
  const html = await readFile(VIEWER_PATH, 'utf8');
  const { E, bundle } = loadEngineFromHtml(html);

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

  // 2. Verify all forensic scenarios (Edition A, Edition B, Swaps A->B & B->A, Truncated, Edition Incomplete, Tampers)
  const edA = E.evaluateForensicScenario(bundle, {
    expectedEditionKey: 'edition-a',
    receiptName: 'edition-a',
    suppliedPackKey: 'edition-a',
    tamperMode: 'none',
  });
  assert.equal(edA.receiptVerified, true);
  assert.equal(edA.v5Live.ok, true);
  assert.equal(edA.liveStateRoot, bundle.packs['edition-a'].stateRoot);
  assert.equal(edA.hostExitCode, 0);
  assert.equal(edA.extractedRules.settlementMode, 'BILATERAL_SEQUENTIAL');
  assert.equal(edA.extractedRules.reserveFloorCents, 40);

  const edB = E.evaluateForensicScenario(bundle, {
    expectedEditionKey: 'edition-b',
    receiptName: 'edition-b',
    suppliedPackKey: 'edition-b',
    tamperMode: 'none',
  });
  assert.equal(edB.receiptVerified, true);
  assert.equal(edB.v5Live.ok, true);
  assert.equal(edB.liveStateRoot, bundle.packs['edition-b'].stateRoot);
  assert.equal(edB.hostExitCode, 0);
  assert.equal(edB.extractedRules.settlementMode, 'MULTILATERAL_SIMULTANEOUS');
  assert.equal(edB.extractedRules.reserveFloorCents, 40);

  for (const [exp, rec, pack] of [
    ['edition-b', 'edition-a', 'edition-a'],
    ['edition-a', 'edition-b', 'edition-b'],
  ]) {
    const swap = E.evaluateForensicScenario(bundle, {
      expectedEditionKey: exp,
      receiptName: rec,
      suppliedPackKey: pack,
      tamperMode: 'none',
    });
    assert.equal(swap.receiptVerified, true);
    assert.equal(swap.hostExitCode, 1);
    assert.equal(swap.hostVerdict, 'ABSTAIN');
    assert.equal(swap.hostReason, 'PIN_EDITION_MISMATCH');
  }

  for (const [exp, rec, pack] of [
    ['edition-b', 'edition-b-truncated', 'edition-b'],
    ['edition-incomplete', 'edition-incomplete', 'edition-incomplete'],
  ]) {
    const inc = E.evaluateForensicScenario(bundle, {
      expectedEditionKey: exp,
      receiptName: rec,
      suppliedPackKey: pack,
      tamperMode: 'none',
    });
    assert.equal(inc.receiptVerified, true);
    assert.equal(inc.hostExitCode, 1);
    assert.equal(inc.hostVerdict, 'ABSTAIN');
    assert.equal(inc.hostReason, 'MISSING_REQUIRED_RULE');
    assert.deepEqual([...inc.missingRuleIds], ['reserve-floor']);
  }

  // Tamper and cross-pack vectors must short-circuit Gate 1 with empty inspectedChunks & honest verbatim CLI stderr
  const tamperRoot = E.evaluateForensicScenario(bundle, {
    expectedEditionKey: 'edition-a',
    receiptName: 'edition-a',
    suppliedPackKey: 'edition-a',
    tamperMode: 'receipt-root',
  });
  assert.equal(tamperRoot.receiptVerified, false);
  assert.equal(tamperRoot.hostExitCode, 1);
  assert.equal(tamperRoot.hostReason, 'RECEIPT_VERIFY_FAILED');
  assert.equal(tamperRoot.inspectedChunks.length, 0);
  assert.equal(tamperRoot.retrievedRuleIds.length, 0);
  assert.equal(tamperRoot.cliErrorReport.exitCode, 1);
  assert.equal(tamperRoot.cliErrorReport.stderr, 'knolo: Receipt bundle query result mismatch: V5 query result root mismatch.');

  const tamperByte = E.evaluateForensicScenario(bundle, {
    expectedEditionKey: 'edition-a',
    receiptName: 'edition-a',
    suppliedPackKey: 'edition-a',
    tamperMode: 'pack-byte',
  });
  assert.equal(tamperByte.receiptVerified, false);
  assert.equal(tamperByte.v5Live.ok, false);
  assert.equal(tamperByte.liveStateRoot, null);
  assert.equal(tamperByte.hostExitCode, 1);
  assert.equal(tamperByte.hostReason, 'RECEIPT_VERIFY_FAILED');
  assert.equal(tamperByte.inspectedChunks.length, 0);
  assert.equal(tamperByte.cliErrorReport.exitCode, 1);
  assert.equal(tamperByte.cliErrorReport.stderr, 'knolo: Receipt bundle pack byte digest mismatch.');

  const crossPack = E.evaluateForensicScenario(bundle, {
    expectedEditionKey: 'edition-b',
    receiptName: 'edition-a',
    suppliedPackKey: 'edition-b',
    tamperMode: 'none',
  });
  assert.equal(crossPack.receiptVerified, false);
  assert.equal(crossPack.hostExitCode, 1);
  assert.equal(crossPack.hostReason, 'RECEIPT_VERIFY_FAILED');
  assert.equal(crossPack.inspectedChunks.length, 0);
  assert.equal(crossPack.cliErrorReport.exitCode, 1);
  assert.equal(crossPack.cliErrorReport.stderr, 'knolo: Receipt bundle pack byte digest mismatch.');

  // 3. Adversarial receipt mutations on validateReceiptAndExtractRules vs Node src/rules.mjs
  const edBPack = bundle.packs['edition-b'];
  const edBBytes = await readFile(path.join(PROOF_DIR, 'edition-b.v5'));
  const edBLive = E.verifyKnowledgeImageV5Binary(E.base64ToBytes(edBPack.base64));
  assert.equal(edBLive.ok, true);
  const edBObjects = Object.assign({}, edBLive.objects);
  const edBPin = { edition: 'edition-b', sha256: edBPack.sha256, stateRoot: edBPack.stateRoot };
  const baseBundle = JSON.parse(bundle.receipts['edition-b'].raw);

  const mutations = [
    {
      name: 'unknown returned objectId (no fail-open continue!)',
      mutate: (b) => {
        const fakeId = 'sha256-' + 'f'.repeat(64);
        b.receipt.authorization.allowedHits[0].objectId = fakeId;
        b.receipt.returned[0].objectId = fakeId;
      },
      expectedReason: 'UNKNOWN_RETURNED_OBJECT',
    },
    {
      name: 'unauthorized returned objectId',
      mutate: (b) => { b.receipt.returned[0].objectId = 'sha256-' + '0'.repeat(64); },
      expectedReason: 'UNAUTHORIZED_RETURNED_SPAN',
    },
    {
      name: 'duplicate returned span',
      mutate: (b) => { b.receipt.returned[1] = { ...b.receipt.returned[0] }; },
      expectedReason: 'DUPLICATE_RETURNED_SPAN',
    },
    {
      name: 'duplicate allowedHits entry',
      mutate: (b) => { b.receipt.authorization.allowedHits[1] = { ...b.receipt.authorization.allowedHits[0] }; },
      expectedReason: 'DUPLICATE_ALLOWED_HIT',
    },
    {
      name: 'returned vs allowedHits count mismatch',
      mutate: (b) => { b.receipt.returned.pop(); },
      expectedReason: 'RETURNED_AUTH_COUNT_MISMATCH',
    },
    {
      name: 'truncated span [0, 0]',
      mutate: (b) => { b.receipt.returned[0].end = 0; },
      expectedReason: 'TRUNCATED_OBJECT_SPAN',
    },
    {
      name: 'query mismatch',
      mutate: (b) => { b.receipt.query = 'unrelated query'; },
      expectedReason: 'QUERY_MISMATCH',
    },
    {
      name: 'match mode downgraded to any',
      mutate: (b) => { b.receipt.match = 'any'; },
      expectedReason: 'MATCH_MODE_MISMATCH',
    },
    {
      name: 'plan term phrase flag set to true',
      mutate: (b) => { b.receipt.queryResult.plan.textQuery.terms[0].phrase = true; },
      expectedReason: 'PLAN_QUERY_MISMATCH',
    },
    {
      name: 'non-empty plan filters',
      mutate: (b) => { b.receipt.queryResult.plan.filters = [{ field: 'scope', op: 'eq', value: 'files' }]; },
      expectedReason: 'PLAN_FILTER_UNSUPPORTED',
    },
    {
      name: 'non-empty deniedHits',
      mutate: (b) => { b.receipt.authorization.deniedHits = [{ objectId: 'sha256-' + '1'.repeat(64), kind: 'chunk' }]; },
      expectedReason: 'POLICY_DENIED_HITS',
    },
    {
      name: 'authorization decision deny',
      mutate: (b) => { b.receipt.authorization.decision = 'deny'; },
      expectedReason: 'RECEIPT_DECISION_NOT_ALLOW',
    },
    {
      name: 'inner receipt byteSha256 mismatch',
      mutate: (b) => { b.receipt.byteSha256 = '0'.repeat(64); },
      expectedReason: 'RECEIPT_INNER_PIN_MISMATCH',
    },
  ];

  for (const tc of mutations) {
    const mutated = structuredClone(baseBundle);
    tc.mutate(mutated);
    const nodeRes = extractRulesFromReceipt(mutated, edBBytes, { expectedPin: edBPin, verifyBundle: false });
    const browserRes = E.validateReceiptAndExtractRules(
      mutated,
      edBObjects,
      edBPack.sha256,
      edBPack.stateRoot,
      edBPin,
      CANONICAL_QUERY
    );
    assert.equal(nodeRes.ok, false, `${tc.name}: Node must reject`);
    assert.equal(browserRes.ok, false, `${tc.name}: Browser must reject`);
    assert.equal(nodeRes.reason, tc.expectedReason, `${tc.name}: unexpected Node reason`);
    assert.equal(browserRes.reason, tc.expectedReason, `${tc.name}: browser reason drifted from Node`);
  }

  // Synthetic chunk-level adversarial checks (including Object.prototype property names!)
  const firstObjId = baseBundle.receipt.returned[0].objectId;
  const origObj = edBObjects[firstObjId];
  const makeMutatedObjects = (newContent) => {
    const copy = structuredClone(edBObjects);
    const byteLen = Buffer.byteLength(newContent, 'utf8');
    copy[firstObjId] = { byteLength: byteLen, content: newContent };
    const bCopy = structuredClone(baseBundle);
    bCopy.receipt.returned[0].end = byteLen;
    return { objects: copy, bundleObj: bCopy };
  };

  for (const rogueRuleId of ['custom-rogue-rule', 'toString', 'constructor', '__proto__']) {
    const { objects, bundleObj } = makeMutatedObjects(origObj.content.replace(/RULE_ID:\s*\S+/, `RULE_ID: ${rogueRuleId}`));
    const res = E.validateReceiptAndExtractRules(bundleObj, objects, edBPack.sha256, edBPack.stateRoot, edBPin, CANONICAL_QUERY);
    assert.equal(res.ok, false, `RULE_ID=${rogueRuleId} must fail closed`);
    assert.equal(res.reason, 'UNSUPPORTED_RULE_ID', `RULE_ID=${rogueRuleId} must return UNSUPPORTED_RULE_ID`);
  }
  {
    const secondObjId = baseBundle.receipt.returned[1].objectId;
    const { objects, bundleObj } = makeMutatedObjects(origObj.content.replace(/EDITION_ID:\s*\S+/, 'EDITION_ID: rogue-edition-9999'));
    assert.ok(secondObjId);
    const res = E.validateReceiptAndExtractRules(bundleObj, objects, edBPack.sha256, edBPack.stateRoot, edBPin, CANONICAL_QUERY);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'INCONSISTENT_EDITION_RULES');
  }
  {
    const secondRuleId = E.parseRuleChunk(edBObjects[baseBundle.receipt.returned[1].objectId].content).ruleId;
    const { objects, bundleObj } = makeMutatedObjects(origObj.content.replace(/RULE_ID:\s*\S+/, `RULE_ID: ${secondRuleId}`));
    const res = E.validateReceiptAndExtractRules(bundleObj, objects, edBPack.sha256, edBPack.stateRoot, edBPin, CANONICAL_QUERY);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'DUPLICATE_RULE_ID');
  }
  {
    // Prototype-property SETTLEMENT_MODE (constructor / toString) must fail closed with INVALID_RULE_DIRECTIVES
    const modeIdx = baseBundle.receipt.returned.findIndex(
      (s) => E.parseRuleChunk(edBObjects[s.objectId].content).ruleId === 'settlement-mode'
    );
    const modeId = baseBundle.receipt.returned[modeIdx].objectId;
    for (const badMode of ['constructor', 'toString', 'UNKNOWN_MODE']) {
      const copy = structuredClone(edBObjects);
      const mutatedText = copy[modeId].content.replace(/SETTLEMENT_MODE:\s*\S+/, `SETTLEMENT_MODE: ${badMode}`);
      const byteLen = Buffer.byteLength(mutatedText, 'utf8');
      copy[modeId] = { byteLength: byteLen, content: mutatedText };
      const bCopy = structuredClone(baseBundle);
      bCopy.receipt.returned[modeIdx].end = byteLen;
      const res = E.validateReceiptAndExtractRules(bCopy, copy, edBPack.sha256, edBPack.stateRoot, edBPin, CANONICAL_QUERY);
      assert.equal(res.ok, false, `SETTLEMENT_MODE=${badMode} must fail closed`);
      assert.equal(res.reason, 'INVALID_RULE_DIRECTIVES');
    }
  }
  {
    // Locate reserve-floor chunk and set MAX_SINGLE_LEG_CENTS: 0 -> INVALID_RULE_DIRECTIVES
    const floorIdx = baseBundle.receipt.returned.findIndex(
      (s) => E.parseRuleChunk(edBObjects[s.objectId].content).ruleId === 'reserve-floor'
    );
    const floorId = baseBundle.receipt.returned[floorIdx].objectId;
    const copy = structuredClone(edBObjects);
    const mutatedText = copy[floorId].content.replace(/MAX_SINGLE_LEG_CENTS:\s*\S+/, 'MAX_SINGLE_LEG_CENTS: 0');
    const byteLen = Buffer.byteLength(mutatedText, 'utf8');
    copy[floorId] = { byteLength: byteLen, content: mutatedText };
    const bCopy = structuredClone(baseBundle);
    bCopy.receipt.returned[floorIdx].end = byteLen;
    const res = E.validateReceiptAndExtractRules(bCopy, copy, edBPack.sha256, edBPack.stateRoot, edBPin, CANONICAL_QUERY);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'INVALID_RULE_DIRECTIVES');
  }
});

test('Browser solver & oracle match Node src/solver.mjs & src/oracle.mjs on outputs, witness verification, and fail-closed errors', async () => {
  const html = await readFile(VIEWER_PATH, 'utf8');
  const { E, bundle } = loadEngineFromHtml(html);

  const edA = E.evaluateForensicScenario(bundle, {
    expectedEditionKey: 'edition-a',
    receiptName: 'edition-a',
    suppliedPackKey: 'edition-a',
    tamperMode: 'none',
  }).extractedRules;
  const edB = E.evaluateForensicScenario(bundle, {
    expectedEditionKey: 'edition-b',
    receiptName: 'edition-b',
    suppliedPackKey: 'edition-b',
    tamperMode: 'none',
  }).extractedRules;

  // Output + witness parity across all 4 committed batches and both editions
  for (const batch of bundle.batches) {
    for (const rules of [edA, edB]) {
      const nodeSol = evaluateBatch(batch, rules);
      const browserSol = E.evaluateBatch(batch, rules);
      assert.equal(browserSol.verdict, nodeSol.verdict);
      assert.equal(browserSol.minCreditCents, nodeSol.minCreditCents);
      assert.equal(browserSol.topology, nodeSol.topology);
      assert.deepEqual([...browserSol.postReservesCents], nodeSol.postReservesCents);
      assert.deepEqual([...browserSol.optimalCreditAllocationCents], nodeSol.optimalCreditAllocationCents);

      const nodeWitness = oracleVerifyCreditAllocation(batch, rules, nodeSol.optimalCreditAllocationCents);
      const browserWitness = E.oracleVerifyCreditAllocation(batch, rules, browserSol.optimalCreditAllocationCents);
      assert.equal(browserWitness.feasible, nodeWitness.feasible);
      assert.equal(browserWitness.feasible, true);

      if (rules.settlementMode === 'BILATERAL_SEQUENTIAL') {
        const nodeOra = oracleEvaluateBatch(batch, rules, { computeMinCredit: false });
        const browserOra = E.simulateSequentialOracle(batch, rules);
        assert.equal(browserOra.verdict, nodeOra.verdict);
        assert.equal(browserOra.totalPermutations, nodeOra.totalPermutations);
        assert.equal(browserOra.validOrderCount, nodeOra.validOrderCount);
      } else {
        const nodeOra = oracleEvaluateBatch(batch, rules, { computeMinCredit: false });
        const browserOra = E.oracleEvaluateMultilateral(batch, rules);
        assert.equal(browserOra.verdict, nodeOra.verdict);
      }
    }
  }

  // Untouched bank below floor with 0 legs must be classified BLOCKED_SOLVENCY (0 valid orders)
  const zeroLegBelowFloor = {
    batchId: 'ZERO-LEG-DEFICIT',
    kind: 'three-bank-matrix',
    members: ['A', 'B', 'C'],
    reservesCents: [100, 100, 10],
    matrixCents: [[0, 0, 0], [0, 0, 0], [0, 0, 0]],
  };
  assert.equal(E.evaluateBatch(zeroLegBelowFloor, edA).verdict, 'BLOCKED_SOLVENCY');
  assert.equal(E.simulateSequentialOracle(zeroLegBelowFloor, edA).verdict, 'BLOCKED_SOLVENCY');
  assert.equal(E.simulateSequentialOracle(zeroLegBelowFloor, edA).validOrderCount, 0);

  // Error parity: invalid batches & rule invariants must throw in BOTH Node and browser engine
  const invalidBatchCases = [
    { batch: { kind: 'three-bank-matrix', members: ['A', 'A', 'C'], reservesCents: [100, 100, 100], matrixCents: [[0, 0, 0], [0, 0, 0], [0, 0, 0]] }, rules: edA },
    { batch: { kind: 'three-bank-matrix', members: [' ', 'B', 'C'], reservesCents: [100, 100, 100], matrixCents: [[0, 0, 0], [0, 0, 0], [0, 0, 0]] }, rules: edA },
    { batch: { batchId: '   ', kind: 'three-bank-matrix', members: ['A', 'B', 'C'], reservesCents: [100, 100, 100], matrixCents: [[0, 0, 0], [0, 0, 0], [0, 0, 0]] }, rules: edA },
    { batch: { kind: 'three-bank-matrix', members: ['A', 'B', 'C'], reservesCents: [100, 100, 100], matrixCents: [[0, 1_000_001, 0], [0, 0, 0], [0, 0, 0]] }, rules: edA },
    { batch: { kind: 'three-bank-matrix', members: ['A', 'B', 'C'], reservesCents: [100, 100, 100], matrixCents: [[0, -1, 0], [0, 0, 0], [0, 0, 0]] }, rules: edA },
    { batch: { kind: 'three-bank-matrix', members: ['A', 'B', 'C'], reservesCents: [100.5, 100, 100], matrixCents: [[0, 0, 0], [0, 0, 0], [0, 0, 0]] }, rules: edA },
    { batch: { kind: 'three-bank-matrix', members: ['A', 'B', 'C'], reservesCents: [Number.MAX_SAFE_INTEGER, 100, 100], matrixCents: [[0, 0, 0], [10, 0, 0], [0, 0, 0]] }, rules: edA },
    { batch: { kind: 'three-bank-matrix', members: ['A', 'B', 'C'], reservesCents: [100, 100, 100], matrixCents: [[0, 0, 0], [0, 0, 0], [0, 0, 0]] }, rules: { ...edA, openingFloorRequired: false } },
    { batch: { kind: 'three-bank-matrix', members: ['A', 'B', 'C'], reservesCents: [100, 100, 100], matrixCents: [[0, 0, 0], [0, 0, 0], [0, 0, 0]] }, rules: { ...edA, settlementMode: 'toString' } },
    { batch: { kind: 'three-bank-matrix', members: ['A', 'B', 'C'], reservesCents: [100, 100, 100], matrixCents: [[0, 0, 0], [0, 0, 0], [0, 0, 0]] }, rules: { ...edA, settlementMode: 'constructor' } },
  ];
  for (const tc of invalidBatchCases) {
    assert.throws(() => evaluateBatch(tc.batch, tc.rules));
    assert.throws(() => E.evaluateBatch(tc.batch, tc.rules));
  }

  // Oracle k <= 8 permutation guard must reject 9-leg ring cleanly
  const nineBankRing = {
    batchId: 'NINE-BANK-GUARD',
    kind: 'ring',
    members: ['B0', 'B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8'],
    reservesCents: [100, 100, 100, 100, 100, 100, 100, 100, 100],
    ringLegsCents: [10, 10, 10, 10, 10, 10, 10, 10, 10],
  };
  assert.throws(() => oracleEvaluateBatch(nineBankRing, edA, { computeMinCredit: false }), /exceeds safe bound/);
  assert.throws(() => E.simulateSequentialOracle(nineBankRing, edA), /exceeds safe bound/);
});
