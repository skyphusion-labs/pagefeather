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

Tests (both run by `deploy/box/tests/box-test.py`, so by CI): `s2-test.sh` checks static rules of the three scripts (no `cmd | grep -q`, no `_sqlimport`, database name, port 3306 or versions install in the job, tier A rows tagged) and runs each rule against a planted violation. `s2-behaviour-test.sh` RUNS the real functions of the scripts (the tarball check, the site.zip check, the box's read-only kind a precondition, the laptop prep, the identity files, the row tagging) on real tarballs and on shims that die on a closed pipe, then mutates every guard and demands RED.

Kind a (pc1202a) has no store import (`/_sqlimport` answers 409, #1478), and the box NEVER gets a database name, credential or route (lead ruling, #1649; the Azure database is reachable only from the laptop under a time-boxed lead firewall rule). Every database step is in `pc1202-s2-a-prep.sh`, which runs on the laptop as strummer while the lead holds the rule open, before the box is created:

| Step | Where |
| --- | --- |
| prefix and orders (SELECT, must be 900), products (Store API, must be 2609) | laptop prep |
| `/_ocversions` status; install and read back if the table or its 3 triggers are missing | laptop prep |
| the harness admin identity (made by `pc_lib.py identity`), its hash into user ID 1, ROW_COUNT 1 | laptop prep |
| record (time, orders, products, versions state, build id, prefix; no secret) and two creds lines | laptop, in `$A_PREP_OUT` and `$A_PREP_OUT.creds`, outside any git tree (refused inside one), mode 600, never committed |
| Store API products 2609 and `/_ocversions` status complete with 3 triggers, READ ONLY (exit 51, 60) | box job (`a_pre`; it installs nothing) |

The lead appends the two lines of `$A_PREP_OUT.creds` (`PC_ADMIN_PASSWORD_A`, `A_PREP_AT`) to the creds.env the box receives. The box builds the harness env file and run record from them (the record by `pc_lib` itself). Every tier A row carries `load_path`, which cites the prep record by its UTC time. The job does not remove pc1202a; the lead does at item 7. Inputs of the prep: `A_MYSQL_ENV` (0600 file with the four database names for the site's own user), `A_URL`, `A_SPIKE_TOKEN_FILE`, `A_PREP_OUT`; run it from the root of the integration checkout.

## Not proven until the first run (stated, not hidden)

- The scripts were never run. The build lines (`build_dosql`, `build_a`), the fixture placement (the fixture is copied into `build/wordpress/wp-content/plugins`, `site.zip` is rebuilt, and the script checks that the fixture and every plugin are in it), the identity install (the same bcrypt UPDATE the sample-store loader uses, through `/_dbimport` or `/_sqlimport`), and `site update` with `BUILD=0` on kind a (#1669, tested offline on the real update text, not run against an account) are written from the READMEs and `lib.sh`. Each has a CHECK that stops the box on a mismatch.
- The fixture is copied into the tree BEFORE `opcache.sh` and `file-trace.sh` (tier b) and before the packs (both tiers). It is inactive and not in `PLUGINS`, so the prime does not activate it. The control still has to fatal; if it does not, the controls fail and the run stops.
- The `-c` part of both build ids is made by `build.sh` before the fixture is added, so it names a tree WITHOUT the fixture. For two throwaway sites that is accepted: the id is not a true name of the content, and the rows say which fixture ran.
- Kind a is deployed by `site update` with `BUILD=0`, which uses the staged build in place and builds nothing (#1669). The harness is given the staged id as `PC_BUILD_ID` for both tiers and stops before any row when the live site reports another build.
- Native code in phase 2 is walled by user, file modes and an iptables owner rule, checked from pfjob's side on the box. A kernel bug or a mistake in the wall is not covered.
- Phase 1 (prep) is trusted by choice: apt, node, npm packages and terraform run as root before the wall, with no creds on the box.
- The build tarballs are uploaded to Cloudflare as the product bundle; root only checks paths, links and the build id, it does not read the code.
