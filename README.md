# graspea/.github

The CI/CD parts shared by the GRASPEA .NET libraries, and the default security policy of the organisation's repositories.

| Path | What it is |
|---|---|
| [`actions/verify-release-tag`](actions/verify-release-tag/action.yml) | Composite action. Fails unless the release tag is annotated, SSH-signed by a key listed in the repository's allowed signers file, tagged by that signer, and on the default branch. |
| [`actions/release-check`](actions/release-check/action.yml) | Composite action. Reads the version from the tag, checks it against a version pattern, and extracts the version's `CHANGELOG.md` entry as the release notes. |
| [`SECURITY.md`](SECURITY.md) | The security policy GitHub shows for every repository of the organisation that has none of its own. It is the only default community health file here. |
| [`.github/workflows/ci.yml`](.github/workflows/ci.yml) | The tests of the actions, and a run of both actions as a caller uses them. |

Both actions run the runner's `node` and `git` (Node.js 20 or later), have no dependencies and use no other action. Their inputs reach the scripts through `env:`, never as expressions inside a script, and every check fails closed: a missing tag, branch, file or input is an error.

## Why the publish job is not shared

A library publishes to nuget.org with NuGet Trusted Publishing: nuget.org exchanges the job's GitHub OIDC token for a short-lived API key only when the token matches a policy that names the repository owner, the repository, the workflow file and, optionally, the environment. Those are the calling library's own repository and release workflow file. The job that holds `id-token: write`, runs in the library's `nuget` environment with its required reviewers, and pushes the packages therefore stays in each library's own `release.yml`, named in that library's policy. Only the checks that run before it are shared here.

## Usage

The release workflow of a library, triggered by a `v*` tag. Pin both actions to a full 40-character commit SHA of this repository in place of `<sha>`, with a comment that names it, as for every other action. This repository is released with signed annotated tags `vX.Y.Z`: pin the commit of a release tag and name the tag in the comment, so that Dependabot can propose the next release.

```yaml
name: release

on:
  push:
    tags: ['v*']

permissions: {}

jobs:
  check:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    outputs:
      version: ${{ steps.release.outputs.version }}
      prerelease: ${{ steps.release.outputs.prerelease }}
    steps:
      # Full history and the tag objects: the tag check needs the annotated tag and origin/<default branch>.
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: graspea/.github/actions/verify-release-tag@<sha> # vX.Y.Z
      - id: release
        uses: graspea/.github/actions/release-check@<sha> # vX.Y.Z

  # The library's own jobs follow, each with needs: check: its CI, then the publish job (environment nuget,
  # id-token: write, dotnet pack -p:Version="$VERSION" with VERSION from needs.check.outputs.version, NuGet/login,
  # dotnet nuget push).

  github-release:
    needs: [check, publish]
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      # The notes file is on the runner of the job that wrote it, so this job runs the check again.
      - id: release
        uses: graspea/.github/actions/release-check@<sha> # vX.Y.Z
      - env:
          GH_TOKEN: ${{ github.token }}
          GH_REPO: ${{ github.repository }}
          TAG: ${{ github.ref_name }}
          PRERELEASE: ${{ steps.release.outputs.prerelease }}
          NOTES_FILE: ${{ steps.release.outputs.notes-file }}
        run: |
          flags=()
          if [ "$PRERELEASE" = true ]; then flags+=(--prerelease); fi
          gh release create "$TAG" --verify-tag --title "$TAG" --notes-file "$NOTES_FILE" "${flags[@]}"
```

A library with another version scheme passes its grammar, for example four parts with an optional `-preview.N`:

```yaml
      - id: release
        uses: graspea/.github/actions/release-check@<sha> # vX.Y.Z
        with:
          version-pattern: '(0|[1-9][0-9]*)[.](0|[1-9][0-9]*)[.](0|[1-9][0-9]*)[.]([1-9][0-9]*)(-preview[.][1-9][0-9]*)?'
```

### `verify-release-tag`

| Input | Default | Meaning |
|---|---|---|
| `tag` | the tag of the run (`github.ref_name`) | The tag to verify, without `refs/tags/`. |
| `allowed-signers` | `.github/allowed_signers` | The git allowed signers file, read from the tagged commit and from the default branch. |
| `default-branch` | the repository's default branch | The branch that must contain the tagged commit, read as `origin/<branch>`. |

It fails unless the tag is annotated and its tag object carries this tag's name, its SSH signature verifies against the allowed signers file of the tagged commit, the signer and the key are also listed in that file on the default branch (removing a key there revokes it for every tag), the tagger is the signer, and the tagged commit is on the default branch. Every line of the file names one email address (no wildcards, no `cert-authority`) and limits the key to `namespaces="git"`. It does not parse versions. No outputs.

### `release-check`

| Input | Default | Meaning |
|---|---|---|
| `tag` | the tag of the run (`github.ref_name`) | The release tag, `v<version>`. |
| `version-pattern` | strict SemVer: `MAJOR.MINOR.PATCH` with an optional `-PRERELEASE`, no build metadata | A JavaScript regular expression that the whole version must match; the action anchors it. |

| Output | Value |
|---|---|
| `version` | The tag without its leading `v`. |
| `prerelease` | `true` when the version has a `-PRERELEASE` part, otherwise `false`. |
| `notes-file` | Absolute path of a file under `RUNNER_TEMP` with the version's `CHANGELOG.md` entry, without its heading, for `gh release create --notes-file`. |

It fails unless `CHANGELOG.md` in the working directory has exactly one `## [<version>] - YYYY-MM-DD` entry with a real date and a non-empty body, and no fenced code block in it is left open. The entry ends at the next `## ` heading outside a fenced code block; the last entry ends at the link reference definitions at the end of the file.

### What the caller provides

- `actions/checkout` of the tagged commit before both actions, with `fetch-depth: 0` (the annotated tag object and `origin/<default branch>`) and `persist-credentials: false`, in a job with `contents: read`.
- `release-check` in the same job as the step that reads `notes-file`.
- The checks run from the release workflow of the tagged commit, so a tag on a commit whose workflow leaves them out is not checked: they are advisory. The security boundary is the tag ruleset and the required reviewers of the `nuget` environment, who run the same check locally from a clone of the library before they approve:

  ```
  tag=v1.2.3
  git fetch origin --tags --force
  node <path to this repository>/actions/verify-release-tag/main.mjs --tag="$tag" --default-branch=main
  run=$(gh run list --repo <owner>/<library> --workflow release.yml --branch "$tag" --limit 1 --json databaseId --jq '.[0].databaseId')
  test "$(gh run view "$run" --repo <owner>/<library> --json headSha --jq .headSha)" = "$(git rev-parse "$tag^{commit}")" && echo "run $run is for $tag"
  ```

  The fetch replaces the local tags and `origin/main` with the pushed ones, so the check reads the pushed tag and the current allowed signers file; the last two lines check that the run waiting for approval builds the tag's commit. Every line must succeed; otherwise reject the deployment and delete the tag.

## Adding a library repository

1. `.github/allowed_signers`: one line per maintainer key, `<email> namespaces="git" <key type> <public key>`. The email is the maintainer's git `user.email`, which is also the tagger of their tags. Keys are added and removed only through reviewed pull requests.
2. `CHANGELOG.md` in the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) form; the release pull request adds `## [<version>] - YYYY-MM-DD`.
3. `.github/workflows/release.yml` as above, with `permissions: {}` at the top and every action pinned to a full commit SHA.
4. On nuget.org, a Trusted Publishing policy for the owner, the repository, `release.yml` and the environment `nuget`. In the repository, the variable `NUGET_USER` with the nuget.org profile name that `NuGet/login` signs in as (`user: ${{ vars.NUGET_USER }}` in the publish job).
5. A maintainers team, created by an organisation owner, with write access to the repository and named in `.github/CODEOWNERS`. In the repository settings: the environment `nuget` with required reviewers and the deployment tag rule `v*`; a tag ruleset that lets only the team create, update or delete `v*` tags, with the team as its only bypass actor; a ruleset for the default branch, with the team as bypass actor if it requires a code-owner review; private vulnerability reporting turned on, since `SECURITY.md` sends reporters there.
6. `.github/dependabot.yml` with the `github-actions` ecosystem, so that the SHA pins of the other actions stay current. This repository's release tags let Dependabot update the two `graspea/.github` pins as well.

A release is an SSH-signed annotated tag on the release pull request's merge commit, made with the listed key: `git -c gpg.format=ssh tag -s v1.2.3 -m v1.2.3`, then `git push origin v1.2.3`.

## Development

```
node --test
```

The tests need Node.js 20 or later, git with SSH signing and `ssh-keygen` on the `PATH`. They build throw-away repositories and keys in temp directories, with a `HOME` of their own, no global or system git configuration and no SSH agent.

## License

[MIT](LICENSE)
