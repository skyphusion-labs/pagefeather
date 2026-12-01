# bd1201 root cause evidence (2026-12-01)

Throwaway WfP b-dosql site bd1201, main e4f36e4 (shipped engine e187d5fa1), build e4f36e435e77-e187d5fa1-c25b8dcb2-wooprimed, OBSERVABILITY=1. Excerpts are Workers Logs lines filtered by tools/timeline.py and tools/idlesum.py (path only, no query strings, no credentials). Times are UTC.
The raw events are not kept. tools/heavy.py and tools/hot.py read credentials from the operator scratch dir and print none.
