# pc1202 stage s2: the box job (three phases)

Sprint pc1202 (#1649). The job is split so that third-party code never runs with a credential on the box (`deploy/box/README.md`, `create --creds-late`).

| Phase | File | Runs as | Creds on box | What it does |
| --- | --- | --- | --- | --- |
| 1 prep | `pc1202-s2-prep.sh` | root | no | tools from pinned sources, a root-owned clone at PF_SHA, packages and engine, the sample store (pin checked) |
| 2 untrusted | `pc1202-s2-untrusted.sh` | `pfjob`, 2 h limit | no | its own clone at PF_SHA, plugin fetch (sha256 pins), unzip, both builds, opcache prime, the control fixture, `build-*.tgz` |
| 3 job | `pc1202-s2-job.sh` | root | yes (after build-done) | checks the tarballs as data, extracts them into the root clone, deploys with `BUILD=0`, bindings read-back, sample store, identity, harness per tier, finalize |

Operator steps (the lead runs them; nothing here is a secret):

1. Replace `__PF_SHA__` (prep and untrusted) and `__FIXTURE_URL__` (prep, a 1 h presigned GET of the sample store) with `sed`, read the files back.
2. `BOX_OUTPUTS="out.tgz STOP.txt" python3 -I deploy/box/box.py create pc1202s2 pc1202-s2-job.sh --creds-late --prep pc1202-s2-prep.sh --untrusted pc1202-s2-untrusted.sh`
3. `box.py status pc1202s2` until `build-done` is true and `FAILED` is false. Only then `box.py release pc1202s2 <creds.env>` (it refuses otherwise).
4. `box.py fetch`, `box.py destroy` (reads the creds object back 404).

Tests (both run by `deploy/box/tests/box-test.py`, so by CI): `s2-test.sh` checks static rules of the three scripts (no `cmd | grep -q`, no `_sqlimport` in the job, tier A rows tagged) and runs each rule against a planted violation. `s2-behaviour-test.sh` RUNS the real functions of the scripts (the tarball check, the site.zip check, the kind a precondition, the identity update, the row tagging) on real tarballs and on shims that die on a closed pipe, then mutates every guard and demands RED.

Kind a (pc1202a) has no store import (`/_sqlimport` answers 409, #1478). The store was loaded in s1 with a mysql client; the job only READS IT BACK (2609 products by the Store API, 900 orders by a SELECT, the object-cache versions table with its 3 triggers, reinstalled if missing) and stops before any plugin row on a mismatch. Every tier A row carries `load_path`. The job does not remove pc1202a; the lead does at item 7. The kind a admin password goes into user ID 1 by the mysql client with the creds file's MYSQL_* names (a 0600 defaults file, deleted at finalize).

## Not proven until the first run (stated, not hidden)

- The scripts were never run. The build lines (`build_dosql`, `build_a`), the fixture placement (the fixture is copied into `build/wordpress/wp-content/plugins`, `site.zip` is rebuilt, and the script checks that the fixture and every plugin are in it), the identity install (the same bcrypt UPDATE the sample-store loader uses, through `/_dbimport` or `/_sqlimport`), and `site update` with `BUILD=0` on kind a are written from the READMEs and `lib.sh`. Each has a CHECK that stops the box on a mismatch.
- The fixture is added after `build.sh` and after the opcache prime, so it is not primed. The control still has to fatal; if it does not, the controls fail and the run stops.
- Native code in phase 2 is walled by user, file modes and an iptables owner rule, checked from pfjob's side on the box. A kernel bug or a mistake in the wall is not covered.
- Phase 1 (prep) is trusted by choice: apt, node, npm packages and terraform run as root before the wall, with no creds on the box.
- The build tarballs are uploaded to Cloudflare as the product bundle; root only checks paths, links and the build id, it does not read the code.
