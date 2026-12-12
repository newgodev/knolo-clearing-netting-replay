# Clearing Settlement Rulebook Requirement — Settlement Mode (Incomplete Draft)

RULE_ID: settlement-mode
EDITION_ID: multilateral-incomplete-2026
SETTLEMENT_MODE: MULTILATERAL_SIMULTANEOUS
OPENING_FLOOR_REQUIRED: false

Under this incomplete draft clearing settlement rulebook requirement (`multilateral-incomplete-2026`), payments offset via Simultaneous Multilateral Netting (`Delta_i = sum_j P(j -> i) - sum_j P(i -> j)`).

This draft edition intentionally omits the `reserve-floor` schedule (`02-reserve-floor.md`). Even though a Knolo receipt over this pack verifies cryptographically (`ok: true`), no verifying host may guess the missing reserve floor `F`; it MUST fail closed with verdict `ABSTAIN`.
