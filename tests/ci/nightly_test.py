"""Run the watcher's Bash with a local gh stand-in. Requires jq."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import textwrap
import unittest

WORKFLOW = Path(__file__).resolve().parents[2] / ".github/workflows/ci-nightly-check.yml"
SCRIPT = textwrap.dedent(WORKFLOW.read_text().split("        run: |\n", 1)[1])
# Use the workflow's own jq filters. Persist the issue between calls.
GH = r'''
gh() {
    case "$1 $2" in
        ("api "*) jq -c "${!#}" runs.json ;;
        ("issue list") jq -r "${!#}" issues.json ;;
        ("issue create")
            echo '[{"number":17,"title":"ci nightly failed on main"}]' > issues.json
            echo create >> actions ;;
        ("issue comment") echo "comment $3" >> actions ;;
        (*) return 99 ;;
    esac
}
'''


class Nightly(unittest.TestCase):
    def test_failure_repeat_and_recovery(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "issues.json").write_text("[]")
            run = dict(id=42, status="completed", event="schedule", head_branch="main",
                       html_url="https://example.invalid/42", created_at="2026-01-01T00:00:00Z")
            for conclusion, code, actions in (("failure", 1, "create"),
                                               ("failure", 1, "create\ncomment 17"),
                                               ("success", 0, "create\ncomment 17")):
                run["conclusion"] = conclusion
                (root / "runs.json").write_text(json.dumps({"workflow_runs": [run]}))
                clock = """date() {
    case "$*" in
        "-u +%s") echo 1767225660 ;;
        "-u -d 2026-01-01T00:00:00Z +%s") echo 1767225600 ;;
        *) return 1 ;;
    esac
}
"""
                result = subprocess.run(["bash", "-c", GH + clock + SCRIPT], cwd=root,
                                        env={"PATH": os.environ["PATH"], "RUNNER_TEMP": tmp, "GH_REPO": "local/test"},
                                        capture_output=True, text=True)
                self.assertEqual(result.returncode, code, result.stderr)
                self.assertIn("did not succeed" if code else "nightly ci ok: run 42, age 60s", result.stdout)
                self.assertEqual((root / "actions").read_text().strip(), actions)


if __name__ == "__main__":
    unittest.main()
