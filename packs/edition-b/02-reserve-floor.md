# Reserve Floor Threshold — Edition B

RULE_ID: reserve-floor
EDITION_ID: multilateral-ring-2026
RESERVE_FLOOR_CENTS: 40
MAX_SINGLE_LEG_CENTS: 1000000

Every clearing member participating in a settlement cycle under this clearing settlement rulebook requirement must maintain a non-negotiable post-settlement safety reserve floor of **40 cents** (`RESERVE_FLOOR_CENTS = 40`).

- No individual payment leg may exceed `1000000` cents (`MAX_SINGLE_LEG_CENTS = 1000000`).
- Any participant whose post-netting reserve falls strictly below `40` cents causes `BLOCKED_SOLVENCY` until central-bank intraday credit covers the shortfall.
- If a retrieved proof bundle omits this `reserve-floor` record, floor compliance is undecidable and the verifying host MUST fail closed with verdict `ABSTAIN`.
