# Releasing

A release is a `vX.Y.Z` tag ([semantic versioning](https://semver.org/)) with a GitHub release holding `emde.exe`, `LICENSE`, `THIRD-PARTY-NOTICES.txt` and `SHA256SUMS.txt`.

## One-time setup

In the repository, open **Settings > Actions > General > Workflow permissions** and turn on **Allow GitHub Actions to create and approve pull requests**. Without it, "Prepare release" pushes the branch but cannot open the pull request. The default token permissions can stay read-only, and no secrets are needed.

## Making a release

1. **Prepare.** Open **Actions > Prepare release > Run workflow**, keep the branch on `main`, and pick `patch`, `minor` or `major`. It raises the version in `Cargo.toml`, `Cargo.lock`, `package.json` and `package-lock.json` and opens a pull request from `release/vX.Y.Z` with the release notes.
2. **Review and merge.** GitHub does not start CI by itself on a pull request opened by a workflow: select **Approve workflows to run** on the pull request. Merge when CI passes.
3. **Wait for the draft.** Merging starts the "Release" workflow. It tags the merge commit, builds from the tag on Windows, runs all tests and creates a **draft** release. It fails if the tag, the files and the version the exe reports do not match.
4. **Check the exe.** Download `emde.exe` from the draft. Check its checksum (`Get-FileHash emde.exe` against `SHA256SUMS.txt`) and its version (file properties > Details), then run it. It is not code-signed, so SmartScreen warns: **More info > Run anyway**.
5. **Publish** the draft.

## When something fails

- **Prepare release** failed after pushing the branch: delete the `release/vX.Y.Z` branch and run it again.
- **Release** failed for a passing reason (a download, a runner): use **Re-run failed jobs**. If a draft is left over, delete the draft first.
- **The release is wrong**: published tags and files are never replaced. Fix the problem on `main` and release a new patch version. An unpublished draft can be deleted.

## Locally

```sh
node tools/version.mjs current          # the version in the four files
node tools/version.mjs check vX.Y.Z     # fails if they differ from the tag
node tools/version.mjs bump patch       # edits the files
npm ci
node tools/notices.mjs target/THIRD-PARTY-NOTICES.txt
```

The notices script fails on a dependency that ships no license text. Add the text to `licenses/` and name it in `MISSING` in `tools/notices.mjs`. Release builds also link the C runtime statically (`RUSTFLAGS="-C target-feature=+crt-static"`), so the exe does not need the Visual C++ redistributable.
