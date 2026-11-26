const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const windowsLauncher = String.raw`@echo off
setlocal DisableDelayedExpansion
set "PATH=%PATH:*;=%"
set "run=%~dp0run-%RANDOM%-%RANDOM%"
mkdir "%run%" || exit /b 1
set "NO_COLOR="
set "TERM=xterm-256color"
set "COLORTERM=truecolor"
set "RUST_LOG=codex_core=info"
if exist "%~dp0hooks-enabled" (
  set "HARNESS_CODEX_HOOK_RUN=%run%"
  type nul > "%run%\hooks-enabled"
)
set "logPath=%run:\=/%"
"%ComSpec%" /d /c codex -c "log_dir=\"%logPath%\"" %*
set "status=%ERRORLEVEL%"
type nul > "%run%\finished"
exit /b %status%
`;

const shellLauncher = `#!/bin/sh
launcher=$(dirname "$0")
PATH=\${PATH#"$launcher:"}
export PATH
run=$(mktemp -d "$launcher/run-XXXXXXXX") || exit 1
trap 'touch "$run/finished"' EXIT
unset NO_COLOR
export TERM=xterm-256color COLORTERM=truecolor RUST_LOG=codex_core=info
if [ -f "$launcher/hooks-enabled" ]; then
  export HARNESS_CODEX_HOOK_RUN="$run"
  touch "$run/hooks-enabled"
fi
log_path=$(printf '%s' "$run" | sed 's/[\\\\"]/\\\\&/g')
codex -c "log_dir=\\\"$log_path\\\"" "$@"
`;

function prepareConsoleCodex(env, windows, removeLogDirectory) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-console-'));
  try {
    const launcher = path.join(directory, windows ? 'codex.cmd' : 'codex');
    fs.writeFileSync(launcher, windows ? windowsLauncher.replace(/\n/g, '\r\n') : shellLauncher, { mode: 0o700 });
    const pathKey = Object.keys(env).find((key) => windows ? key.toUpperCase() === 'PATH' : key === 'PATH') || 'PATH';
    env[pathKey] = directory + path.delimiter + (env[pathKey] || '');
  } catch (error) {
    removeLogDirectory(directory);
    throw error;
  }

  let timer;
  return {
    setHooks(enabled) {
      const marker = path.join(directory, 'hooks-enabled');
      if (enabled) fs.writeFileSync(marker, '');
      else fs.rmSync(marker, { force: true });
    },
    watch(onRunChanged) {
      let current;
      timer = setInterval(() => {
        let entries;
        try {
          entries = fs.readdirSync(directory, { withFileTypes: true });
        } catch (error) {
          if (error.code !== 'ENOENT') console.warn('Harness could not read console launch state:', error.message);
          entries = [];
        }
        const running = [];
        for (const entry of entries) {
          if (!entry.isDirectory() || !/^run-[\w-]+$/.test(entry.name)) continue;
          const run = path.join(directory, entry.name);
          if (fs.existsSync(path.join(run, 'finished'))) {
            removeLogDirectory(run);
          } else {
            running.push(run);
          }
        }
        const next = running.includes(current) ? current : running[0];
        if (next === current) return;
        current = next;
        onRunChanged(current, current && fs.existsSync(path.join(current, 'hooks-enabled')));
      }, 200);
    },
    dispose() {
      clearInterval(timer);
      removeLogDirectory(directory);
    },
  };
}

module.exports = { prepareConsoleCodex };
