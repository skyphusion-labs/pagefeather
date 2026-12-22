# Change the coverage workflow (#2843)

The coverage job pins checkout, the base SHA expression and the runtime
setup. The workflow can also set values for all jobs. The split guard
requires read access to contents and allows only the SQLite driver revision
in the shared environment. Use a 7 to 40 digit lowercase hexadecimal revision.
Put settings for a single job in that job. The guard also rejects workflow
defaults, including a replacement shell.

Run `python3 -I tests/ci/ci_split_test.py` after a workflow change. It tries
a Git configuration override, a base override, Node options and a change
to checkout permissions. See #2686 for the general split guard and #2709
for computed names and executable line counts.
