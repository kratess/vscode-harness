# Release checklist

## GitHub builds

The `Build VS Code extension` workflow runs on pushes, pull requests, and manual
runs from the Actions tab. It installs dependencies on Windows, checks syntax,
packages a Windows x64 VSIX, and stores it as an artifact for 14 days. Open a
successful run under **Actions**, then download `harness-console-win32-x64` from
**Artifacts** and extract the VSIX from the ZIP. In VS Code, run **Extensions:
Install from VSIX...** to install it.

No secrets are required. The build workflow packages without publishing to the
Marketplace or creating GitHub releases.

## Automatic Marketplace publishing

The `Publish VS Code extension` workflow publishes Windows x64 packages when a
`v*` tag is pushed. Ordinary commits and pull requests only build. The tag must
exactly match `v` plus the version in both package files (for example, `v0.0.20`).
Packaging and syntax checks must pass before publishing.

### One-time setup

In [Marketplace publisher management](https://marketplace.visualstudio.com/manage/publishers/),
open publisher `kratess`, select **Trusted Publishing**, and create a policy:

- Repository owner: `kratess`
- Repository: `vscode-harness`
- Workflow: `publish-extension.yml`
- Environment: leave empty (the workflow does not use a GitHub environment)

This uses GitHub OIDC; no `VSCE_PAT` secret is needed. See Microsoft's
[Trusted Publishing instructions](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#publish-with-github-actions-and-trusted-publishing).
For a private repository, run the workflow within 48 hours after creating the policy.
Limit who can create `v*` tags using GitHub repository rules, since these tags publish releases.

### Release a new version

After completing the smoke checks below, update both package versions, commit,
and push the commit and matching tag. For example, from a clean checkout:

```sh
npm version patch --no-git-tag-version
git add package.json package-lock.json
git commit -m "Release 0.0.20"
git push origin HEAD
git tag v0.0.20
git push origin v0.0.20
```

Replace `0.0.20` with the version produced by `npm version`. Check the publishing
run in GitHub Actions. Do not reuse a version already published to Marketplace.
To retry a failed run after fixing authentication, use **Re-run failed jobs**;
if publication already succeeded, prepare a new version instead.

## Publishing

1. Confirm that `publisher` in `package.json` matches your registered Marketplace
   publisher ID (`kratess`).
2. Preserve the Apache 2.0 `LICENSE` and `NOTICE` files and the dependencies'
   license notices. Confirm the repository URL in `package.json` is correct.
3. Update the version in `package.json` and `package-lock.json` together when
   preparing a new release.
4. Run `npm ci` and `npm run check` on Windows x64.
5. With the VS Code extension packaging CLI available, inspect and build:

   ```sh
   npx @vscode/vsce ls
   npx @vscode/vsce package --target win32-x64
   ```

   Keep the xterm runtime JavaScript/CSS, dependency license files, and node-pty's
   Windows x64 prebuilt binaries in the archive. Exclude local configuration,
   secrets, logs, and earlier VSIX files.
6. Install the VSIX in VS Code and check shell input, resize, Start Codex,
   subagent output, both close modes, log and hook tracking, and panel cleanup.
   Check hook mode with an existing hooks configuration and verify that its
   handlers remain intact.
7. Push the matching version tag to publish automatically, or publish the verified
   Windows x64 package manually using your publisher account.

`npm run check` checks JavaScript syntax. Interactive extension behavior requires
the VS Code smoke checks above.

Dependencies and local Codex configuration are ignored by Git. Files removed from
tracking may still exist in earlier commits; review history before making an
existing repository public.
