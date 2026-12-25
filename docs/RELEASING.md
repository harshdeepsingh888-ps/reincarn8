# Releasing

Three packages are published to npm:
- `@reincarn8/sdk`;
- `@reincarn8/cli`;
- `@reincarn8/mcp`.

The server and the web UI ship together as a Docker image, `ghcr.io/harshdeepsingh888-ps/reincarn8-server`, not on npm. [`.github/workflows/server-image.yml`](../.github/workflows/server-image.yml) publishes it for x86-64 and ARM: `edge` and `sha-<commit>` from every push to `master`, and the version, such as `0.2.0` and `0.2`, and `latest` from the same `v*` tag as the packages. The examples ship from this repository only.

A tag `v*` pushed to GitHub publishes all three, from [`.github/workflows/release.yml`](../.github/workflows/release.yml), with npm trusted publishing:
- GitHub's OIDC token proves which workflow is publishing, so no npm token is stored anywhere;
- npm adds a provenance attestation, linking each version to the commit and the workflow run that built it;
- the publish job runs in the GitHub environment `npm`, so it waits for a required reviewer to approve it after the checks pass.

Every pull request also runs `npm publish --dry-run` for each package (the `publish-dry-run` job in `ci.yml`).

## One-time setup (manual)

These steps are yours to do once, on npmjs.com and on your machine. Nothing in the repository can do them.

1. **Create the `reincarn8` npm organization.**
   - At https://www.npmjs.com/org/create, create the organization `reincarn8` (the free plan publishes public packages). Its scope is `@reincarn8`.
   - Turn on two-factor authentication on your npm account.
2. **Create each package once, with a placeholder.** npm configures a trusted publisher per package, and a package must exist first. A placeholder version keeps `0.2.0` free for the workflow, so the first real release has provenance too. You need npm 11.5.1 or later (`npm install --global npm@11`) and Node.js 22.14 or later. In an empty folder outside the repository:

   ```bash
   npm login
   npm init -y
   npm pkg set name=@reincarn8/sdk version=0.0.1-bootstrap.0 description="Placeholder before the first release"
   npm publish --access public --tag bootstrap
   npm pkg set name=@reincarn8/cli
   npm publish --access public --tag bootstrap
   npm pkg set name=@reincarn8/mcp
   npm publish --access public --tag bootstrap
   ```

   The `bootstrap` dist-tag keeps the placeholder off `latest`.
3. **Reserve the name `reincarn8`**, from your own npm account, not from the workflow. Without it, `npx reincarn8` in a project that does not have `@reincarn8/cli` would run whatever package someone else published under that name. In another empty folder outside the repository, create three files.

   `package.json`:

   ```json
   {
     "name": "reincarn8",
     "version": "0.0.1",
     "description": "Placeholder: the Reincarn8 command line is @reincarn8/cli",
     "license": "MIT",
     "repository": {
       "type": "git",
       "url": "git+https://github.com/harshdeepsingh888-ps/reincarn8.git"
     },
     "bin": { "reincarn8": "index.js" }
   }
   ```

   `index.js`:

   ```js
   #!/usr/bin/env node
   console.error("The Reincarn8 command line is @reincarn8/cli. Install it in your project, then run this again:");
   console.error("  npm install --save-dev @reincarn8/cli");
   process.exit(1);
   ```

   `README.md`:

   ```markdown
   # reincarn8

   This package is a placeholder. The Reincarn8 command line is
   [@reincarn8/cli](https://www.npmjs.com/package/@reincarn8/cli):

       npm install --save-dev @reincarn8/cli
   ```

   Then publish it:

   ```bash
   npm publish --access public
   ```
4. **Create the `npm` environment on GitHub.** In the repository, open **Settings → Environments → New environment**, name it `npm`, and set:
   - **Required reviewers:** yourself, and anyone else who may approve a release. Leave **Prevent self-review** off if you are the only reviewer, or nobody can approve your own tag.
   - **Deployment branches and tags:** **Selected branches and tags**, with a tag rule `v*`, so only a release tag can use it.

   Required reviewers need a public repository, or a GitHub plan that offers them for private ones. Without them, the environment still works, but the publish job starts without waiting.
5. **Configure the trusted publisher** on every package, last, and **only when you are ready to push the release tag within 2 days**. npm expires a new trusted publisher that has not published successfully within 2 days. If that happens, delete it and add it again with the same values, then release within 2 days ([npm docs](https://docs.npmjs.com/trusted-publishers)). Once the first publish has worked, it stays.

   On npmjs.com, open the package, then **Settings → Trusted publishing → GitHub Actions**, and enter:

   | Field | Value |
   | --- | --- |
   | Organization or user | `harshdeepsingh888-ps` |
   | Repository | the repository's current name on GitHub (today `reincarn8`); npm compares it with the one that runs the workflow |
   | Workflow filename | `release.yml` |
   | Environment name | `npm` |
   | Allowed actions | tick **`npm publish`** |

   By default a new trusted publisher may only run `npm stage publish`, and the workflow's `npm publish` would be refused. npm does not check these values when you save them: a mistake shows up only when the workflow publishes. A saved publisher cannot be edited, so to correct one, delete it and add it again.

   npm then accepts a publish only from that workflow running in that environment. Then, in the same settings, choose **Require two-factor authentication and disallow tokens**. The workflow does not need a token, and nobody else can publish with one.

### Adding `@reincarn8/mcp` to a finished setup

The MCP server came after the SDK and the CLI. If their setup is done, only this is left, before the first release that has `packages/mcp`:

1. **Create the package**, in an empty folder outside the repository:

   ```bash
   npm login
   npm init -y
   npm pkg set name=@reincarn8/mcp version=0.0.1-bootstrap.0 description="Placeholder before the first release"
   npm publish --access public --tag bootstrap
   ```

2. **Add its trusted publisher**, within 2 days of pushing the tag. Open <https://www.npmjs.com/package/@reincarn8/mcp>, then **Settings → Trusted publishing → GitHub Actions**, and enter the same values as in step 5 above: `harshdeepsingh888-ps`, the repository's name, `release.yml`, `npm`, and tick **`npm publish`**.
3. In the same settings, choose **Require two-factor authentication and disallow tokens**.
4. **After that release**, deprecate the placeholder:

   ```bash
   npm deprecate @reincarn8/mcp@0.0.1-bootstrap.0 "Placeholder; use a later version"
   ```

If this is not done when the tag is pushed, the workflow publishes the SDK and the CLI, and fails at the MCP server. Do it then, and choose **Re-run failed jobs**: the two that are published are skipped.

### The server image on GitHub

The first push to `master` that runs the **Server image** workflow creates the package on GitHub. It may start as **private**, and then nobody else can download it. Nothing in the workflow can change that. Once, after that run is green:

1. On GitHub, open your profile, then the **Packages** tab, then **reincarn8-server**. Or go straight to <https://github.com/users/harshdeepsingh888-ps/packages/container/package/reincarn8-server>.
2. If a **Private** label is beside its name, choose **Package settings**, on the right.
3. At the bottom, under **Danger Zone**, choose **Change visibility**.
4. Choose **Public**, type `reincarn8-server` to confirm, and choose **I understand the consequences, change package visibility**. GitHub does not let a public package become private again.
5. Check it as a stranger would, with no login:

   ```bash
   docker logout ghcr.io
   docker manifest inspect ghcr.io/harshdeepsingh888-ps/reincarn8-server:edge
   ```

   It lists `amd64` and `arm64`. `denied` or `unauthorized` means that the package is still private.

## Each release

Below, `X.Y.Z` is the version you release.

1. **Set the version.** The three packages move together. Change `version` in `packages/sdk/package.json`, then run:

   ```bash
   node scripts/version-pins.mjs
   ```

   It lists every other place that still names another version. Change them until it prints that every place agrees. CI and the release workflows run the same check. These are the places:

   | Where | What |
   | --- | --- |
   | `packages/sdk/package.json`, `packages/cli/package.json`, `packages/mcp/package.json` | `version` |
   | `packages/sdk/src/version.ts` | `SDK_VERSION` |
   | `examples/basic-agent/package.json`, `examples/study-agent/package.json` | The `@reincarn8/sdk` dependency |
   | `packages/web/src/lib/repo.ts` | `DOCS_REF`, the tag the viewer's docs links open: `vX.Y.Z` |
   | `README.md`, `actions/replay-tests/README.md` | The replay-tests action's pins: `@vX.Y.Z` |
   | `docs/SELF_HOSTING.md` | The image tags of one release: `X.Y.Z` and `X.Y` |
   | `docker-compose.image.yml` | The example tag in the comment above `image:` |
   | `packages/cli/README.md` | The CLI's version in `doctor`'s sample output |

   Two things are not in that check:
   - **`package-lock.json`:** run `npm install` at the root. Exactly five lines change: the three packages' versions and the two examples' dependency.
   - **`CHANGELOG.md`:** the next step.
2. **Update the changelog.** In `CHANGELOG.md`, move the entries this release ships from `## [Unreleased]` into a new `## [X.Y.Z] - <YYYY-MM-DD>` section below it, as [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) does. The date is the day you push the tag, so set it last. The Python SDK's entries stay under `## [Unreleased]`, unless you release it too ([python/RELEASING.md](../python/RELEASING.md)).
3. **Remove the pre-release notes.** Every note that holds only until the packages are on npm has a `pre-release-note` marker naming `npm` on the line before it. Run `node scripts/release-guard.mjs npm`, remove every note it lists together with its marker, and run it again until it prints "No pre-release notes for npm." If a file is listed under `NOT_PUBLISHED` in `scripts/release-guard.test.mjs`, take it off that list. The Release workflow runs the same check and stops while any note is left.
4. **Check everything** on a clean checkout of the branch, with a disposable PostgreSQL database in `TEST_DATABASE_URL`:

   ```bash
   npm ci
   npm run typecheck
   npm run build
   npm test
   npm run test:pack
   npm run test:e2e
   ```

   `test:pack` packs the three packages, installs the tarballs in an empty project, and checks:
   - ESM and CommonJS imports of `@reincarn8/sdk` and `@reincarn8/sdk/testing`;
   - the types under `nodenext` and `bundler` resolution;
   - that the `reincarn8` bin runs;
   - that the `reincarn8-mcp` bin answers an MCP client.

5. **Look at what will be published:**

   ```bash
   npm pack --dry-run -w @reincarn8/sdk
   npm pack --dry-run -w @reincarn8/cli
   npm pack --dry-run -w @reincarn8/mcp
   ```

   Each tarball holds only `dist/`, `README.md`, `LICENSE` and `package.json`, and the CLI's and the MCP server's also `bin/`.
6. **Merge to `master`** when you are ready to push the tag: until it is there, the demo's docs links and the action's pins name a tag that does not exist.
7. **Push a tag** on that merge commit. This is what publishes:

   ```bash
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin vX.Y.Z
   ```

   The Release workflow checks that the tag matches every package's version, and runs the typecheck, build, tests and pack test. Then its publish job waits in the `npm` environment: open the run under the repository's **Actions** tab, choose **Review deployments**, and approve it. It then publishes `@reincarn8/sdk`, `@reincarn8/cli` and `@reincarn8/mcp`, in that order, with provenance. To stop a release, reject it there instead. If it fails before publishing, fix the problem, delete the tag (`git push origin :refs/tags/vX.Y.Z` and `git tag -d vX.Y.Z`), and tag again. If some packages were published and a later one was not, choose **Re-run failed jobs** on the same run instead: it skips those that npm already has. Do not move the tag then, because npm never takes the same version twice.
   The same tag starts the **Server image** workflow, which checks the version and the notes again, starts the image, and publishes it as `X.Y.Z`, `X.Y` and `latest`. It does not wait for the `npm` approval.
8. **Create a GitHub release** from the tag, with the changelog section as its notes.
9. **After a package's first release only**, mark its placeholder deprecated:

   ```bash
   npm deprecate @reincarn8/<package>@0.0.1-bootstrap.0 "Placeholder; use a later version"
   ```

### If a publish job fails

- **"check the tag and the packages" fails.** Nothing was published. Fix the problem on `master`, delete the tag
  and tag again, as [step 7](#each-release) says. CI's "release checks" job runs the same checks on Node 24 on
  every pull request, so this should be rare.
- **"publish to npm" fails with `E404 Not Found - PUT https://registry.npmjs.org/@reincarn8%2f…`**, right after
  "Provenance statement published". The trusted publisher on npmjs.com does not match the run. On each package's
  **Settings → Trusted Publisher**, check the five fields: GitHub Actions, `harshdeepsingh888-ps`, `reincarn8`,
  `release.yml` (the file name only) and `npm`. Then choose **Re-run failed jobs** on the same run. Do not move
  the tag. The re-run waits for your approval in the `npm` environment again.
  - **If only a new package failed,** the ones before it are already published, and the re-run skips them.
  - **"Pending validation"** on a new trusted publisher is not an error. npm validates it at its first publish.
- **npm lists a version `0.0.0-stage` that nobody published.** That is expected: npm adds this stub itself when a package
  is first published, for its staged publishing.

## Not automatic

None of these happen on their own:
- Nothing bumps versions, writes the changelog or creates tags.
- Nothing creates GitHub releases.
- Nothing deprecates or unpublishes a bad release. Use `npm deprecate`; unpublishing is limited by npm's policy.
- Nothing removes old server images: every push to `master` adds a `sha-<commit>` tag.
