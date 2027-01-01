# Release a new version

Publishing a release on GitHub runs `.github/workflows/release.yml`. It checks the version, runs
all the tests, publishes the five packages to npm, then publishes the base image to ghcr.io. A
merge into `main` never publishes anything.

## Each release

1. On a branch, run `npm run release:version -- 0.2.0` with the new version, then merge it into
   `main`.
2. On GitHub, open **Releases**, choose **Draft a new release**, and create the tag `v0.2.0` on
   `main`.
3. Publish it, then watch the **Actions** tab.

If a release fails halfway, run the failed jobs again. Packages already on npm are skipped.

## Once, before the first release

npm can only trust this repo for packages that already exist, so the first version is published by
hand:

1. On npmjs.com, create the free organisation `pipeotter`.
2. In this repo, on an up-to-date `main`, run:

   ```sh
   npm login
   npm publish --access public -w @pipeotter/runtime -w @pipeotter/testing \
     -w @pipeotter/brain-claude-code -w pipeotter -w create-pipeotter
   ```

3. On npmjs.com, open the settings of each of the five packages and add a **Trusted publisher**:
   GitHub Actions, organisation `LogicHuddle`, repository `Pipeotter`, workflow `release.yml`.
4. Publish the GitHub release `v0.1.0`. npm already has that version, so the packages are skipped
   and only the base image is published.
5. Release `0.1.1` with the steps above within two days. It is the first version npm accepts from
   GitHub, and npm may expire a trusted publisher that isn't used in that time.
6. After the first GitHub release, make the `pipeotter-base` package public in LogicHuddle's
   GitHub package settings. New agents' Dockerfiles start from that image.
