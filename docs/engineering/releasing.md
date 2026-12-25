# Releasing

**Status: current from issue #405.** This page is for a maintainer who cuts a release. A release publishes the WordPress bundle that the one-click admin downloads (#401). The operator's step list, with every command, is the runbook [npm-release.md](../runbooks/npm-release.md). This page is the contract.

## What a release is

A release is a version of this repository, `vX.Y.Z`. The version is in the file `VERSION`. A release has three parts, and it is not done until all three exist:

1. A **release pull request** that changes `VERSION` (and nothing else that is not reviewed). It merges through the normal gate. Nobody pushes a release commit to `main`.
2. An **annotated tag** `vX.Y.Z` on the merge commit of that pull request.
3. A **published GitHub Release** for that tag. People watch the Releases page, and publishing the Release starts the bundle build.

## Cut a release

1. Open a pull request that changes `VERSION` to the new version, for example `0.1.0`. Before 1.0, a change that adds something is a MINOR bump; a fix is a PATCH bump. The same pull request changes `version` in `package.json` to the same value; `tests/package/pack-files-test.mjs` fails when the two differ (pagefeather#2003).
2. When it is merged, tag the merge commit with a signed annotated tag:

   ```sh
   git fetch origin && git tag -s -a v0.1.0 -m "v0.1.0" <merge commit sha> && git push origin v0.1.0
   ```

   Before publishing, [verify the signed tag on GitHub](../runbooks/npm-release.md#3-the-signed-tag). Stop if GitHub cannot verify the signature or the tag points to another commit.

3. Publish the GitHub Release from the tag. Write the notes to a file first; never put the notes in a quoted shell string:

   ```sh
   gh release create v0.1.0 --verify-tag --title v0.1.0 --notes-file notes.md
   ```

4. Publishing starts `.github/workflows/release-bundle.yml` (job `publish`). Check that it is green. It:
   - refuses a tag that is not `vX.Y.Z`, a tag that is not on `main`, and a tag that does not match `VERSION`;
   - refuses a release that already has assets (assets are never replaced, see below);
   - builds both bundles with `deploy/release/build-bundle.sh` (the b-dosql bundle, then `BUNDLE_ENGINE=a` for the approach-A bundle of the Hyperdrive store, #431), builds the WASIX operator with `deploy/release/build-wasix-release.sh`, uploads the assets one file at a time with a pause between files, and a bounded retry when GitHub's secondary rate limit answers (`deploy/release/upload-assets.sh`, #2044; one parallel upload of about 200 files failed in the v0.4.0 run), then downloads them again and checks every file of each.

5. Read the Release page. It must list `manifest.json`, `SHA256SUMS`, `wordpress-static.tar.gz`, `NOTICE`, `SOURCE`, `LICENSES.tar.gz` and the modules (`index.js` and the `.wasm` and `.zip` files). A bundle with remote packs also lists `remote-packs-index.json` and `remote-packs.tar`. The approach-A bundle is the same names with the `a.` prefix.

If the build fails, fix the cause on `main` and cut the next PATCH version. To run the build again for a tag whose Release has no assets yet, run the workflow by hand ON THE TAG REF, with that tag (`gh workflow run release-bundle.yml --ref refs/tags/v0.1.0 -f tag=v0.1.0`). A run on any other ref, or on one tag with another tag's name in `-f tag`, is refused before anything is built, because the attestation below records the run's ref and commit and the npm publish pins on them. A tag from before this check rebuilds the same way, with `--ref` on that tag; that tag's own workflow file runs (no attestation, no npm).

## The npm package (pagefeather#2006)

The package `pagefeather` on npm is published by `.github/workflows/npm-publish.yml`, as part of the same release. There is no token and no manual `npm publish`: npm trusts that one workflow file in this repository, in the GitHub environment `npm`, and nothing else.

**The version.** The release pull request changes `VERSION` and `version` in `package.json` to the same value. The publish refuses a tag, `VERSION` and `package.json` that differ.

**What happens after the bundle job.** In `release-bundle.yml` (job `publish`), after the assets are uploaded and downloaded again and verified:

Before any attestation, the job compares the downloaded `SHA256SUMS`, `a.SHA256SUMS`, and `wasix.operator.tar.gz` byte for byte with the files that it built (#3855). A difference stops the job. The job then checks the downloaded assets against the two sums files. Limit: the attestation covers the files as downloaded at that moment. It says nothing about a later change to an asset; `npm-publish.yml` checks the attestation, and an install checks the pin.

1. It attests `a.SHA256SUMS`, `SHA256SUMS`, and `wasix.operator.tar.gz` (`actions/attest-build-provenance`, #2244). This ties each digest to this workflow, on this tag, at this commit. The first release cut after #2244 merged is the first with the second attestation; the npm package pins the b-dosql bundle only from that release on.
2. It starts `npm-publish.yml` ON THE TAG REF (`gh workflow run npm-publish.yml --ref refs/tags/vX.Y.Z`). There is no `workflow_run` and no input. The environment `npm` allows only `v*` tag refs, and only organization admins can create a `v*` tag (ruleset 19175737), so no branch and no pull request can reach the npm token.
3. Its job `pins` starts `oneclick-pins.yml` on `main` (#4553). That workflow checks the manifests of the release and opens one pull request that sets the three download settings in `deploy/oneclick/wrangler.toml`. It uses the GitHub App of the conformance results, so the pull request starts the required checks. It never merges. The release is not finished until that pull request has merged. The run is safe to start again: `gh workflow run oneclick-pins.yml --ref main -f tag=vX.Y.Z`. It adds no second pull request while one is open, or while a closed one still has its branch. After you close a pin pull request without a merge, delete the branch `release-pins/vX.Y.Z` to run that tag again. A closed pull request of one tag does not stop another tag.

`npm-publish.yml` (job `publish`) then:

1. Refuses a tag that is not `vX.Y.Z` on `main`, a `VERSION` or `package.json` version that differs from the tag, and a version that npm already has.
2. Downloads every release asset. It keeps the WASIX operator separate from the `a.*` and b-dosql sets, then runs `gh attestation verify` on the two sums files and the WASIX archive (signer `release-bundle.yml` of this repository, source ref `refs/tags/vX.Y.Z`, source commit the tag commit), checks each folder against its sums file (the same files, each at its digest), and writes the three digests and the tag into `deploy/provision/bundle-pin.json` (`sha256` for `a.SHA256SUMS`, `sha256Wp` for `SHA256SUMS`, and `sha256Wasmer` for the WASIX operator). That is the pin the CLI checks every bundle against. A release asset swapped after `release-bundle` built it has no valid attestation, so it is never pinned.
3. Packs once (`npm pack --ignore-scripts`), checks the tarball's file list against `tests/package/golden-files.txt`, scans the unpacked tarball for secrets and reference ids (`tests/ci/tarball-scan.sh`), and checks the pin inside it.
4. Publishes that exact tarball: `npm publish <tgz> --provenance --access public --ignore-scripts`.
5. Reads it back from npm (it can take a few minutes): the version exists, `dist.integrity` equals the packed tarball, and `dist.attestations` is present. A mismatch is red.

A pull request runs the `dry` job of the same file: no environment, no `id-token`, a made-up pin, the pack and both checks, and never a publish.

**If the publish fails.** Read the failed run. Nothing was published unless step 4 ran. If the cause is in the code, fix it on `main` and cut the next PATCH version (a new tag, a new release, new assets). Never re-run the workflow on assets that were replaced, and never replace the assets of a release to make the pin match: a release's assets are never replaced (see below), and a version that npm has is never replaced either. If only the read-back (step 5) is red, check `npm view pagefeather@X.Y.Z dist` first; npm can be late, and the same tag can be run again with `gh workflow run npm-publish.yml --ref refs/tags/vX.Y.Z` (the publish then refuses at step 1 if the version is already there, which is the answer).

**The trusted publisher expires if it never publishes (measured 2026-12-09).** The npm trusted publisher (GitHub, owner `skyphusion-labs`, repository `pagefeather`, workflow `npm-publish.yml`, environment `npm`) that never completed a publish EXPIRED. Config 78b70d31 was created 2026-11-20, and no publish ran on it. The first OIDC publish, for v0.4.1 (npm-publish run 48310392034), failed at `npm publish --provenance` with `npm error code ENEEDAUTH`, although the job had `environment: npm` and `id-token: write`. The failure is `ENEEDAUTH`, not an OIDC message, so read it as a trust-config problem first. The fix is an npm owner step: re-create the trusted publisher with those five values. Then run `gh workflow run npm-publish.yml --ref refs/tags/vX.Y.Z` on the same tag. No new version is needed, because nothing was published. That rerun (run 48311339009) published 0.4.1 with provenance. Limit: we did not measure how long a config lives; we know only that one that never published had expired by day 19.

**Limits.** The npm provenance covers the tarball. It covers the release assets only through the pin and the attestation above. Anyone with repository write can still delete or replace the assets of a published release; every install of that version then stops (fail closed), and the fix is a new version.

## Why assets are never replaced

The one-click admin checks each module against `manifest.json`, and it may pin the hashes of a release. Two builds of one commit are not the same byte for byte (zip timestamps, the OPcache). So replacing the assets of a release could break a site manager that already trusts them. A new build is a new version.

## Which engine a release ships

A version tag `vX.Y.Z` ships the pinned lean engine (`runtime/engine.lock`) in both the b-dosql bundle and the approach-A bundle (#771, #1027). `build-bundle.sh` packages that engine's notices (`lean-bundle`). `PHP_ENGINE=npm` ships the npm Playground engine (the binary pinned in `engine/UPSTREAM`, after `runtime/prepare.sh`) and the playground notices instead.

The custom engine (variant s1-lean) is a separate prerelease. Its assets are `pagefeather-engine-lean.js` and `pagefeather-engine-lean.wasm`. It carries notices by running `package-notices.sh <release dir> "" lean` before `SHA256SUMS`. That SOURCE names `engine/` at the tag, the pins and licences in `engine/licenses.tsv`, and `.github/workflows/pagefeather-engine.yml` (the variant in the lock, `LEAN_VARIANT`). `release-bundle.yml` does not publish that prerelease. To publish a new engine pin (#1556): put the reviewed pin in `runtime/engine-next.lock` (tag, `LEAN_VARIANT`, `LEAN_BUILD_RUN`, both sha256 values) and merge it; dispatch `pagefeather-engine` on main with `publish=true`, `lock=next` and `from_run` equal to its `LEAN_BUILD_RUN`; read the release assets back against the two hashes; then a second PR makes `engine.lock` say the same and deletes `engine-next.lock`. The default never names an asset that does not exist.

When a release changes `runtime/engine.lock`, add the WfP engine upgrade command to its release notes. See [Updating a site](../../deploy/wfp/README.md#updating-a-site) and #1957.

## The bundle

See [deploy/release/README.md](../../deploy/release/README.md) for what is in the bundle and how to check it.
