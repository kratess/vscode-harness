# Release checklist

## GitHub builds

The `Build VS Code extension` workflow runs on pushes, pull requests, and manual
runs from the Actions tab. It installs dependencies on Windows, checks syntax,
packages a Windows x64 VSIX, and stores it as an artifact for 14 days. Open a
successful run under **Actions**, then download `harness-console-win32-x64` from
**Artifacts** and extract the VSIX from the ZIP. In VS Code, run **Extensions:
Install from VSIX...** to install it.

No secrets are required. The workflow builds packages without publishing to the
Marketplace or creating GitHub releases. It temporarily allows missing repository
and license metadata so development builds work; complete those fields before
distributing a release and remove the corresponding packaging flags.

## Publishing

1. Set `publisher` in `package.json` to your registered Marketplace publisher ID.
   The current `harness-local` value is intended for local builds.
2. Choose a project license and add its license file and package metadata before
   distributing. Add your public repository URL to `package.json` once available.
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
7. Publish the verified Windows x64 package using your publisher account.

`npm run check` checks JavaScript syntax. Interactive extension behavior requires
the VS Code smoke checks above.

Dependencies and local Codex configuration are ignored by Git. Files removed from
tracking may still exist in earlier commits; review history before making an
existing repository public.
