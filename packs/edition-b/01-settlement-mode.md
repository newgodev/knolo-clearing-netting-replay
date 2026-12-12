# Clearing Settlement Rulebook Requirement — Settlement Mode (Edition B)

RULE_ID: settlement-mode
EDITION_ID: multilateral-ring-2026
SETTLEMENT_MODE: MULTILATERAL_SIMULTANEOUS
OPENING_FLOOR_REQUIRED: false

Under the clearing settlement rulebook requirement for Edition B (`multilateral-ring-2026`), every clearing batch executes via **Simultaneous Multilateral Netting**:

1. **Multilateral Net Position**: All gross payment legs across all clearing members offset atomically in a single simultaneous clearing event. Member `i`'s net settlement change is `Delta_i = sum_j P(j -> i) - sum_j P(i -> j)`.
2. **Atomic Ring Cancellation**: Directed payment cycles of any length cancel simultaneously without requiring any member to pre-fund the gross value of a cycle leg.
3. **Post-Settlement Floor Check**: The batch settles (`SETTLED`) if and only if every member's post-netting cash balance satisfies `R_i + Delta_i >= F`. Otherwise it returns `BLOCKED_SOLVENCY` with minimum intraday credit `sum_i max(0, F - (R_i + Delta_i))`.

This clearing settlement rulebook requirement is authoritative only when paired with `reserve-floor` and `conservation-verdicts` from the same pinned edition.
