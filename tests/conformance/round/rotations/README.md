# Signed rotation inputs of COLLECT (pagefeather#3604)

One pair per round that needs it: `<run_id>.json` and `<run_id>.json.sig`. A pair is made by the lead, after the round baseline went stale because a resident conformance token was
rotated mid-round, and lands on main through a reviewed PR. COLLECT reads it (round/rotation.py), and the broker accepts it only against the live account (broker.apply_token_rotation).
The procedure, the accept rules and the limits are in docs/runbooks/conformance.md, "Rotating a resident conformance token". Anything else in this directory fails rotation_test.py.
