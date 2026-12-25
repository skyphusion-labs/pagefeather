# Runbook: release the npm package

**Status: written 2026-12-09 for sprint np1209 (epic #2002, issue #2007).** This page is the operator's step list for one release. [releasing.md](../engineering/releasing.md) is the contract: it says what a release is and why. If this page and that page disagree, that page wins and this page has a defect.

A release makes three things: a GitHub Release with the bundle assets, an attestation of `a.SHA256SUMS`, of `SHA256SUMS` (the b-dosql bundle, #2244; the first release cut after #2244 merged is the first that has it) and of the WASIX operator `wasix.operator.tar.gz`, and the npm package `pagefeather` with provenance. Publishing the GitHub Release starts `release-bundle.yml`. That workflow dispatches `npm-publish.yml`. Pushing the tag alone starts neither workflow.

## Who does what

- **A maintainer** opens the release pull request.
- **An organization admin** creates the `v*` tag. Only admins can (ruleset 19175737, as [releasing.md](../engineering/releasing.md#the-npm-package-pagefeather2006) says), and the npm token path depends on that.
- **An npm owner of the package** re-creates the trusted publisher when it expires (step 7). No one else can.

## 1. The release pull request

For each release, check both direct MySQL assumptions (#4310). Record the
date and both answers in the release pull request. On 2026-12-24 the
[Workers TCP socket guide](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/)
said that outbound `connect()` uses a source prefix outside the published IP
ranges. The [VPC network guide](https://developers.cloudflare.com/workers-vpc/configuration/vpc-networks/)
said that the private binding does not support `starttls`.

If either answer changes, review the firewall rules and the private connection
path with the transport maintainer. Repeat the affected connection tests and
update the provider guide and support limits before changing the recommendation.


1. Change `VERSION` and `version` in `package.json` to the same new value, in one pull request. Before 1.0, a change that adds something is a MINOR bump. A fix is a PATCH bump.
2. Run `node tests/package/pack-files-test.mjs`. It fails when the two files differ.
3. Title: `chore(release): vX.Y.Z`. The body says why and lists the files.
4. Merge it through the merge queue (next section). Nobody pushes a release commit to `main`.

## 2. The merge queue

`main` merges through a merge queue. Use GraphQL. `gh pr view --json isInMergeQueue` does not exist.

**Enqueue.** Read the pull request id and the head sha. Then enqueue with `expectedHeadOid`. The call is refused when the head moved after you read it.

```sh
gh pr view <n> --repo skyphusion-labs/pagefeather --json id,headRefOid
gh api graphql -f query='mutation($id: ID!, $oid: GitObjectID) { enqueuePullRequest(input: {pullRequestId: $id, expectedHeadOid: $oid}) { mergeQueueEntry { state position } } }' -f id=<the id> -f oid=<the head sha>
```

**Read the state.**

```sh
gh api graphql -f query='{repository(owner:"skyphusion-labs",name:"pagefeather"){pullRequest(number:<n>){state isInMergeQueue mergeQueueEntry{state position}}}}'
```

**Read why a pull request left the queue.** Read the last `REMOVED_FROM_MERGE_QUEUE_EVENT`. Its `reason` is a word, for example `manual`, `failed_checks` or `merged` (read on #2061, 2026-12-09).

```sh
gh api graphql -f query='{repository(owner:"skyphusion-labs",name:"pagefeather"){pullRequest(number:<n>){timelineItems(itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT], last:3){nodes{... on RemovedFromMergeQueueEvent{reason createdAt}}}}}}'
```

**Rules.**

- The approval must come from someone other than the person who pushed last. A push after the approval discards it.
- The queue tests the merge onto the current `main`. Do not rebase or update an approved pull request only to catch up ([AGENTS.md](../../AGENTS.md)).
- After the merge, read `state` again. It must read `MERGED`. Then read the merge commit sha from `mergeCommit { oid }`; the tag in step 3 goes on that sha.

## 3. The signed tag

Tag the merge commit, with a signed annotated tag. Never tag a branch head. Sign it with the signing key that is registered on the GitHub account of the person or seat who makes the tag.

```sh
git fetch origin
git tag -s -a vX.Y.Z -m "vX.Y.Z" <merge commit sha>
git tag -v vX.Y.Z
git rev-parse "vX.Y.Z^{commit}"     # must print the merge commit sha
git push origin vX.Y.Z
```

`git push` of a `v*` tag works only for an admin. Do not move or delete a tag after you push it. A wrong tag means a new PATCH version.

**Check what GitHub says about the signature.** Do this right after the push, before you create the Release (step 4) and before you announce anything. `git tag -v` only shows that your own machine accepts the signature.

```sh
gh api repos/skyphusion-labs/pagefeather/git/tags/$(git rev-parse vX.Y.Z) --jq '.verification | {verified, reason}'
```

It must read `"verified": true` and `"reason": "valid"`. If it reads anything else, do not create the Release and do not announce. Do not move or delete the tag. Stop and report it.

Why: v0.7.0 and v0.7.1 read `valid`. v0.7.2 was signed with a key that GitHub does not know, and it reads `unknown_key` (#3838, measured 2026-12-24).

## 4. The GitHub Release

Write the notes to a file first. Never put the notes in a quoted shell string.

Scan the notes for secrets BEFORE you create the Release. A Release is public at once, and you cannot take back what it shows. The scan has a positive control: a planted fake key that the scan MUST catch. A scan that cannot go red proves nothing. Put the control, the scan and the create in ONE chain with `&&`, so a blind scan or a hit stops the upload.

```sh
# Keep control.md in a scratch folder, apart from notes.md.
# The key is built from two parts, so this page never holds a full key.
mkdir -p ~/scratch/release-notes-control
printf 'token ghp_%s\n' aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xY5zA7 > ~/scratch/release-notes-control/control.md
{ gitleaks dir --no-banner --redact ~/scratch/release-notes-control/control.md; test $? -eq 1; } \
  && gitleaks dir --no-banner --redact notes.md \
  && gh release create vX.Y.Z --verify-tag --title vX.Y.Z --notes-file notes.md
rm -f ~/scratch/release-notes-control/control.md
```

The chain stops at the first part that fails. gitleaks exits 1 on a hit. If the control exits 0, the scan is blind: nothing else runs, so fix the scan. If the scan of `notes.md` finds a hit, nothing is created: remove the secret from `notes.md` and run the whole chain again. Remove `control.md` after the run.

Once fleet-chezmoi#2981 lands, the lead runs `pf-release-create <repo> <tag> <notes>`. It does exactly this: the control, the scan and the create, chained.

**Why.** For v0.6.0 the scan did not pass before the upload (pagefeather#2758, comment 7865249740). The notes went up first. The scan was a separate step that nothing forced to run first.

`--verify-tag` refuses a tag that is not on the remote. Publishing the Release starts `release-bundle.yml`.

## 5. `release-bundle.yml` (job `publish`)

The job runs on the tag ref. It takes about 60 minutes in the worst case; its limit is 150 minutes (with the WASIX build) (the workflow file says why). It does these things, in order:

1. **Refusals.** It stops when the tag is not `vX.Y.Z`, when the run is not on `refs/tags/<tag>`, when the run's commit is not the tag's commit, when the tag is not on `main`, or when the Release already has assets. Assets are never replaced.
2. **Tests and build.** It runs the manifest, notices and upload tests. Then it builds the b-dosql bundle, the approach A bundle (`a.` prefix) and the WASIX operator (`deploy/release/build-wasix-release.sh`, `wasix.operator.tar.gz`).
3. **Paced upload (#2047).** `deploy/release/upload-assets.sh` uploads one file at a time with a pause between files (2 s by default). One upload of about 200 files in parallel hit GitHub's secondary rate limit in the v0.4.0 run, and a release left half uploaded can never be re-run. On a rate-limit answer, a pass ends. The script waits 60, 120, 240, 480 and 960 s, and then runs a new pass; the limit is 6 passes. A file on the Release with another size or digest is a red stop at once. At the end the Release must hold exactly the files given.
4. **Verify.** It downloads every asset again. It compares `SHA256SUMS`, `a.SHA256SUMS` and `wasix.operator.tar.gz` byte for byte with the files that the job built (#3855), before any attestation. It checks `SHA256SUMS` and `a.SHA256SUMS`, the manifests, and the notice files. A difference stops the job. Limit: the attestation covers the files as downloaded at that moment. It says nothing about a later change to an asset; `npm-publish.yml` checks the attestation, and an install checks the pin (section 6).
5. **Attest.** It makes an artifact attestation for the downloaded `a.SHA256SUMS`, one for the downloaded `SHA256SUMS` and one for the downloaded `wasix.operator.tar.gz` (`actions/attest-build-provenance`, three times).
6. **Dispatch.** It runs `gh workflow run npm-publish.yml --ref refs/tags/vX.Y.Z`. A tag that has no such workflow file prints a notice and publishes nothing to npm.

Read the run in the Actions tab. Every step must be green. Then read the Release page: it must hold `manifest.json`, `SHA256SUMS`, `a.SHA256SUMS`, `a.manifest.json`, `wasix.operator.tar.gz`, and the modules. (`gh release view vX.Y.Z --json assets -q '.assets | length'` read 205 for v0.4.2 on 2026-12-09.)

The release is not finished until the pull request "set the one-click download settings to vX.Y.Z" has merged (`oneclick-pins.yml`, #4553). If it did not appear, run `gh workflow run oneclick-pins.yml --ref main -f tag=vX.Y.Z`.

## 6. `npm-publish.yml` (job `publish`)

The job runs in the GitHub environment `npm`, on a `v*` tag ref only. A run on a branch ends red in the job `not-a-tag`; it never reads green by skipping. The job:

1. Checks that npm is 11.5.1 or later (the trusted-publishing floor).
2. **Refuses** a tag that is not `vX.Y.Z`, a tag that is not on `main`, a `VERSION` or `package.json` version that differs from the tag, and a version that npm already has. It first proves that `npm view pagefeather name` reads, so "absent" is never a guess.
3. Downloads the Release's assets. It keeps `wasix.operator.tar.gz` apart, then splits the rest by the `a.` prefix into two folders.
4. **Verifies the attestations** of `a.SHA256SUMS`, `SHA256SUMS` and `wasix.operator.tar.gz` (`gh attestation verify`: this repository, `release-bundle.yml`, the tag ref, the tag commit). It checks every asset of each set against its sums file. Then it **writes the pin**: the sha256 of each sums file and of the WASIX operator (`sha256`, `sha256Wp`, `sha256Wasmer`) and the tag, into `deploy/provision/bundle-pin.json`. The publish job tests the same tarball from an empty directory and npm cache on Node 22 and 24 before it publishes.
5. **Pack check.** It packs once. It checks the file list against `tests/package/golden-files.txt`, scans the unpacked tarball for secrets, and checks the pin inside it.
6. **Publishes that exact tarball.** The step before it prints one `publish-record:` line with the file name, version, commit, SHA-256 and sha512 integrity of the archive (#4599); the release record takes the digests from that line. The publish command is `npm publish <tgz> --provenance --access public --ignore-scripts`.
   Use that line for the release record only after the publish job succeeds, including the read-back from npm.
7. **Reads it back.** It polls `npm view` every 20 s, up to 45 times (15 minutes). The version must exist, `dist.integrity` must equal the packed tarball, and `dist.attestations` must be present. A different integrity is red at once.

## 7. The trusted publisher (OIDC)

npm trusts one workflow, by a trusted publisher setting on the package. There is no npm token.

| Field | Value |
| --- | --- |
| Provider | GitHub Actions |
| Owner | `skyphusion-labs` |
| Repository | `pagefeather` |
| Workflow file | `npm-publish.yml` |
| Environment | `npm` |

**Measured 2026-12-09: a trusted publisher that never completed a publish EXPIRED.** The config (id 78b70d31) was created 2026-11-20, and no publish ran on it. The first OIDC publish, for v0.4.1 (run 48310392034), failed at `npm publish --provenance` with `npm error code ENEEDAUTH`. The job had `environment: npm` and `id-token: write`. The error is `ENEEDAUTH`, not an OIDC message. So read an `ENEEDAUTH` as a trust-config problem first.

**Fix.** This is an npm OWNER step (Conrad). Re-create the trusted publisher with the five values above. Then run the publish again on the same tag. No new version is needed, because nothing was published:

```sh
gh workflow run npm-publish.yml --ref refs/tags/vX.Y.Z
```

The rerun for v0.4.1 (run 48311339009) published 0.4.1 with provenance.

**Limit, stated.** We know this one cause of `ENEEDAUTH`. We did not measure how long a config lives. We know only that one that never published had expired by day 19 (created 2026-11-20, failed 2026-12-09). After a long gap between releases, check the setting before you tag.

## 8. The operator's read-back

Do this after the run is green. Do not trust the green run alone. Use a scratch folder.

```sh
npm view pagefeather@X.Y.Z version dist.integrity dist.attestations.provenance.predicateType
npm view pagefeather dist-tags
```

Expected: the version you released; a `sha512-` integrity; the predicate type `https://slsa.dev/provenance/v1`; and `latest` set to the new version (for a normal release). On 2026-12-09, v0.4.2 read as `version = '0.4.2'`, that predicate type, and `latest` 0.4.2.

Then check the pin inside the tarball against the Release:

```sh
mkdir -p ~/scratch/npm-readback && cd ~/scratch/npm-readback
npm pack pagefeather@X.Y.Z --silent
tar -xzOf pagefeather-X.Y.Z.tgz package/deploy/provision/bundle-pin.json
gh release download vX.Y.Z --repo skyphusion-labs/pagefeather --pattern a.SHA256SUMS --dir .
shasum -a 256 a.SHA256SUMS
```

The `sha256` in `bundle-pin.json` must equal the `shasum` line, and `tag` must be `vX.Y.Z`. Do the same for `sha256Wp` with the asset `SHA256SUMS` (from the first release cut after #2244 merged). They were equal for v0.4.2 on 2026-12-09 (`1778a2a2...e9323c`). A mismatch means every install of that version refuses its bundle; cut a new PATCH.

## 9. When something fails

| What failed | What it means | What to do |
| --- | --- | --- |
| Release bundle build, upload or verify (before the attestation) | No usable bundle. Assets are never replaced, and a half-uploaded Release cannot be re-run. | Fix the cause on `main`. Cut a **new PATCH** (new PR, new tag, new Release). v0.4.0 is the example: its upload hit the rate limit, and v0.4.1 carries the paced upload. v0.4.0 is not on npm. |
| `npm-publish.yml` before step 6 of section 6, for a cause in code | Nothing was published. | Fix on `main`. Cut a new PATCH. |
| `npm publish` fails with `ENEEDAUTH` | The trusted publisher is missing or expired (section 7). | An npm owner re-creates it. Run `gh workflow run npm-publish.yml --ref refs/tags/vX.Y.Z` on the **same tag**. No new version. |
| Only the read-back is red | npm can be late. | Run `npm view pagefeather@X.Y.Z dist` first. If the version is there, check section 8. A rerun on the same tag then refuses at step 2 of section 6 because npm has the version. That refusal is the answer. |

Rules that hold in every row: a failed bundle means a new PATCH; a failed publish alone means a rerun on the same tag. Never replace the assets of a Release. Never replace a version npm already has.

## 10. Known flakes

- **Terraform download, curl 35 (#2071).** In the merge-group `ci` run for #2061 (run 48365823039), the step "Install Terraform 1.17.1 (checksum-verified)" got `curl: (35) Recv failure: Connection reset by peer` from releases.hashicorp.com. The pull request left the queue, and no code was wrong. **Re-enqueue it.** Read the removal reason first (section 2) to be sure it is this and not a real failure. The fix (a bounded retry on that curl) is an open issue.

## Related

- [releasing.md](../engineering/releasing.md): the contract.
- [npx-exit-proof.md](npx-exit-proof.md): the clean-room proof that a published version installs on a fresh box.
- [deploy/release/README.md](../../deploy/release/README.md): what is in the bundle.
