# Clearing Settlement Rulebook Requirement — Conservation and Verdicts (Edition B)

RULE_ID: conservation-verdicts
EDITION_ID: multilateral-ring-2026
CONSERVATION_CHECK: strict-integer-sum
VERDICT_SET: SETTLED,BLOCKED_GRIDLOCK,BLOCKED_SOLVENCY,ABSTAIN

Under this clearing settlement rulebook requirement, all balances, payment legs, reserve floors, and credit injections are exact safe integers in cents. No floating-point rounding is permitted.

- **Cash Conservation**: Total cash across all clearing members before settlement equals total cash after settlement (`sum(R_i') == sum(R_i)`).
- **Verdict Taxonomy**: `SETTLED` (zero intraday credit needed; every post-netting balance satisfies `R_i + Delta_i >= F`), `BLOCKED_GRIDLOCK` (reserved for sequential bilateral modes), `BLOCKED_SOLVENCY` (post-netting balance strictly below `F`), and `ABSTAIN` (fail-closed refusal whenever pin verification fails, editions mismatch, or any required rule note is absent from the verified receipt).

This clearing settlement rulebook requirement completes Edition B (`multilateral-ring-2026`).
