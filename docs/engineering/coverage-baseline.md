# Check the coverage baseline (#2842)

Run `python3 -I tests/ci/coverage_gate_test.py`. At 4ae2849e the gate
compares `tests/ci/coverage-modules.txt` with all `runtime/index/*.mjs`
files. Update the list in the same change as a module addition or removal.
The JS rate divides total hit lines by total found lines. The padding test
adds five small files and checks that the loss in the larger file still shows.

For a pull request or merge group, the gate reads the base tree. Only a
base without both the gate and its floor file allows first introduction.
If the floor exists, a failed read stops the check even with valid output.
Check the fetch, tree listing and blob read before changing a floor.
See #2709 for manual runs and for tests whose removal leaves the rate unchanged.
