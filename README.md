# Knolo Clearing Netting Replay

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

> **Offline Interactive Forensic Viewer:** Open [`index.html`](index.html) locally in any browser (zero server, zero external requests, strict CSP, `file://`-ready) and press **Trigger Edition-Swap Trap**. In-browser pure-JS SHA-256 + canonical CBOR live-mounts the embedded `.v5` images directly in your browser — verifying `byteSha256`, `KNLOV5` superblocks (`knolo:superblock:v1`), all 3 `KSEG` segment digests (`knolo:segment:v1`), `COMMIT -> OBJECT/EVENT` digests, per-object/event identities + `objectRoot`/`eventRoot`, live `commitDigest -> stateRoot` derivation, live chunk extraction from `.v5` bytes, and raw receipt `bundleSha256` alongside the closed-form solver and brute-force permutation oracle; run `npm run replay` locally for full `@knolo/cli` receipt query/policy Merkle replay.

**Can a clearing batch settle without central-bank intraday credit?**

Three clearing members (`ALDER`, `BIRCH`, `CEDAR`) open with reserves `[110, 100, 95]` cents against a mandatory `40`-cent reserve floor and submit six gross bilateral payment instructions whose pairwise nets form a directed ring (`ALDER -> BIRCH: 80`, `BIRCH -> CEDAR: 75`, `CEDAR -> ALDER: 70`).

Running the **exact same MCP query** (`clearing settlement rulebook requirement`) against two pinned Apache-2.0 Knolo V5 rulebook editions produces opposite, mathematically verified verdicts:

- **Edition A (`bilateral-sequential-2026`, `proof/edition-a.v5`)**: Pairwise bilateral netting followed by sequential gross release. **0 of 6** sequential orderings avoid breaching the `40`-cent floor -> **`BLOCKED_GRIDLOCK`** (minimum gridlock-breaking credit: **`10` cents** to `ALDER`).
- **Edition B (`multilateral-ring-2026`, `proof/edition-b.v5`)**: Simultaneous multilateral ring netting. The cycle offsets atomically (`[100, 105, 100] >= 40`) -> **`SETTLED`** (`0` cents credit required).

And **a valid receipt is not enough**:

- **Truncated valid receipt (`proof/edition-b-truncated.receipt.json`, `limit: 2` on `edition-b.v5`)**: `knolo receipt verify` returns **`ok: true`**, yet the two returned chunks omit `reserve-floor` (`02-reserve-floor.md`). The host refuses to guess `F` and exits **`1`** with **`ABSTAIN` (`MISSING_REQUIRED_RULE`)**.
- **Incomplete third edition (`proof/edition-incomplete.v5` + `proof/edition-incomplete.receipt.json`)**: A full `limit: 5` search over a draft edition that omits `02-reserve-floor.md` verifies cleanly (`ok: true`), yet the host exits **`1`** with **`ABSTAIN` (`MISSING_REQUIRED_RULE`)**.
- **Wrong-edition pin swap**: Offering a valid Edition A receipt + `edition-a.v5` when the host expects Edition B's pin (or vice versa) passes `knolo receipt verify` (`ok: true`), yet the host exits **`1`** with **`ABSTAIN` (`PIN_EDITION_MISMATCH`)**.

> A Knolo receipt is an integrity check over retrieval. It proves which pinned chunks were returned under policy, not that retrieved coverage is complete or that a derived settlement verdict is true. The host parses rules strictly from the receipt's returned objects, checks edition pin and rule completeness, and cross-checks its closed-form solver against an independent brute-force permutation and credit oracle.

## Reproduce Locally (Node 22+)

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run demo
npm test
npm run verify
npm run replay
```

### Direct Host CLI Checks (Exit 0 vs Intentional Exit 1)

```sh
# Exit 0 — Edition A (BLOCKED_GRIDLOCK, 0/6 orders, minCredit=10c)
node host.mjs --expected-edition edition-a --receipt proof/edition-a.receipt.json --pack proof/edition-a.v5

# Exit 0 — Edition B (SETTLED, minCredit=0c)
node host.mjs --expected-edition edition-b --receipt proof/edition-b.receipt.json --pack proof/edition-b.v5

# Exit 1 — Valid Edition A receipt offered to Edition B window (receiptVerified=true, ABSTAIN: PIN_EDITION_MISMATCH)
node host.mjs --expected-edition edition-b --receipt proof/edition-a.receipt.json --pack proof/edition-a.v5

# Exit 1 — Valid limit=2 receipt on Edition B omits reserve-floor (receiptVerified=true, ABSTAIN: MISSING_REQUIRED_RULE)
node host.mjs --expected-edition edition-b --receipt proof/edition-b-truncated.receipt.json --pack proof/edition-b.v5

# Exit 1 — Valid receipt on incomplete 3rd edition omits reserve-floor (receiptVerified=true, ABSTAIN: MISSING_REQUIRED_RULE)
node host.mjs --expected-edition edition-incomplete --receipt proof/edition-incomplete.receipt.json --pack proof/edition-incomplete.v5
```

## Pinned Knowledge Images (`Apache-2.0`)

All three `.v5` images are built deterministically with published `@knolo/box@0.1.2` (`--license Apache-2.0`, `findings: []`, `overrides: []`, no `--allow-private`). `npm run verify` rebuilds every image from `packs/` and verifies byte-for-byte equality (`Buffer.compare === 0`).

| Edition | Pack | Chunks | Bytes | `sha256` | `stateRoot` |
| --- | --- | ---: | ---: | --- | --- |
| `edition-a` (`bilateral-sequential-2026`) | `proof/edition-a.v5` | 3 | 6817 | `729b7413801ae3d702df3df7c19ad4ffc3009bf300baeb404e49f676fe1c40dc` | `sha256-4c3685837e551b5af1f9967ccb89596016a45bd9b4349c6e8020fd2d96b0657f` |
| `edition-b` (`multilateral-ring-2026`) | `proof/edition-b.v5` | 3 | 6625 | `57771a07883990d07b245938f4f6eba89d94e3de94426757b1450007219c9805` | `sha256-4e8186477a0d84c308c784d628438e19dd07a5147e34d5f9c2af8f156e43c804` |
| `edition-incomplete` (`multilateral-incomplete-2026`) | `proof/edition-incomplete.v5` | 2 | 4164 | `951c2fb7b994fe83b719cad6ea2816b16be091398f7523d523249754ff6d73d3` | `sha256-2d84f9f5a3b699515d5c388cd7eced1dc4fbfc0b4bf1b96eb66a912ae8e9387b` |

## Independent Solver vs Brute-Force Oracle (`113,492` Combinatorial States)

All arithmetic uses exact safe integers in cents with explicit overflow checks. The closed-form solver (`src/solver.mjs`) and brute-force reference oracle (`src/oracle.mjs`) share zero code:

- **3-Bank Oriented-Triangle Theorem (`46,656` exhaustive states)**: Pairwise bilateral netting on 3 banks yields either an acyclic DAG (zero gridlock) or a directed 3-cycle where sequential settlement succeeds iff all opening/post-netting floors hold and at least one member has opening headroom `>=` its outgoing cycle leg. The exact number of surviving permutations is `s * (s + 1) / 2` where `s` is the number of able initiators, and minimum total credit is `sum(d_i) + min_k max(0, out_k - (R_k + d_k - F))`. Every one of the `46,656` states (with mutual gross offsets exercising bilateral cancellation) is cross-checked across both editions (`93,312` evaluations) against literal step-by-step simulation of all `k!` permutations and unpruned minimal-budget integer composition search.
- **4-Bank Clearing Ring Theorem (`65,536` exhaustive states)**: Every one of the `4^4 * 4^4 = 65,536` reserve/leg tuples (including degenerate acyclic paths and strict 4-cycles) is cross-checked across both editions (`131,072` evaluations) against literal simulation of all `4! = 24` permutations and unpruned 4-variable integer credit composition search.
- **2-Bank Pairwise Bilateral Cancellation (`1,296` exhaustive states)**: Every one of the `6^2 * 6^2 = 1,296` 2-bank reserve/leg pairs confirms mutual pairwise netting collapses into at most one net leg with zero false gridlocks across both editions (`2,592` evaluations).
- **5-Bank Ring Cases (`4` states, `5! = 120` permutations/state)**: Verifies `N = 5` gridlock, single-initiator unlock, zero-leg cycle breaking, and solvency shortfall.
- **Combined runtime**: All `113,492` combinatorial states (`226,984` dual-edition checks) complete with **zero discrepancies in ~1.5 seconds** on Node 22.

## Verification Outputs (`@knolo/cli@6.2.11`)

Full outputs for all four receipts are archived in [`proof/output.json`](proof/output.json).

### Edition A (`proof/edition-a.receipt.json` against `proof/edition-a.v5`)

```sh
node node_modules/@knolo/cli/bin/knolo.mjs receipt verify proof/edition-a.receipt.json --pack proof/edition-a.v5
```

```json
{
  "ok": true,
  "version": "knolo-receipt-bundle-v1",
  "type": "openclaw-knolo-query-v1",
  "receiptId": "qr_119542af39f048a1b6488794",
  "byteSha256": "729b7413801ae3d702df3df7c19ad4ffc3009bf300baeb404e49f676fe1c40dc",
  "stateRoot": "sha256-4c3685837e551b5af1f9967ccb89596016a45bd9b4349c6e8020fd2d96b0657f",
  "principal": "box:reader",
  "redactedCaller": true,
  "integrity": "record-and-replay",
  "decision": "allow"
}
```

```sh
node node_modules/@knolo/cli/bin/knolo.mjs receipt cite proof/edition-a.receipt.json --pack proof/edition-a.v5
```

```json
{
  "version": "knolo-verified-answer-v1",
  "bundleSha256": "sha256-e0a73af7960f4b341ffc4cd4b640c6b778f5ca8ad313f8003ebde9a66bd6d19e",
  "pack": {
    "byteSha256": "729b7413801ae3d702df3df7c19ad4ffc3009bf300baeb404e49f676fe1c40dc",
    "stateRoot": "sha256-4c3685837e551b5af1f9967ccb89596016a45bd9b4349c6e8020fd2d96b0657f"
  }
}
```

### Edition B (`proof/edition-b.receipt.json` against `proof/edition-b.v5`)

```json
{
  "ok": true,
  "version": "knolo-receipt-bundle-v1",
  "type": "openclaw-knolo-query-v1",
  "receiptId": "qr_7384c8b19a814143825a1c6b",
  "byteSha256": "57771a07883990d07b245938f4f6eba89d94e3de94426757b1450007219c9805",
  "stateRoot": "sha256-4e8186477a0d84c308c784d628438e19dd07a5147e34d5f9c2af8f156e43c804",
  "principal": "box:reader",
  "redactedCaller": true,
  "integrity": "record-and-replay",
  "decision": "allow"
}
```

```json
{
  "version": "knolo-verified-answer-v1",
  "bundleSha256": "sha256-eeea469717540c8a5e327eef0e1484ed371d82ab6c0a5b9d7a609eef3f0dfe93",
  "pack": {
    "byteSha256": "57771a07883990d07b245938f4f6eba89d94e3de94426757b1450007219c9805",
    "stateRoot": "sha256-4e8186477a0d84c308c784d628438e19dd07a5147e34d5f9c2af8f156e43c804"
  }
}
```

### Abstention Receipts (`ok: true` in CLI, Exit 1 `ABSTAIN` in Host)

- `proof/edition-b-truncated.receipt.json` (`limit: 2` on `proof/edition-b.v5`): `receiptId: "qr_6cdd565b77f244d3954753cd"`, `bundleSha256: "sha256-1eb8b800efbfc0dec2127bd4ebc4b86715896ebdf26ac31e1ab9bef2849f8066"`, omits `reserve-floor`.
- `proof/edition-incomplete.receipt.json` (`limit: 5` on `proof/edition-incomplete.v5`): `receiptId: "qr_58eb116a81244c42a9643bc9"`, `bundleSha256: "sha256-d2a508a3b1f0d137ad7ddead24d5ee35a7da8933877f09cade158d94f54fefce"`, omits `reserve-floor`.

## Repository Layout

- `packs/edition-a/`, `packs/edition-b/`, `packs/edition-incomplete/` — Apache-2.0 normative rulebook source notes.
- `batches/` — Four synthetic clearing batch fixtures (`flagship-ring.json`, `four-bank-ring.json`, `acyclic-dag.json`, `solvency-deficit.json`).
- `src/rules.mjs` — Receipt-bound rule extractor, plan/span validator, and edition-pin/completeness abstention gate.
- `src/solver.mjs` — Closed-form exact integer clearing solver (3-bank 6-leg bilateral matrices and N-bank rings).
- `src/oracle.mjs` — Independent brute-force permutation and integer-composition credit oracle (zero shared logic).
- `src/knolo-harness.mjs` — Published `@knolo/box@0.1.2`, `@knolo/mcp@0.2.4` stdio JSON-RPC client, and `@knolo/cli@6.2.11` wrappers.
- `host.mjs` — Standalone fail-closed verifying host CLI (exit `0` on verified verdict; exit `1` on tamper, edition swap, or missing required rule).
- `index.html`, `scripts/build-viewer.mjs`, `scripts/viewer-template.html` — Zero-dependency, 100%-offline interactive forensic viewer deterministically built and byte-synced from committed `proof/` and `batches/`.
- `demo.mjs`, `replay.mjs`, `test.mjs`, `viewer.test.mjs` — End-to-end demo, byte-identical rebuild + tamper/swap verification, `113,492`-state solver-vs-oracle suite, and offline viewer sync/integrity tests.
- `proof/` — Committed `.v5` packs, policies, redacted receipts, `pins.json`, and verbatim `output.json`.

## License and Disclosure

Licensed under the [Apache License, Version 2.0](LICENSE).

An automated coding agent produced and tested this pack. I am the entrant and stand behind the submission. I confirm I have the right to contribute it under Apache-2.0.
