"""Check kinds shared by preflight.py and round/start.py (#2849)."""

CHECK_KINDS = frozenset({
    "plan", "fakes-match-repo", "shell-syntax", "shellcheck", "box-outputs", "locals-clobber",
    "job-size", "creds-contract", "dry-run", "token-budget", "fixtures", "box-stack",
    "owned-names", "lane-prefix", "no-pf-mysql-test", "zone-vars", "no-network", "lead-files",
    "broker-caps", "broker-accepts-receipt", "job", "token-grants",
})
