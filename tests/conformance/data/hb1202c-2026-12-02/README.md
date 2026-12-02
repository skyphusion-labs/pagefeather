# hb1202c conformance, raw results (2026-12-02)

Behind the comment on #1593 (issuecomment-7341569027). Redacted on the box by `vps-run.sh redact`, then scanned (cookie, Authorization and URL-credential patterns of `docs/conformance.md`) on exactly the staged files: 0 matches. Traces and the Workers Logs pulls stay out.

- Pagefeather main `16ba925f9a0b74554bbcc1c6bee017e3481222d4` (#1620 not in it). Engine tag `e187d5fa1`.
- Build ids: wp site `hb1202c` `16ba925f9a0b-e187d5fa1-c11c17a08-wooprimed`; wc and wc-api site `hb1202d` `16ba925f9a0b-e187d5fa1-ca360c8c1-wooprimed`. Read from the box's build tree after `site add`, not from the live site.
- Browser: Cloudflare Browser Run, Chrome 152.0.7977.64, 1 worker. PF_TIER=WfP, WfP b-dosql, conformance build (CONFORMANCE=on THROWAWAY=1 OBSERVABILITY=1). Box: Vultr `vhp-8c-16gb-amd`, lax, script `tests/conformance/box-job.sh` (#1629).
- Pins and exclude lists as ev1130: `wp.txt` bb6012d90a90, `wc.txt` 36f208e247a5, `wc-api.txt` 991084c959f8.
- Runs (UTC): wp 08:47:34 to 08:52:14, 19 of 22; wc 08:59:05 to 09:44:04, 62 expected, 134 unexpected, 33 skipped of 229; wc-api STOP at the seed, 09:44:07 to 09:44:18.
- **Condition change against ev1130 (wc, wc-api):** a seed with no store reset ran first (`seed-pre-hb1202d.log.gz`), so the test plugins were active when the reset ran. ev1130 had no such seed. The wc rows are not a like-for-like comparison with the ev1130 STOP.
- `classified.json.gz` and `analyze.py`: the per-failure classes (OURS, SUITE, LATENCY, NOT CLASSIFIED) and the rule that made them; the Workers Logs input was not kept.
- The first box run of the same day failed on harness gaps and produced no rows; its files are not here.
