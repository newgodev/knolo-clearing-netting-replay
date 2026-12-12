import { createHash } from 'node:crypto';
import { mountKnowledgeImageV5, verifyKnoloReceiptBundleV1 } from '@knolo/core';

export const CANONICAL_QUERY = 'clearing settlement rulebook requirement';

export const REQUIRED_RULE_IDS = Object.freeze([
  'settlement-mode',
  'reserve-floor',
  'conservation-verdicts',
]);

const REQUIRED_RULE_ID_SET = new Set(REQUIRED_RULE_IDS);

export const EDITION_KEYS = Object.freeze([
  'edition-a',
  'edition-b',
  'edition-incomplete',
]);

export const ALLOWED_SETTLEMENT_MODES = new Set([
  'BILATERAL_SEQUENTIAL',
  'MULTILATERAL_SIMULTANEOUS',
]);

export const EXPECTED_VERDICT_SET = Object.freeze([
  'SETTLED',
  'BLOCKED_GRIDLOCK',
  'BLOCKED_SOLVENCY',
  'ABSTAIN',
]);

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * Parse normative key-value directives directly from a retrieved Knolo V5 chunk.
 * Never falls back to hardcoded defaults; missing, empty, or malformed directives fail closed.
 */
export function parseRuleChunk(chunkText) {
  if (typeof chunkText !== 'string' || chunkText.length === 0) {
    throw new Error('Rule chunk content must be a non-empty string');
  }
  const fields = new Map();
  const lines = chunkText.split(/\r?\n/);
  for (const rawLine of lines) {
    const emptyMatch = /^([A-Z][A-Z0-9_]+):\s*$/.exec(rawLine);
    if (emptyMatch) {
      throw new Error(`Empty value for directive "${emptyMatch[1]}" inside rule chunk`);
    }
    const match = /^([A-Z][A-Z0-9_]+):\s*(.+?)\s*$/.exec(rawLine);
    if (!match) continue;
    const [, key, value] = match;
    if (fields.has(key)) {
      throw new Error(`Duplicate directive "${key}" inside rule chunk`);
    }
    fields.set(key, value);
  }
  const ruleId = fields.get('RULE_ID');
  const editionId = fields.get('EDITION_ID');
  if (!ruleId || !editionId) {
    throw new Error('Rule chunk is missing mandatory RULE_ID or EDITION_ID directive');
  }
  return { ruleId, editionId, fields };
}

function parseStrictNonNegativeInt(raw, fieldName) {
  if (typeof raw !== 'string' || !/^(0|[1-9][0-9]*)$/.test(raw)) {
    throw new Error(`Directive ${fieldName} must be a canonical non-negative integer, got "${raw}"`);
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num)) {
    throw new Error(`Directive ${fieldName} exceeds Number.MAX_SAFE_INTEGER`);
  }
  return num;
}

function parseStrictBoolean(raw, fieldName) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error(`Directive ${fieldName} must be "true" or "false", got "${raw}"`);
}

function queryTerms(query) {
  return query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

/**
 * Inspect a portable knolo-receipt-bundle-v1 JSON object against local V5 pack bytes,
 * optionally run in-process cryptographic bundle replay (`verifyKnoloReceiptBundleV1`),
 * enforce optional expected pin binding, validate strict plan/authorization/span bindings,
 * and extract normative clearing rules EXCLUSIVELY from the receipt's returned objects.
 *
 * Returns `{ ok: true, rules, editionId, retrievedRuleIds, pin }` when complete and valid,
 * or `{ ok: false, verdict: 'ABSTAIN', reason, ... }` on any integrity, pin, or coverage failure.
 */
export function extractRulesFromReceipt(bundleObj, packBytes, options = {}) {
  const {
    expectedPin = null,
    expectedQuery = CANONICAL_QUERY,
    verifyBundle = true,
  } = options;

  if (!bundleObj || typeof bundleObj !== 'object' || Array.isArray(bundleObj)) {
    return {
      ok: false,
      verdict: 'ABSTAIN',
      reason: 'INVALID_RECEIPT_BUNDLE',
      detail: 'Receipt bundle must be a JSON object',
    };
  }
  if (!(packBytes instanceof Uint8Array)) {
    return {
      ok: false,
      verdict: 'ABSTAIN',
      reason: 'INVALID_PACK_BYTES',
      detail: 'Pack bytes must be a Buffer or Uint8Array',
    };
  }
  if (expectedPin !== null) {
    if (
      !expectedPin ||
      typeof expectedPin !== 'object' ||
      typeof expectedPin.sha256 !== 'string' ||
      expectedPin.sha256.length === 0 ||
      typeof expectedPin.stateRoot !== 'string' ||
      expectedPin.stateRoot.length === 0
    ) {
      return {
        ok: false,
        verdict: 'ABSTAIN',
        reason: 'INVALID_EXPECTED_PIN',
        detail: 'expectedPin must provide non-empty string sha256 and stateRoot',
      };
    }
  }
  if (bundleObj.version !== 'knolo-receipt-bundle-v1' || bundleObj.type !== 'openclaw-knolo-query-v1') {
    return {
      ok: false,
      verdict: 'ABSTAIN',
      reason: 'UNSUPPORTED_RECEIPT_VERSION',
      detail: `Unexpected bundle version/type: ${bundleObj.version}/${bundleObj.type}`,
    };
  }

  const byteSha256 = sha256Hex(packBytes);
  let mounted;
  try {
    mounted = mountKnowledgeImageV5(packBytes);
  } catch (error) {
    return {
      ok: false,
      verdict: 'ABSTAIN',
      reason: 'PACK_MOUNT_FAILED',
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  const stateRoot = mounted.stateRoot;
  const packPin = { sha256: byteSha256, stateRoot };

  if (verifyBundle) {
    try {
      const report = verifyKnoloReceiptBundleV1(bundleObj, packBytes);
      if (!report?.ok || report.integrity !== 'record-and-replay') {
        return {
          ok: false,
          verdict: 'ABSTAIN',
          reason: 'CRYPTO_BUNDLE_VERIFY_FAILED',
          detail: `Cryptographic bundle replay did not return ok/record-and-replay`,
          pin: packPin,
        };
      }
    } catch (error) {
      return {
        ok: false,
        verdict: 'ABSTAIN',
        reason: 'CRYPTO_BUNDLE_VERIFY_FAILED',
        detail: error instanceof Error ? error.message : String(error),
        pin: packPin,
      };
    }
  }

  if (bundleObj.pack?.byteSha256 !== byteSha256 || bundleObj.pack?.stateRoot !== stateRoot) {
    return {
      ok: false,
      verdict: 'ABSTAIN',
      reason: 'RECEIPT_PACK_MISMATCH',
      detail: 'Receipt bundle pack pin does not match supplied .v5 image bytes',
      pin: packPin,
    };
  }

  if (expectedPin) {
    if (byteSha256 !== expectedPin.sha256 || stateRoot !== expectedPin.stateRoot) {
      return {
        ok: false,
        verdict: 'ABSTAIN',
        reason: 'PIN_EDITION_MISMATCH',
        detail: `Expected pin ${expectedPin.edition ?? 'pinned'} (${expectedPin.sha256.slice(0, 12)}...), got ${byteSha256.slice(0, 12)}...`,
        expectedPin: { sha256: expectedPin.sha256, stateRoot: expectedPin.stateRoot },
        actualPin: packPin,
      };
    }
  }

  const receipt = bundleObj.receipt;
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return {
      ok: false,
      verdict: 'ABSTAIN',
      reason: 'MISSING_RECEIPT_RECORD',
      detail: 'Bundle does not contain a receipt payload',
      pin: packPin,
    };
  }

  if (
    receipt.byteSha256 !== byteSha256 ||
    receipt.stateRoot !== stateRoot ||
    receipt.queryResult?.stateRoot !== stateRoot ||
    receipt.authorization?.stateRoot !== stateRoot
  ) {
    return {
      ok: false,
      verdict: 'ABSTAIN',
      reason: 'RECEIPT_INNER_PIN_MISMATCH',
      detail: 'Inner receipt, queryResult, or authorization pins disagree with mounted .v5 image',
      pin: packPin,
    };
  }

  if (receipt.authorization?.decision !== 'allow') {
    return {
      ok: false,
      verdict: 'ABSTAIN',
      reason: 'RECEIPT_DECISION_NOT_ALLOW',
      detail: `Expected authorization decision "allow", got "${receipt.authorization?.decision}"`,
      pin: packPin,
    };
  }

  const deniedHits = receipt.authorization?.deniedHits;
  if (!Array.isArray(deniedHits) || deniedHits.length > 0) {
    return {
      ok: false,
      verdict: 'ABSTAIN',
      reason: 'POLICY_DENIED_HITS',
      detail: `Authorization policy denied ${Array.isArray(deniedHits) ? deniedHits.length : 'unknown'} matching hit(s)`,
      pin: packPin,
    };
  }

  if (receipt.query !== expectedQuery) {
    return {
      ok: false,
      verdict: 'ABSTAIN',
      reason: 'QUERY_MISMATCH',
      detail: `Expected canonical query "${expectedQuery}", got "${receipt.query}"`,
      pin: packPin,
    };
  }

  if (receipt.match !== 'all') {
    return {
      ok: false,
      verdict: 'ABSTAIN',
      reason: 'MATCH_MODE_MISMATCH',
      detail: `Expected strict match mode "all", got "${receipt.match}"`,
      pin: packPin,
    };
  }

  // Bind redacted query text, match mode, and unfiltered chunk plan against signed V5 query plan
  const plan = receipt.queryResult?.plan;
  if (
    !plan ||
    plan.source !== 'knowledge-image-v5' ||
    plan.kind !== 'chunk' ||
    !Array.isArray(plan.filters) ||
    plan.filters.length !== 0 ||
    plan.search !== null
  ) {
    return {
      ok: false,
      verdict: 'ABSTAIN',
      reason: 'PLAN_FILTER_UNSUPPORTED',
      detail: 'V5 query plan must be an unfiltered knowledge-image-v5 chunk textQuery',
      pin: packPin,
    };
  }

  const expectedTerms = queryTerms(expectedQuery);
  const planTextQuery = plan.textQuery;
  const rawPlanTerms = Array.isArray(planTextQuery?.terms) ? planTextQuery.terms : [];
  const planTerms = rawPlanTerms.map((t) => String(t?.text ?? '').toLowerCase());
  const allNonPhrase = rawPlanTerms.every((t) => t?.phrase === false);
  if (
    planTextQuery?.mode !== 'all' ||
    !allNonPhrase ||
    planTerms.length !== expectedTerms.length ||
    !expectedTerms.every((term, idx) => planTerms[idx] === term)
  ) {
    return {
      ok: false,
      verdict: 'ABSTAIN',
      reason: 'PLAN_QUERY_MISMATCH',
      detail: `Replayed V5 query plan terms [${planTerms.join(', ')}] do not match expected [${expectedTerms.join(', ')}]`,
      pin: packPin,
    };
  }

  const allowedHits = receipt.authorization?.allowedHits;
  if (!Array.isArray(allowedHits) || !Array.isArray(receipt.returned) || receipt.returned.length === 0) {
    return {
      ok: false,
      verdict: 'ABSTAIN',
      reason: 'EMPTY_RECEIPT_HITS',
      detail: 'Receipt returned zero authorized knowledge objects',
      pin: packPin,
    };
  }

  const allowedIds = new Set(allowedHits.map((h) => h?.objectId));
  if (allowedIds.size !== allowedHits.length) {
    return {
      ok: false,
      verdict: 'ABSTAIN',
      reason: 'DUPLICATE_ALLOWED_HIT',
      detail: 'authorization.allowedHits contains duplicate objectIds',
      pin: packPin,
    };
  }
  if (receipt.returned.length !== allowedIds.size) {
    return {
      ok: false,
      verdict: 'ABSTAIN',
      reason: 'RETURNED_AUTH_COUNT_MISMATCH',
      detail: `Returned span count (${receipt.returned.length}) disagrees with authorized hit count (${allowedIds.size})`,
      pin: packPin,
    };
  }

  const objectsById = new Map();
  for (const obj of mounted.objects) {
    objectsById.set(obj.id, obj);
  }

  const seenObjectIds = new Set();
  const parsedByRuleId = new Map();
  let editionId = null;

  for (const span of receipt.returned) {
    if (!span || typeof span !== 'object' || typeof span.objectId !== 'string') {
      return {
        ok: false,
        verdict: 'ABSTAIN',
        reason: 'MALFORMED_RETURNED_SPAN',
        detail: 'Receipt returned span entry is malformed',
        pin: packPin,
      };
    }
    if (seenObjectIds.has(span.objectId)) {
      return {
        ok: false,
        verdict: 'ABSTAIN',
        reason: 'DUPLICATE_RETURNED_SPAN',
        detail: `Duplicate objectId "${span.objectId}" in receipt.returned`,
        pin: packPin,
      };
    }
    if (!allowedIds.has(span.objectId)) {
      return {
        ok: false,
        verdict: 'ABSTAIN',
        reason: 'UNAUTHORIZED_RETURNED_SPAN',
        detail: `Returned objectId "${span.objectId}" is not in authorization.allowedHits`,
        pin: packPin,
      };
    }
    seenObjectIds.add(span.objectId);

    const obj = objectsById.get(span.objectId);
    if (!obj) {
      return {
        ok: false,
        verdict: 'ABSTAIN',
        reason: 'UNKNOWN_RETURNED_OBJECT',
        detail: `Object "${span.objectId}" referenced by receipt is absent from mounted image`,
        pin: packPin,
      };
    }

    const rawBytes =
      Buffer.isBuffer(obj.bytes) || obj.bytes instanceof Uint8Array
        ? Buffer.from(obj.bytes)
        : Buffer.from(String(obj.content ?? obj.text ?? ''), 'utf8');
    const content = rawBytes.toString('utf8');

    if (
      !Number.isSafeInteger(span.start) ||
      !Number.isSafeInteger(span.end) ||
      span.start !== 0 ||
      span.end !== rawBytes.length
    ) {
      return {
        ok: false,
        verdict: 'ABSTAIN',
        reason: 'TRUNCATED_OBJECT_SPAN',
        detail: `Returned span [${span.start}, ${span.end}] for ${span.objectId} does not cover full chunk [0, ${rawBytes.length}]`,
        pin: packPin,
      };
    }

    const lower = content.toLowerCase();
    for (const term of expectedTerms) {
      if (!lower.includes(term)) {
        return {
          ok: false,
          verdict: 'ABSTAIN',
          reason: 'UNMATCHED_QUERY_TERM',
          detail: `Returned object ${span.objectId} does not contain required query term "${term}"`,
          pin: packPin,
        };
      }
    }

    let parsed;
    try {
      parsed = parseRuleChunk(content);
    } catch (error) {
      return {
        ok: false,
        verdict: 'ABSTAIN',
        reason: 'MALFORMED_RULE_CHUNK',
        detail: error instanceof Error ? error.message : String(error),
        pin: packPin,
      };
    }

    if (!REQUIRED_RULE_ID_SET.has(parsed.ruleId)) {
      return {
        ok: false,
        verdict: 'ABSTAIN',
        reason: 'UNSUPPORTED_RULE_ID',
        detail: `Unrecognized normative RULE_ID "${parsed.ruleId}" cannot be ignored by a fail-closed host`,
        editionId: parsed.editionId,
        pin: packPin,
      };
    }

    if (editionId === null) {
      editionId = parsed.editionId;
    } else if (editionId !== parsed.editionId) {
      return {
        ok: false,
        verdict: 'ABSTAIN',
        reason: 'INCONSISTENT_EDITION_RULES',
        detail: `Conflicting EDITION_ID directives: "${editionId}" vs "${parsed.editionId}"`,
        pin: packPin,
      };
    }

    if (parsedByRuleId.has(parsed.ruleId)) {
      return {
        ok: false,
        verdict: 'ABSTAIN',
        reason: 'DUPLICATE_RULE_ID',
        detail: `Duplicate RULE_ID "${parsed.ruleId}" across returned chunks`,
        pin: packPin,
      };
    }
    parsedByRuleId.set(parsed.ruleId, { ...parsed, objectId: span.objectId });
  }

  const retrievedRuleIds = [...parsedByRuleId.keys()].sort();
  const missingRules = REQUIRED_RULE_IDS.filter((id) => !parsedByRuleId.has(id));
  if (missingRules.length > 0) {
    return {
      ok: false,
      verdict: 'ABSTAIN',
      reason: 'MISSING_REQUIRED_RULE',
      detail: `Verified receipt returned ${retrievedRuleIds.length}/${REQUIRED_RULE_IDS.length} required rules; omitted: ${missingRules.join(', ')}`,
      editionId,
      retrievedRuleIds,
      missingRules,
      pin: packPin,
    };
  }

  try {
    const modeChunk = parsedByRuleId.get('settlement-mode');
    const floorChunk = parsedByRuleId.get('reserve-floor');
    const verdictChunk = parsedByRuleId.get('conservation-verdicts');

    const settlementMode = modeChunk.fields.get('SETTLEMENT_MODE');
    if (!ALLOWED_SETTLEMENT_MODES.has(settlementMode)) {
      throw new Error(`Unsupported SETTLEMENT_MODE "${settlementMode}"`);
    }
    const openingFloorRequired = parseStrictBoolean(
      modeChunk.fields.get('OPENING_FLOOR_REQUIRED'),
      'OPENING_FLOOR_REQUIRED'
    );
    if (settlementMode === 'BILATERAL_SEQUENTIAL' && !openingFloorRequired) {
      throw new Error('BILATERAL_SEQUENTIAL requires OPENING_FLOOR_REQUIRED=true');
    }
    const reserveFloorCents = parseStrictNonNegativeInt(
      floorChunk.fields.get('RESERVE_FLOOR_CENTS'),
      'RESERVE_FLOOR_CENTS'
    );
    const maxSingleLegCents = parseStrictNonNegativeInt(
      floorChunk.fields.get('MAX_SINGLE_LEG_CENTS'),
      'MAX_SINGLE_LEG_CENTS'
    );
    if (maxSingleLegCents <= 0) {
      throw new Error('MAX_SINGLE_LEG_CENTS must be strictly positive');
    }
    const conservationCheck = verdictChunk.fields.get('CONSERVATION_CHECK');
    if (conservationCheck !== 'strict-integer-sum') {
      throw new Error(`Unsupported CONSERVATION_CHECK "${conservationCheck}"`);
    }
    const verdictSet = (verdictChunk.fields.get('VERDICT_SET') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (
      verdictSet.length !== EXPECTED_VERDICT_SET.length ||
      !EXPECTED_VERDICT_SET.every((v) => verdictSet.includes(v))
    ) {
      throw new Error(`VERDICT_SET mismatch: got [${verdictSet.join(', ')}]`);
    }

    return {
      ok: true,
      editionId,
      retrievedRuleIds,
      retrievedObjectIds: receipt.returned.map((s) => s.objectId),
      pin: packPin,
      rules: {
        editionId,
        settlementMode,
        openingFloorRequired,
        reserveFloorCents,
        maxSingleLegCents,
        conservationCheck,
        verdictSet,
      },
    };
  } catch (error) {
    return {
      ok: false,
      verdict: 'ABSTAIN',
      reason: 'INVALID_RULE_DIRECTIVES',
      detail: error instanceof Error ? error.message : String(error),
      editionId,
      retrievedRuleIds,
      pin: packPin,
    };
  }
}
