#!/usr/bin/env python3
# preflight fake of deploy/wfp/site_settings.py: `get <bucket> <file>` writes a settings record.
import json, sys
if len(sys.argv) >= 4 and sys.argv[1] == "get":
    open(sys.argv[3], "w").write(json.dumps({"v": 1, "settings": {"CRON_INTERVAL_MS": "30000"}}))
