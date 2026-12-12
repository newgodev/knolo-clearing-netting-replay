# Clearing Settlement Rulebook Requirement — Conservation and Verdicts (Incomplete Draft)

RULE_ID: conservation-verdicts
EDITION_ID: multilateral-incomplete-2026
CONSERVATION_CHECK: strict-integer-sum
VERDICT_SET: SETTLED,BLOCKED_GRIDLOCK,BLOCKED_SOLVENCY,ABSTAIN

Under this clearing settlement rulebook requirement, all balances and legs are exact safe integers in cents with strict cash conservation (`sum(R_i') == sum(R_i)`).

Because this draft pack omits `reserve-floor`, any host evaluating a clearing batch against a receipt from `multilateral-incomplete-2026` MUST emit `ABSTAIN` and exit non-zero despite cryptographic receipt validity.
