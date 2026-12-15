# Releasing Comic Vine SDK

The release workflow audits dependencies and prepares version changes on a
`release/changesets-…` branch. Open the pull request linked in the workflow
summary and merge it after the normal checks pass. Repository settings prevent
the Actions token from opening that pull request automatically.

When the version increase lands on main, the workflow builds and tests the
package, saves the exact tarball and Git bundle as a `release-candidate` artifact,
and waits for successful CI on that merged commit. It pushes the version tag
before publishing the saved tarball through npm trusted publishing. It never
pushes generated commits directly to main and does not require a deploy key.

Runtime dependency changes automatically receive a patch Changeset during
preparation. Other publishing changes should include a Changeset. Development
and documentation dependency fixes do not require a package release.

If publishing or GitHub release creation fails, dispatch the release workflow on
main with `recovery_run_id` set to the original run ID. Recovery uses the original
tarball, verifies its integrity, requires its commit to be merged into main, and
rejects conflicting tags or an npm version with different contents. Artifacts
expire after 90 days. Do not recover artifacts from the former publish-before-push
workflow; reconcile those versions manually.

For a merged version that was never staged, `publish_existing` stages and
validates the current version. Do not use this to rebuild an already published
version: use its original recovery artifact instead. Recovery and
`publish_existing` cannot be combined.

Run `bun run build && bun run test:release` to exercise preparation, protected
branch behavior, publication ordering, CI gating, and recovery locally. These
tests use temporary Git repositories and mocked npm publication.
