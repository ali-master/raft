# Publishing Raft

The [release workflow](../.github/workflows/release.yml) runs when a version tag is pushed to `ali-master/raft`. It checks that the tagged commit is reachable from `master`. A branch push alone does not publish.

| Example tag | npm version | npm dist-tag |
| --- | --- | --- |
| `v0.1.1` | `0.1.1` | `latest` |
| `v0.2.0-rc.1` | `0.2.0-rc.1` | `next` |

Prereleases support `alpha.N`, `beta.N` and `rc.N`. Use a new version, with no leading zeroes or build metadata. All public workspaces share the tag version, including the Raft playground and KV SDK. The private NestJS playground stays local.

## Check a candidate

Use a clean checkout with Docker, Node from `.nvmrc` and Bun from `.bun-version`. Choose an unused tag for the dry run.

```sh
tag=v0.1.1
out=$(mktemp -d)
bun install --frozen-lockfile
bun test scripts/release.test.mjs
bash scripts/build-release.sh
bun scripts/release.mjs pack "$tag" "$out"
bun scripts/release.mjs dry-run "$tag" "$out"
```

The build generates the SDK from the tagged KV server using a disposable Redis container, builds the workspaces and checks types. Packing sets the version and local dependency ranges in the archives, then restores the source manifests. No version commit or lockfile edit is required. The dry run checks npm metadata and calls `npm publish --dry-run` for pending archives.

## Publish

After reviewing the commit and tests on `master`, push just the intended tag. This triggers a **public npm release**.

```sh
git tag -a "$tag" -m "Raft $tag"
git push origin "refs/tags/$tag"
```

Follow [release runs](https://github.com/ali-master/raft/actions/workflows/release.yml). The publish job inspects the archives before uploading any package, publishes dependencies first, and compares SHA-512 integrity and dist-tags with the registry. GitHub release notes follow successful publication.

## Trust and recovery

Each package trusts GitHub repository `ali-master/raft`, workflow filename `release.yml`, environment `npm-production`, with direct publishing enabled. The environment permits only tags matching `v*.*.*`. Only the publish job receives `id-token: write`. No npm token secret is needed. See [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/).

To add a public workspace, register its name on npm, configure the same publisher, and update the package count in the release test. Run these commands as an npm maintainer, replacing the example name.

```sh
npm trust github @usex/raft-example --repo=ali-master/raft --file=release.yml --env=npm-production --allow-publish
npm trust list @usex/raft-example
```

If publication stops partway through, rerun the failed jobs to reuse the original archives. The workflow skips identical published versions and rejects conflicting archives or a backwards dist-tag change. For conflicting content, fix the source and cut a fresh version. If GitHub blocks the job before startup, resolve the reported Actions account or runner issue first.
