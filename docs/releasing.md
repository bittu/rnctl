# Releasing

All packages share one version.

## One-time setup

1. On npmjs.com, add a **trusted publisher** to every `@rnctl/*` package:
   repository `bittu/rnctl`, workflow `release.yml`, environment `npm`.
   A package must already exist on npm; publish a brand-new one by hand first.
2. In the GitHub repository, create an environment named `npm`. Add required
   reviewers if a release should wait for approval.

## Each release

1. Set the new version in every `package.json` and in the `version:` field of
   each plugin, then date the CHANGELOG entry.
2. `pnpm install && pnpm build && pnpm typecheck && pnpm test`
3. `DRY_RUN=1 ./scripts/publish.sh` and read the file lists.
4. Run the CLI against a real app on an iOS simulator and an Android emulator.
5. Merge, then tag: `git tag vX.Y.Z && git push origin vX.Y.Z`.

The workflow skips versions that are already published, so a partly failed
release can be re-run.
