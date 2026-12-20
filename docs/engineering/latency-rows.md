# Latency run files (#2995)

A latency run file holds the load-test numbers of one conformance round. The form is strict. A person or a
generator reads the file with `tests/ci/latency_rows.py`, and nothing else reads it. The rules come from the threat
model TM-LT1218 (epic #2998). Each rule below names the MUST it answers.

## Where

One file per run: `docs/results/latency/<tag>.md`.

- The tag is the round tag of the verified run record. It must match `cq[a-z0-9]{4}`: lowercase ASCII only (MUST 14).
- The header of the file names the same tag. A file whose header tag differs from its name is refused.
- The directory may be absent. An absent directory is fine. An empty file, a file with a bad name, a sub-directory and
  a symlink are not (MUST 16).
- `docs/results`, `docs/results/latency` and the file must be real directories and a real file. A symlink at any of the
  three is refused. The file must not be larger than 16384 bytes (MUST 17).

## Form

Every line ends in one newline. The file has no CR, no tab, no blank line and no other line. It ends in one newline
(MUST 21). The file is ASCII only.

```
# Latency run cq7k2m: date 2026-12-18, main 0123456789abcdef0123456789abcdef01234567, mode round, 60 s per step
| Tier | Route | Clients | p50 ms | p95 ms | Requests | 4xx | 5xx | Timeouts | State |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| p-approach-a | browse | 1 | 112 | 240 | 3021 | 0 | 0 | 0 | MEASURED |
| p-approach-a | browse | 100 | not measured | not measured | not measured | not measured | not measured | not measured | ARM_TIMEOUT |
```

- Every latency number in the file is a number of the STORE site (`<SITE_TAG>d`, the sample store), on every tier (pagefeather#3555). The wp, wc and wc-api sites are compatibility sites and are never measured. The header and the rows do not repeat the site; this rule names it.
- Header: tag; date `YYYY-MM-DD` (a real calendar date); build sha (40 lowercase hex); mode `round` or `canary`;
  seconds per step (an integer from 1 to 60).
- Tier, in this order: `p-approach-a`, `p-paid-dosql`, `w-kind-a`, `w-b-dosql`.
- Route, in this order: `browse`, `cached`, `uncached`. Clients, in this order: `1`, `100`.
- Rows are in canonical order: tier, then route, then clients. A tier that is present has all six cells, once each.
  At least one tier is present. A cell twice, a missing cell or a row out of order is a refusal (MUST 20).

## Numbers

State `MEASURED` holds six integers (MUST 19):

- An integer is `0` or a digit 1 to 9 followed by digits 0 to 9. ASCII only. No sign, no point, no exponent, no leading zero.
- p50 and p95: 0 to 120000 ms. Requests: 1 to 30000 (the ceiling of one step). 4xx, 5xx and timeouts: 0 to requests.
- p50 is not above p95. 4xx plus 5xx plus timeouts is not above requests.
- Requests minus timeouts is at least 20 (the sample floor). A cell with fewer answers is `LOW_SAMPLE`, not a number.

A line that breaks a rule is refused. The parser never clamps a number and never repairs one.

## Not measured

Any other state is a code, and all six cells read `not measured` (MUST 29):
`ARM_NOT_RUN`, `ARM_TIMEOUT`, `ARM_FAILED`, `LOW_SAMPLE`, `PARSE`, `SCAN_HOLD`, `DEADLINE`.
A `MEASURED` row with the words, or a code with a number, is refused.

## What the percentiles cover

p50 and p95 cover answered requests, with any HTTP status. A request with no HTTP answer (a timeout or a broken connection) has no latency. It counts only under Timeouts.
So a fast 500 lowers the percentiles; read the 4xx and 5xx columns with them.

## What a refusal says

A refusal is a fixed code and a line number. It never holds a byte of the file: a row can hold text that the CI log
reads as a command (`::add-mask::`, `::error::`) (MUST 27). `tests/ci/latency_rows_test.py` plants such rows and checks
that none of their bytes reach the exception text, stdout or stderr.

## Run it

```
python3 -I tests/ci/latency_rows.py --check-dir docs/results/latency
python3 -I tests/ci/latency_rows_test.py
```

Exit 0: every entry parses, or the directory is absent. Exit 2: a refusal. The CI step is "Latency run files are
strict" in `.github/workflows/ci.yml`.

## Limits

- The parser proves the form and the ranges. It does not prove a number: code on a test box can write six false
  integers that pass every check (TM-LT1218, Limits). Review of the pull request is the control.
- The parser does not check that a file is only added, never changed. That is TM-LT1218 SHOULD 1.
