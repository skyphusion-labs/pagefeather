#!/usr/bin/env python3
"""Structure of .github/workflows/conformance-start.yml (ernst TM-CA1216 MUST 3, 4, 5, 26, 31). python3 -I tests/conformance/round/workflow_test.py

A line-level reading (no YAML library: the CI step runs with the stdlib only). Each rule is also run against a MUTATED copy of the file to prove the rule can fail.
"""
import json
import os
import re
import sys
from textwrap import indent

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.dont_write_bytecode = True
import start as T  # noqa: E402

WF = os.path.join(HERE, "..", "..", "..", ".github", "workflows", "conformance-start.yml")
CONCURRENCY = "concurrency:\n  group: conformance-round\n  cancel-in-progress: false\n"
JOB_CONCURRENCY = indent(CONCURRENCY, "    ")
KICK_CONDITION = "!cancelled() && needs.start.result == 'success'"
DEPLOY_SECRET = "CF_BOXLOG_DEPLOY_TOKEN"
FAILS = []


def check(label, cond):
    print(("ok   " if cond else "FAIL ") + label)
    if not cond:
        FAILS.append(label)


def problems(text):
    """Every rule, as a list of violated rule names."""
    bad = []
    lines = text.splitlines()
    code = [re.sub(r"\s+#.*$", "", l) for l in lines if not l.lstrip().startswith("#")]
    body = "\n".join(code)
    on = re.search(r"^on:\n((?:  .*\n|\n)+)", body + "\n", re.M)
    trig = set(re.findall(r"^  ([a-z_]+):", on.group(1), re.M)) if on else set()
    if trig != {"workflow_dispatch"}:
        bad.append("trigger-not-only-workflow_dispatch")
    if not re.search(r"^permissions: \{\}\s*$", body, re.M):
        bad.append("top-level-permissions-not-empty")
    for m in re.finditer(r"uses:\s*(\S+)", body):
        if not re.fullmatch(r"[\w./-]+@[0-9a-f]{40}", m.group(1)):
            bad.append("action-not-pinned-by-sha")
    if re.search(r"\bvars\.", body):
        bad.append("vars-context-used")
    names = set(re.findall(r"secrets\.([A-Z0-9_]+)", body))
    if not names <= set(T.SECRET_NAMES) | {"GITHUB_TOKEN", DEPLOY_SECRET}:
        bad.append("secret-not-in-pin-set")
    if not set(T.SECRET_NAMES) <= names:
        bad.append("pinned-secret-never-passed")
    # inputs reach a script only through env: an `${{ inputs.* }}` or `github.event.*` on a run: line or in a script body is refused
    for i, l in enumerate(code):
        if re.search(r"\$\{\{\s*(inputs|github\.event|github\.head_ref)", l) and not re.match(r"\s+[A-Z_]+:\s", l) and not re.match(r"\s+(ref|if):", l):
            bad.append("expression-outside-env")
    if re.search(r"run:.*\$\{\{", body):
        bad.append("expression-in-run-line")
    jobs = re.split(r"^  ([a-z_-]+):\n", body.split("\njobs:\n", 1)[1] if "\njobs:\n" in body else "", flags=re.M)
    J = {jobs[i]: jobs[i + 1] for i in range(1, len(jobs) - 1, 2)}
    if set(J) != {"gate", "approve", "boxlog-deploy", "start", "notify", "kick-collect"} or list(J)[-1:] != ["kick-collect"]:
        bad.append("jobs-or-kick-collect-order")
    kick = J.get("kick-collect", "")
    if not re.search(r"^" + re.escape("    needs: start\n    if: ${{ " + KICK_CONDITION + " }}") + r"$", kick, re.M):
        bad.append("kick-collect-start-success")
    if not re.search(r"^    permissions:\n      actions: write\n    steps:$", kick, re.M) or "id-token:" in kick:
        bad.append("kick-collect-permissions")
    if re.search(r"environment:|secrets\.|uses:", kick):
        bad.append("kick-collect-isolation")
    if not re.search(r'^          GH_TOKEN: \$\{\{ github\.token \}\}\n          GH_REPO: \$\{\{ github\.repository \}\}\n'
                     r'        run: gh api --silent --method POST "repos/\$GH_REPO/actions/workflows/conformance-collect\.yml/dispatches" -f ref=main$', kick, re.M):
        bad.append("kick-collect-dispatch")
    if re.search(r"run:[\s\S]*\$\{\{", kick):
        bad.append("kick-collect-expression-in-run")
    for n, t in J.items():
        if "timeout-minutes:" not in t:
            bad.append("no-timeout-" + n)
        condition = re.search(r"^    if:(.*)$", t, re.M)
        if n not in ("gate", "approve") and condition and not re.search(r"!cancelled\(\)|\balways\(\)", condition.group(1)):
            bad.append("status-function-missing-" + n)
    idt = [n for n, t in J.items() if "id-token: write" in t]
    if idt != ["start"]:
        bad.append("id-token-not-only-on-start")
    if "secrets." in J.get("gate", "") or "environment:" in J.get("gate", ""):
        bad.append("gate-holds-secret-or-environment")
    if "environment: conformance-unmerged" not in J.get("approve", ""):
        bad.append("approve-environment")
    if not re.search(r"environment: conformance\n", J.get("start", "")):
        bad.append("start-environment")
    if "secrets." in J.get("approve", "") or "secrets." in J.get("notify", ""):
        bad.append("secret-outside-start")
    # N4, N13 (pagefeather #3322): the box log Worker is deployed by its OWN job, before the mint job, holding one secret and contents: read
    dep, st0 = J.get("boxlog-deploy", ""), J.get("start", "")
    if set(re.findall(r"secrets\.([A-Z0-9_]+)", dep)) != {DEPLOY_SECRET}:
        bad.append("boxlog-deploy-secrets-not-only-the-deploy-token")
    if DEPLOY_SECRET in st0 or any(DEPLOY_SECRET in J.get(n, "") for n in ("gate", "approve", "notify", "kick-collect")):
        bad.append("deploy-token-outside-boxlog-deploy")
    if not re.search(r"^    permissions:\n      contents: read\n    outputs:", dep, re.M) or "id-token" in dep or "write" in dep:
        bad.append("boxlog-deploy-permissions-not-contents-read")
    if not re.search(r"^    needs: \[gate, approve, boxlog-deploy\]$", st0, re.M):
        bad.append("start-does-not-wait-for-boxlog-deploy")
    if not re.search(r"^    needs: \[gate, approve\]$", dep, re.M):
        bad.append("boxlog-deploy-needs")
    if re.search(r"\bnpx\b", dep) or not re.search(r"run: npm ci --prefix tests/conformance/boxlog/worker --ignore-scripts\b", dep) or re.search(r"run:.*\bwrangler\b", dep):
        bad.append("boxlog-deploy-npm")
    if re.search(r"\b(npm|npx|pnpm|yarn)\b", st0):
        bad.append("start-runs-npm-or-npx")
    if not re.search(r"START_BOXLOG_DEPLOY: \$\{\{ needs\.boxlog-deploy\.outputs\.result \}\}", st0):
        bad.append("start-not-given-the-deploy-result")
    if not re.search(r"^" + re.escape(JOB_CONCURRENCY), dep, re.M):
        bad.append("boxlog-deploy-concurrency")
    if re.search(r"^\s+ref:", J.get("start", ""), re.M):
        bad.append("start-checks-out-the-sha-under-test")
    if "if: ${{ always() }}" not in J.get("start", "") or "start.py cleanup" not in J.get("start", ""):
        bad.append("no-always-cleanup-step")
    st = J.get("start", "")
    if not re.search(r"uses: actions/checkout@[0-9a-f]{40}[^\n]*\n\s+with:\n(?:\s+[a-z-]+: .*\n)*?\s+fetch-depth: 0\b", st):
        bad.append("start-checkout-shallow")
    if not re.search(r"START_OUTCOME: \$\{\{ steps\.start\.outcome \}\}", st):
        bad.append("cleanup-not-given-the-start-outcome")
    if re.search(r"^concurrency\s*:", body, re.M):
        bad.append("top-level-concurrency")
    if not re.search(r"^" + re.escape(JOB_CONCURRENCY), st, re.M):
        bad.append("start-concurrency")
    for n in ("gate", "approve", "notify", "kick-collect"):
        if re.search(r"^    concurrency\s*:", J.get(n, ""), re.M):
            bad.append(n + "-concurrency")
    # #3049: the form offers exactly the modes plan.parse_mode accepts (a choice the code refuses fails the gate job)
    m = re.search(r"^      mode:\n(?:        .*\n)*?        options: \[([^\]]*)\]", body, re.M)
    offered = {x.strip() for x in m.group(1).split(",")} if m else set()
    accepted = set()
    for x in offered:
        try:
            T.P.parse_mode(x)
            accepted.add(x)
        except Exception:
            pass
    if not offered or offered != accepted or offered != set(T.P.K.MODES):
        bad.append("mode-options-not-plan-modes")
    if re.search(r"set -x|curl -v|ACTIONS_STEP_DEBUG|--verbose", text):
        bad.append("tracing")
    return sorted(set(bad))


text = open(WF).read()
bad = problems(text)
check("the shipped workflow breaks no rule" + (": " + ", ".join(bad) if bad else ""), not bad)
mutations = {
    "trigger-not-only-workflow_dispatch": ("workflow_dispatch:", "pull_request:\n  workflow_dispatch:"),
    "top-level-permissions-not-empty": ("\npermissions: {}\n", "\npermissions: write-all\n"),
    "action-not-pinned-by-sha": ("actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0\n        with:\n          fetch-depth", "actions/checkout@v4\n        with:\n          fetch-depth"),
    "vars-context-used": ("GH_REPO: ${{ github.repository }}", "GH_REPO: ${{ vars.REPO }}"),
    "secret-not-in-pin-set": ("CF_MINT_TOKEN: ${{ secrets.CF_MINT_TOKEN }}", "CF_MINT_TOKEN: ${{ secrets.CF_MINT_TOKEN }}\n          X: ${{ secrets.OTHER }}"),
    "pinned-secret-never-passed": ("RUN_RECORD_HMAC_KEY: ${{ secrets.RUN_RECORD_HMAC_KEY }}", "RUN_RECORD_HMAC_KEY: x"),
    "expression-in-run-line": ("run: python3 -I tests/conformance/round/start.py gate", "run: python3 -I tests/conformance/round/start.py gate ${{ inputs.sha }}"),
    "id-token-not-only-on-start": ("permissions:\n      contents: read\n    outputs:\n      merged", "permissions:\n      contents: read\n      id-token: write\n    outputs:\n      merged"),
    "gate-holds-secret-or-environment": ("  gate:\n    runs-on: ubuntu-latest", "  gate:\n    environment: conformance\n    runs-on: ubuntu-latest"),
    "start-checks-out-the-sha-under-test": ("persist-credentials: false\n      - name: START", "persist-credentials: false\n          ref: ${{ inputs.sha }}\n      - name: START"),
    "no-always-cleanup-step": ("if: ${{ always() }}\n        env:", "if: ${{ success() }}\n        env:"),
    "top-level-concurrency": ("\njobs:\n", "\n" + CONCURRENCY + "\njobs:\n"),
    "start-concurrency": (JOB_CONCURRENCY, ""),
    "mode-options-not-plan-modes": ("options: [canary, round]", "options: [canary, full]"),
    "tracing": ("run: python3 -I tests/conformance/round/start.py cleanup", "run: set -x; python3 -I tests/conformance/round/start.py cleanup"),
    "start-checkout-shallow": ("          fetch-depth: 0     # check_sha reads the floor commit and the first-parent line of main: a depth 1 clone refuses every merged sha\n          persist-credentials: false\n      - name: START", "          persist-credentials: false\n      - name: START"),
    "cleanup-not-given-the-start-outcome": ("START_OUTCOME: ${{ steps.start.outcome }}", "START_OUTCOME: success"),
    "boxlog-deploy-secrets-not-only-the-deploy-token": ("CF_BOXLOG_DEPLOY_TOKEN: ${{ secrets.CF_BOXLOG_DEPLOY_TOKEN }}", "CF_BOXLOG_DEPLOY_TOKEN: ${{ secrets.CF_BOXLOG_DEPLOY_TOKEN }}\n          X: ${{ secrets.CF_MINT_TOKEN }}"),
    "deploy-token-outside-boxlog-deploy": ("          CF_MINT_TOKEN: ${{ secrets.CF_MINT_TOKEN }}\n", "          CF_MINT_TOKEN: ${{ secrets.CF_MINT_TOKEN }}\n          X: ${{ secrets.CF_BOXLOG_DEPLOY_TOKEN }}\n"),
    "boxlog-deploy-permissions-not-contents-read": ("    permissions:\n      contents: read\n    outputs:\n      result:", "    permissions:\n      contents: read\n      id-token: write\n    outputs:\n      result:"),
    "start-does-not-wait-for-boxlog-deploy": ("needs: [gate, approve, boxlog-deploy]", "needs: [gate, approve]"),
    "boxlog-deploy-npm": ("npm ci --prefix tests/conformance/boxlog/worker --ignore-scripts", "npx" + " wrangler"),   # split: deploy/tests/wrangler-pin-test.sh scans every tracked file
    "start-runs-npm-or-npx": ("run: python3 -I tests/conformance/round/start.py start", "run: npm ci && python3 -I tests/conformance/round/start.py start"),
    "start-not-given-the-deploy-result": ("START_BOXLOG_DEPLOY: ${{ needs.boxlog-deploy.outputs.result }}", "START_BOXLOG_DEPLOY: ok"),
    "no-timeout-gate": ("    timeout-minutes: 10\n", ""),
    "kick-collect-start-success": ("needs.start.result == 'success'", "always()"),
    "kick-collect-permissions": ("      actions: write\n", "      actions: write\n      id-token: write\n"),
    "kick-collect-dispatch": ("-f ref=main", "-f ref=other"),
    "kick-collect-expression-in-run": ("repos/$GH_REPO/actions/", "repos/${{ github.repository }}/actions/"),
}
job_mutations = [
    ("start-concurrency", "group: conformance-round", "group: other"),
    ("start-concurrency", "cancel-in-progress: false", "cancel-in-progress: true"),
    ("kick-collect-start-success", KICK_CONDITION, "needs.start.result == 'success'"),
    ("status-function-missing-kick-collect", KICK_CONDITION, "needs.start.result == 'success'"),
]
for job in ("gate", "approve", "notify", "kick-collect"):
    heading = "  " + job + ":\n"
    job_mutations.append((job + "-concurrency", heading, heading + JOB_CONCURRENCY))
for line in ("    environment: conformance\n", "    env:\n      EXTRA: ${{ secrets.OTHER }}\n"):
    job_mutations.append(("kick-collect-isolation", "  kick-collect:\n", "  kick-collect:\n" + line))
job_mutations.append(("boxlog-deploy-concurrency", "    timeout-minutes: 15\n    environment: conformance\n    concurrency:\n      group: conformance-round\n      cancel-in-progress: false\n", "    timeout-minutes: 15\n    environment: conformance\n"))
job_mutations.append(("boxlog-deploy-needs", "needs: [gate, approve]\n    if: ${{ !cancelled() && needs.gate.result == 'success' && (needs.approve.result == 'success' || needs.approve.result == 'skipped') }}\n    runs-on: ubuntu-latest\n    timeout-minutes: 15", "needs: [gate]\n    if: ${{ !cancelled() && needs.gate.result == 'success' && (needs.approve.result == 'success' || needs.approve.result == 'skipped') }}\n    runs-on: ubuntu-latest\n    timeout-minutes: 15"))
job_mutations.append(("kick-collect-dispatch", "conformance-collect.yml/dispatches", "conformance-start.yml/dispatches"))
for rule, a, b in [(rule, a, b) for rule, (a, b) in mutations.items()] + job_mutations:
    ok = a in text
    check("mutation %s: the needle exists in the workflow" % rule, ok)
    if ok:
        check("mutation %s: the rule goes red" % rule, rule in problems(text.replace(a, b)))
_pins = os.path.join(HERE, "secret_pins.json")


def pin_problems(text, pins):
    """Every secret the workflow passes has a pin in secret_pins.json, the deploy token too (a missing pin must fail, not print a note)."""
    names = set(re.findall(r"secrets\.([A-Z0-9_]+)", text)) - {"GITHUB_TOKEN"}
    return ["no-pin-for-" + n for n in sorted(names) if not pins.get(n)]


_pj = json.load(open(_pins))
check("every secret the workflow passes has a pin, the deploy token included" + (": " + ", ".join(pin_problems(text, _pj)) if pin_problems(text, _pj) else ""), not pin_problems(text, _pj))
check("mutation: the deploy token without its pin goes red", pin_problems(text, {k: v for k, v in _pj.items() if k != DEPLOY_SECRET}) == ["no-pin-for-" + DEPLOY_SECRET])
check("mutation: a deploy token with an empty pin list goes red", pin_problems(text, dict(_pj, **{DEPLOY_SECRET: []})) == ["no-pin-for-" + DEPLOY_SECRET])
print("\n%s: %d failed" % ("FAILED" if FAILS else "all passed", len(FAILS)))
sys.exit(1 if FAILS else 0)
