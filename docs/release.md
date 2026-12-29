# Release operations

A `v*` tag starts the release workflow. The tag and all three package versions must match. Core pins the native package at that same version. Update every package manifest and regenerate the lockfile before tagging.

The verification job has no npm publishing credential. It runs the code checks, release-orchestration tests, formatting and installed-consumer tests. It retains the exact verified archives and their SHA512 integrity values for 90 days.

Configure [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/) separately for `thesidedoor`, `thesidedoor-core` and `thesidedoor-flock`. Each uses GitHub Actions, the repository `affromero/sidedoor`, the workflow `release.yml` and no environment name. Allow direct publication. Confirm all three connections before tagging.

Only the publishing job has permission to request an OIDC identity. It runs Node 24, checks the workflow and tag, then compares all three archives with the registry before its first write. npm verifies the connection for each package during publication. Leave `NPM_TOKEN` and `NODE_AUTH_TOKEN` unset.

Publication proceeds in dependency order: native locking, core, then UI/connectivity. Packages publish with [npm provenance](https://docs.npmjs.com/generating-provenance-statements/). Each archive includes the matching public repository metadata. The script uses the supported tarball input to [`npm publish`](https://docs.npmjs.com/cli/v11/commands/npm-publish/) and does not rebuild the verified archive.

## A partial publication

Publication across packages is not atomic. If a later package fails, keep the retained workflow artifact and rerun the failed publishing job. The script verifies previously published versions against those exact archives before skipping them. A version with different contents is a conflict; do not replace the artifact to bypass it.

If npm stages a version before exposing it publicly, the publish job waits up to ten minutes for that exact archive. A retry accepts npm's staged-version conflict only after the archive becomes visible with the verified integrity. If visibility still times out, rerun the failed job with the retained artifact after npm exposes the version. The script reports each completed package. The concurrency group prevents simultaneous release runs. GitHub Actions may replace an older pending run when another tag arrives, so check each intended tag's workflow status.

## Acceptance

The final job installs the exact public versions in a fresh directory with an empty cache, then performs a clean `npm ci`. It compares the lockfile integrity values, checks native transitive resolution and actual file locking, loads ESM and CommonJS exports, and runs the AI example against a local HTTP fixture. This step receives no npm publication token.

These gates test package distribution. Each consuming application must also pass its own migrations, UI and runtime checks before upgrading its deployment.
