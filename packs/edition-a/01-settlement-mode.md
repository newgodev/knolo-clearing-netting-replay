# Clearing Settlement Rulebook Requirement — Settlement Mode (Edition A)

RULE_ID: settlement-mode
EDITION_ID: bilateral-sequential-2026
SETTLEMENT_MODE: BILATERAL_SEQUENTIAL
OPENING_FLOOR_REQUIRED: true

Under the clearing settlement rulebook requirement for Edition A (`bilateral-sequential-2026`), every clearing batch executes in two mandatory phases:

1. **Pairwise Bilateral Netting**: For each unordered participant pair `{u, v}`, mutual gross payment instructions `P(u -> v)` and `P(v -> u)` offset into at most one net bilateral obligation `max(0, P(u -> v) - P(v -> u))`. Third-party cycles are never offset simultaneously.
2. **Sequential Release with Liquidity Floor**: Surviving net bilateral legs must settle one at a time in some valid permutation. Every participant must hold cash reserves at or above the safety reserve floor `F` at opening (step 0) and after every transfer.

When surviving bilateral legs form a directed cycle where every participant finishes at or above `F` (`R_i + Delta_i >= F`), yet no member on the cycle has opening headroom `R_k - F` large enough to initiate its outgoing leg, zero sequential orders survive. The host MUST return `BLOCKED_GRIDLOCK` and compute the exact minimum intraday central-bank credit required to unlock the cycle.

This clearing settlement rulebook requirement is authoritative only when paired with `reserve-floor` and `conservation-verdicts` from the same pinned edition.
