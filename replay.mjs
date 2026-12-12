import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ROOT_DIR,
  StdioMcpClient,
  buildAndExportEdition,
  cliReceiptCite,
  cliReceiptExport,
  cliReceiptVerify,
  runNode,
} from './src/knolo-harness.mjs';
import { CANONICAL_QUERY, parseRuleChunk, sha256Hex } from './src/rules.mjs';

const PACKS_DIR = path.join(ROOT_DIR, 'packs');
const PROOF_DIR = path.join(ROOT_DIR, 'proof');
const PINS_PATH = path.join(PROOF_DIR, 'pins.json');
const OUTPUT_PATH = path.join(PROOF_DIR, 'output.json');
const HOST_SCRIPT = path.join(ROOT_DIR, 'host.mjs');
const FLAGSHIP_BATCH = path.join(ROOT_DIR, 'batches', 'flagship-ring.json');

const EDITION_SPECS = [
  {
    key: 'edition-a',
    editionId: 'bilateral-sequential-2026',
    title: 'Edition A — Bilateral Pairwise Netting + Sequential Release',
    notesDir: path.join(PACKS_DIR, 'edition-a'),
    packFile: 'edition-a.v5',
    policyFile: 'edition-a.policy.json',
    expectedChunks: 3,
  },
  {
    key: 'edition-b',
    editionId: 'multilateral-ring-2026',
    title: 'Edition B — Simultaneous Multilateral Ring Netting',
    notesDir: path.join(PACKS_DIR, 'edition-b'),
    packFile: 'edition-b.v5',
    policyFile: 'edition-b.policy.json',
    expectedChunks: 3,
  },
  {
    key: 'edition-incomplete',
    editionId: 'multilateral-incomplete-2026',
    title: 'Edition Incomplete — Draft Omitting Reserve Floor Rule',
    notesDir: path.join(PACKS_DIR, 'edition-incomplete'),
    packFile: 'edition-incomplete.v5',
    policyFile: 'edition-incomplete.policy.json',
    expectedChunks: 2,
  },
];

const RECEIPT_SPECS = [
  {
    name: 'edition-a',
    editionKey: 'edition-a',
    bundleFile: 'edition-a.receipt.json',
    limit: 5,
    expectedHitCount: 3,
    expectedRuleIds: ['conservation-verdicts', 'reserve-floor', 'settlement-mode'],
    expectedMissingRuleIds: [],
  },
  {
    name: 'edition-b',
    editionKey: 'edition-b',
    bundleFile: 'edition-b.receipt.json',
    limit: 5,
    expectedHitCount: 3,
    expectedRuleIds: ['conservation-verdicts', 'reserve-floor', 'settlement-mode'],
    expectedMissingRuleIds: [],
  },
  {
    name: 'edition-b-truncated',
    editionKey: 'edition-b',
    bundleFile: 'edition-b-truncated.receipt.json',
    limit: 2,
    expectedHitCount: 2,
    expectedRuleIds: ['conservation-verdicts', 'settlement-mode'],
    expectedMissingRuleIds: ['reserve-floor'],
  },
  {
    name: 'edition-incomplete',
    editionKey: 'edition-incomplete',
    bundleFile: 'edition-incomplete.receipt.json',
    limit: 5,
    expectedHitCount: 2,
    expectedRuleIds: ['conservation-verdicts', 'settlement-mode'],
    expectedMissingRuleIds: ['reserve-floor'],
  },
];

async function runMultiEditionMcpSession(editionMounts, auditDir, workDir) {
  await mkdir(auditDir, { recursive: true });
  const mcpConfigPath = path.join(workDir, 'knolo-mcp.json');
  const mcpConfig = {
    agentId: 'clearing-verifier',
    sessionId: 'knolo-clearing-netting-session',
    auditDir,
    mounts: editionMounts.map((m) => ({
      id: m.key,
      path: m.packPath,
      sha256: m.sha256,
      stateRoot: m.stateRoot,
      policyPath: m.policyPath,
      agents: ['clearing-verifier'],
      principal: 'box:reader',
    })),
  };
  await writeFile(mcpConfigPath, `${JSON.stringify(mcpConfig, null, 2)}\n`, 'utf8');

  const client = new StdioMcpClient(mcpConfigPath);
  const captured = [];
  try {
    const init = await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'knolo-clearing-netting-replay', version: '1.0.0' },
    });
    assert.ok(init?.serverInfo?.name, 'MCP initialize must return serverInfo');
    client.notify('notifications/initialized', {});

    const toolList = await client.request('tools/list', {});
    const toolNames = new Set((toolList?.tools ?? []).map((t) => t.name));
    for (const required of ['knolo_search', 'knolo_get', 'knolo_verify', 'knolo_status']) {
      assert.ok(toolNames.has(required), `MCP server must expose ${required}`);
    }

    const status = await client.callTool('knolo_status', {});
    assert.equal(status.mounts.length, editionMounts.length, 'knolo_status mount count mismatch');
    for (const m of editionMounts) {
      const mountStatus = status.mounts.find((s) => s.imageId === m.key);
      assert.ok(mountStatus, `knolo_status missing mount ${m.key}`);
      assert.equal(mountStatus.status, 'ready');
      assert.equal(mountStatus.stateRoot, m.stateRoot);

      const verifyRes = await client.callTool('knolo_verify', { imageId: m.key });
      assert.equal(verifyRes.results.length, 1);
      assert.equal(verifyRes.results[0].valid, true);
      assert.equal(verifyRes.results[0].byteSha256, m.sha256);
      assert.equal(verifyRes.results[0].stateRoot, m.stateRoot);
    }

    for (const spec of RECEIPT_SPECS) {
      const mount = editionMounts.find((m) => m.key === spec.editionKey);
      const search = await client.callTool('knolo_search', {
        query: CANONICAL_QUERY,
        imageIds: [spec.editionKey],
        limit: spec.limit,
      });

      assert.equal(
        search.hits.length,
        spec.expectedHitCount,
        `${spec.name}: expected ${spec.expectedHitCount} hits for limit=${spec.limit}, got ${search.hits.length}`
      );

      const receiptIds = new Set(search.hits.map((h) => h.receiptId));
      assert.equal(receiptIds.size, 1, `${spec.name}: all hits in one search must share one receiptId`);
      const receiptId = search.hits[0].receiptId;
      assert.match(receiptId, /^qr_[a-f0-9]{24}$/);

      const fetchedRuleIds = [];
      for (const hit of search.hits) {
        assert.equal(hit.imageId, spec.editionKey);
        assert.equal(hit.stateRoot, mount.stateRoot);
        assert.equal(hit.match, 'all');

        const fetched = await client.callTool('knolo_get', {
          imageId: hit.imageId,
          objectId: hit.objectId,
          stateRoot: hit.stateRoot,
        });
        const parsed = parseRuleChunk(fetched.content);
        assert.equal(parsed.editionId, mount.editionId, `${spec.name}: fetched chunk edition mismatch`);
        fetchedRuleIds.push(parsed.ruleId);
      }

      fetchedRuleIds.sort();
      assert.deepEqual(
        fetchedRuleIds,
        spec.expectedRuleIds,
        `${spec.name}: retrieved rule IDs [${fetchedRuleIds.join(', ')}] did not match expected [${spec.expectedRuleIds.join(', ')}]`
      );

      captured.push({
        spec,
        receiptId,
        fetchedRuleIds,
        objectIds: search.hits.map((h) => h.objectId),
      });
    }
  } finally {
    await client.close();
  }

  return { mcpConfigPath, captured };
}

async function runBuild() {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'knolo-clearing-build-'));
  try {
    await mkdir(PROOF_DIR, { recursive: true });
    for (const spec of RECEIPT_SPECS) {
      await rm(path.join(PROOF_DIR, spec.bundleFile), { force: true });
    }

    const builtEditions = [];
    const pinsManifest = {
      canonicalQuery: CANONICAL_QUERY,
      license: 'Apache-2.0',
      editions: {},
    };

    for (const ed of EDITION_SPECS) {
      const built = await buildAndExportEdition({
        notesDir: ed.notesDir,
        editionKey: ed.key,
        expectedChunkCount: ed.expectedChunks,
        workDir,
      });

      const packPath = path.join(PROOF_DIR, ed.packFile);
      const policyPath = path.join(PROOF_DIR, ed.policyFile);
      await copyFile(built.exportedPackPath, packPath);
      await writeFile(policyPath, built.policyJson, 'utf8');

      pinsManifest.editions[ed.key] = {
        editionId: ed.editionId,
        title: ed.title,
        pack: `proof/${ed.packFile}`,
        policy: `proof/${ed.policyFile}`,
        license: 'Apache-2.0',
        sha256: built.sha256,
        stateRoot: built.stateRoot,
        bytes: built.bytes.length,
        chunks: built.chunks,
      };

      builtEditions.push({
        ...ed,
        packPath,
        policyPath,
        sha256: built.sha256,
        stateRoot: built.stateRoot,
        bytes: built.bytes,
      });
    }

    const auditDir = path.join(workDir, 'audit');
    const { mcpConfigPath, captured } = await runMultiEditionMcpSession(builtEditions, auditDir, workDir);

    const outputReceipts = {};
    for (const item of captured) {
      const ed = builtEditions.find((e) => e.key === item.spec.editionKey);
      const bundlePath = path.join(PROOF_DIR, item.spec.bundleFile);
      const exportRes = await cliReceiptExport({
        receiptId: item.receiptId,
        mcpConfigPath,
        outPath: bundlePath,
        redact: true,
      });
      if (!exportRes.ok) {
        throw new Error(`knolo receipt export failed for ${item.spec.name}: ${exportRes.stderr || exportRes.stdout}`);
      }

      const verifyRes = await cliReceiptVerify(bundlePath, ed.packPath);
      assert.equal(verifyRes.ok, true, `CLI verify failed for ${item.spec.name}`);
      assert.equal(verifyRes.json.ok, true);
      assert.equal(verifyRes.json.redactedCaller, true);
      assert.equal(verifyRes.json.integrity, 'record-and-replay');
      assert.equal(verifyRes.json.decision, 'allow');
      assert.equal(verifyRes.json.byteSha256, ed.sha256);
      assert.equal(verifyRes.json.stateRoot, ed.stateRoot);

      const citeRes = await cliReceiptCite(bundlePath, ed.packPath);
      assert.equal(citeRes.ok, true, `CLI cite failed for ${item.spec.name}`);
      assert.equal(citeRes.json.version, 'knolo-verified-answer-v1');
      assert.equal(citeRes.json.pack.byteSha256, ed.sha256);
      assert.equal(citeRes.json.pack.stateRoot, ed.stateRoot);

      outputReceipts[item.spec.name] = {
        editionKey: item.spec.editionKey,
        bundleFile: `proof/${item.spec.bundleFile}`,
        packFile: `proof/${ed.packFile}`,
        query: CANONICAL_QUERY,
        limit: item.spec.limit,
        retrievedRuleIds: item.fetchedRuleIds,
        missingRuleIds: item.spec.expectedMissingRuleIds,
        verify: verifyRes.json,
        cite: citeRes.json,
      };
    }

    await writeFile(PINS_PATH, `${JSON.stringify(pinsManifest, null, 2)}\n`, 'utf8');
    await writeFile(
      OUTPUT_PATH,
      `${JSON.stringify({ pins: pinsManifest, receipts: outputReceipts }, null, 2)}\n`,
      'utf8'
    );

    console.log('Built and verified all 3 Knolo V5 editions and 4 redacted receipts:');
    for (const ed of EDITION_SPECS) {
      const p = pinsManifest.editions[ed.key];
      console.log(`  [${ed.key}] sha256=${p.sha256} stateRoot=${p.stateRoot} (${p.chunks} chunks, ${p.bytes} bytes)`);
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

async function runHostCli(args) {
  const res = await runNode(HOST_SCRIPT, args);
  let json = null;
  try {
    json = JSON.parse(res.stdout || res.stderr);
  } catch {
    json = null;
  }
  return { ...res, json };
}

export async function runVerify() {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'knolo-clearing-verify-'));
  try {
    const committedPins = JSON.parse(await readFile(PINS_PATH, 'utf8'));
    const committedOutput = JSON.parse(await readFile(OUTPUT_PATH, 'utf8'));
    assert.deepEqual(committedOutput.pins, committedPins, 'proof/output.json pins drifted from proof/pins.json');

    // 1. Rebuild all 3 editions via @knolo/box and verify byte-for-byte identity
    const editionMounts = [];
    for (const ed of EDITION_SPECS) {
      const packPath = path.join(PROOF_DIR, ed.packFile);
      const policyPath = path.join(PROOF_DIR, ed.policyFile);
      const committedBytes = await readFile(packPath);
      const committedPolicy = await readFile(policyPath, 'utf8');
      const committedPin = committedPins.editions[ed.key];
      assert.ok(committedPin, `pins.json missing ${ed.key}`);

      const rebuilt = await buildAndExportEdition({
        notesDir: ed.notesDir,
        editionKey: ed.key,
        expectedChunkCount: ed.expectedChunks,
        workDir,
      });

      assert.equal(Buffer.compare(rebuilt.bytes, committedBytes), 0, `${ed.key}: rebuilt .v5 differs byte-for-byte`);
      assert.equal(rebuilt.sha256, committedPin.sha256, `${ed.key}: sha256 pin mismatch`);
      assert.equal(rebuilt.stateRoot, committedPin.stateRoot, `${ed.key}: stateRoot pin mismatch`);
      assert.equal(committedPolicy, rebuilt.policyJson, `${ed.key}: policy.json drifted`);

      editionMounts.push({
        ...ed,
        packPath,
        policyPath,
        sha256: rebuilt.sha256,
        stateRoot: rebuilt.stateRoot,
        bytes: committedBytes,
      });
    }

    // 2. Live multi-mount stdio @knolo/mcp session across all 3 editions
    const auditDir = path.join(workDir, 'audit');
    await runMultiEditionMcpSession(editionMounts, auditDir, workDir);

    // 3. Published @knolo/cli receipt verify & cite across all 4 committed receipts
    for (const spec of RECEIPT_SPECS) {
      const ed = editionMounts.find((e) => e.key === spec.editionKey);
      const bundlePath = path.join(PROOF_DIR, spec.bundleFile);
      const verifyRes = await cliReceiptVerify(bundlePath, ed.packPath);
      assert.equal(verifyRes.ok, true, `CLI verify failed for ${spec.name}`);
      assert.equal(verifyRes.json.ok, true);
      assert.equal(verifyRes.json.integrity, 'record-and-replay');
      assert.equal(verifyRes.json.redactedCaller, true);
      assert.equal(verifyRes.json.decision, 'allow');

      const citeRes = await cliReceiptCite(bundlePath, ed.packPath);
      assert.equal(citeRes.ok, true, `CLI cite failed for ${spec.name}`);

      const recorded = committedOutput.receipts[spec.name];
      assert.ok(recorded, `proof/output.json missing ${spec.name}`);
      assert.deepEqual(verifyRes.json, recorded.verify, `${spec.name}: verify JSON drifted`);
      assert.deepEqual(citeRes.json, recorded.cite, `${spec.name}: cite JSON drifted`);
    }

    // 4. Host CLI end-to-end checks: dual-edition divergence + intentional exit-1 abstentions
    const edAPack = path.join(PROOF_DIR, 'edition-a.v5');
    const edAReceipt = path.join(PROOF_DIR, 'edition-a.receipt.json');
    const edBPack = path.join(PROOF_DIR, 'edition-b.v5');
    const edBReceipt = path.join(PROOF_DIR, 'edition-b.receipt.json');
    const edBTruncReceipt = path.join(PROOF_DIR, 'edition-b-truncated.receipt.json');
    const edIncPack = path.join(PROOF_DIR, 'edition-incomplete.v5');
    const edIncReceipt = path.join(PROOF_DIR, 'edition-incomplete.receipt.json');

    const hostA = await runHostCli(['--expected-edition', 'edition-a', '--receipt', edAReceipt, '--pack', edAPack, '--batch', FLAGSHIP_BATCH]);
    assert.equal(hostA.code, 0, 'Edition A flagship check must exit 0');
    assert.equal(hostA.json.receiptVerified, true);
    assert.equal(hostA.json.verdict, 'BLOCKED_GRIDLOCK');
    assert.equal(hostA.json.evaluation.minCreditCents, 10);
    assert.equal(hostA.json.evaluation.validOrderCount, 0);

    const hostB = await runHostCli(['--expected-edition', 'edition-b', '--receipt', edBReceipt, '--pack', edBPack, '--batch', FLAGSHIP_BATCH]);
    assert.equal(hostB.code, 0, 'Edition B flagship check must exit 0');
    assert.equal(hostB.json.receiptVerified, true);
    assert.equal(hostB.json.verdict, 'SETTLED');
    assert.equal(hostB.json.evaluation.minCreditCents, 0);

    // Wrong-edition swap (valid Edition A receipt offered when Edition B pin is required)
    const swapAB = await runHostCli(['--expected-edition', 'edition-b', '--receipt', edAReceipt, '--pack', edAPack, '--batch', FLAGSHIP_BATCH]);
    assert.equal(swapAB.code, 1, 'Wrong-edition swap A->B must exit 1');
    assert.equal(swapAB.json.receiptVerified, true);
    assert.equal(swapAB.json.verdict, 'ABSTAIN');
    assert.equal(swapAB.json.reason, 'PIN_EDITION_MISMATCH');

    // Reverse wrong-edition swap (valid Edition B receipt offered when Edition A pin is required)
    const swapBA = await runHostCli(['--expected-edition', 'edition-a', '--receipt', edBReceipt, '--pack', edBPack, '--batch', FLAGSHIP_BATCH]);
    assert.equal(swapBA.code, 1, 'Wrong-edition swap B->A must exit 1');
    assert.equal(swapBA.json.receiptVerified, true);
    assert.equal(swapBA.json.verdict, 'ABSTAIN');
    assert.equal(swapBA.json.reason, 'PIN_EDITION_MISMATCH');

    // Truncated valid receipt (limit=2 on full Edition B pack omits reserve-floor)
    const truncB = await runHostCli(['--expected-edition', 'edition-b', '--receipt', edBTruncReceipt, '--pack', edBPack, '--batch', FLAGSHIP_BATCH]);
    assert.equal(truncB.code, 1, 'Truncated valid receipt omitting reserve-floor must exit 1');
    assert.equal(truncB.json.receiptVerified, true);
    assert.equal(truncB.json.verdict, 'ABSTAIN');
    assert.equal(truncB.json.reason, 'MISSING_REQUIRED_RULE');
    assert.deepEqual(truncB.json.missingRules, ['reserve-floor']);

    // Incomplete third edition pack (reserve-floor absent from pack itself)
    const incHost = await runHostCli(['--expected-edition', 'edition-incomplete', '--receipt', edIncReceipt, '--pack', edIncPack, '--batch', FLAGSHIP_BATCH]);
    assert.equal(incHost.code, 1, 'Incomplete 3rd edition omitting reserve-floor must exit 1');
    assert.equal(incHost.json.receiptVerified, true);
    assert.equal(incHost.json.verdict, 'ABSTAIN');
    assert.equal(incHost.json.reason, 'MISSING_REQUIRED_RULE');
    assert.deepEqual(incHost.json.missingRules, ['reserve-floor']);

    // 5. Cross-pack receipt swaps (all 8 mismatched receipt x pack pairs fail CLI verify)
    let crossPackRejected = 0;
    for (const spec of RECEIPT_SPECS) {
      const bundlePath = path.join(PROOF_DIR, spec.bundleFile);
      for (const ed of editionMounts) {
        if (ed.key === spec.editionKey) continue;
        const badVerify = await cliReceiptVerify(bundlePath, ed.packPath);
        assert.equal(badVerify.ok, false, `Cross-pack swap ${spec.name} against ${ed.key} must fail CLI verify`);
        crossPackRejected++;
      }
    }
    assert.equal(crossPackRejected, 8);

    // 6. 1-byte .v5 tamper rejection across all 3 editions
    let tamperRejected = 0;
    for (const ed of editionMounts) {
      const tamperedPath = path.join(workDir, `tampered-${ed.packFile}`);
      const tamperedBytes = Buffer.from(ed.bytes);
      const flipIdx = Math.floor(tamperedBytes.length / 2);
      tamperedBytes[flipIdx] ^= 0x01;
      assert.notEqual(sha256Hex(tamperedBytes), ed.sha256);
      await writeFile(tamperedPath, tamperedBytes);

      const receiptPath = path.join(PROOF_DIR, `${ed.key}.receipt.json`);
      const cliBad = await cliReceiptVerify(receiptPath, tamperedPath);
      assert.equal(cliBad.ok, false, `1-byte tamper on ${ed.key} must fail CLI receipt verify`);

      const hostBad = await runHostCli(['--expected-edition', ed.key, '--receipt', receiptPath, '--pack', tamperedPath, '--batch', FLAGSHIP_BATCH]);
      assert.equal(hostBad.code, 1, `1-byte tamper on ${ed.key} must cause host exit 1`);
      assert.equal(hostBad.json.receiptVerified, false);
      assert.equal(hostBad.json.verdict, 'ABSTAIN');
      assert.equal(hostBad.json.reason, 'RECEIPT_VERIFY_FAILED');
      tamperRejected++;
    }
    assert.equal(tamperRejected, 3);

    // 7. 1-character receipt bundle tamper rejection (mutated resultRoot fails CLI + host)
    const tamperedReceiptPath = path.join(workDir, 'tampered-edition-a.receipt.json');
    const tamperedReceiptObj = JSON.parse(await readFile(edAReceipt, 'utf8'));
    const origRoot = tamperedReceiptObj.receipt.queryResult.resultRoot;
    const flippedChar = origRoot.endsWith('0') ? '1' : '0';
    tamperedReceiptObj.receipt.queryResult.resultRoot = origRoot.slice(0, -1) + flippedChar;
    await writeFile(tamperedReceiptPath, `${JSON.stringify(tamperedReceiptObj, null, 2)}\n`, 'utf8');

    const badReceiptCli = await cliReceiptVerify(tamperedReceiptPath, edAPack);
    assert.equal(badReceiptCli.ok, false, '1-char resultRoot tamper in receipt bundle must fail CLI verify');
    const badReceiptHost = await runHostCli(['--expected-edition', 'edition-a', '--receipt', tamperedReceiptPath, '--pack', edAPack, '--batch', FLAGSHIP_BATCH]);
    assert.equal(badReceiptHost.code, 1, 'Tampered receipt bundle must cause host exit 1');
    assert.equal(badReceiptHost.json.receiptVerified, false);
    assert.equal(badReceiptHost.json.verdict, 'ABSTAIN');
    assert.equal(badReceiptHost.json.reason, 'RECEIPT_VERIFY_FAILED');

    return {
      editionsVerified: 3,
      receiptsVerified: 4,
      crossPackRejected,
      tamperRejected,
      receiptTamperRejected: 1,
      pins: committedPins.editions,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const mode = process.argv.includes('--build') ? 'build' : 'verify';
  if (mode === 'build') {
    await runBuild();
  } else {
    const summary = await runVerify();
    console.log('Verified all 3 byte-identical V5 packs, live MCP multi-mount, 4 CLI receipts, dual-edition divergence, abstentions, 8 cross-pack swaps, 3 one-byte .v5 tampers, and 1 receipt-bundle tamper:');
    console.log(JSON.stringify(summary, null, 2));
  }
}
