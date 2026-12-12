# Reserve Floor Threshold — Edition A

RULE_ID: reserve-floor
EDITION_ID: bilateral-sequential-2026
RESERVE_FLOOR_CENTS: 40
MAX_SINGLE_LEG_CENTS: 1000000

Every clearing member participating in a settlement cycle under this clearing settlement rulebook requirement must maintain a non-negotiable intraday safety reserve floor of **40 cents** (`RESERVE_FLOOR_CENTS = 40`).

- No individual payment leg may exceed `1000000` cents (`MAX_SINGLE_LEG_CENTS = 1000000`).
- Any participant whose reserve would fall strictly below `40` cents cannot authorize a transfer without central-bank intraday credit.
- If a retrieved proof bundle omits this `reserve-floor` record, floor compliance is undecidable and the verifying host MUST fail closed with verdict `ABSTAIN`.
