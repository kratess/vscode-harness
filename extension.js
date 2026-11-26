const vscode = require('vscode');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { watchSubagents } = require('./subagents');
const { prepareConsoleCodex } = require('./console-codex');
const { installSubagentHooks } = require('./codex-hooks');

const viewId = 'harnessConsole.view';
const closeSubagentsSetting = 'closeSubagents';
const trackingSetting = 'subagentTracking';
const sidebarSettings = {
  [closeSubagentsSetting]: ['turnComplete', 'agentComplete'],
  [trackingSetting]: ['logs', 'hooks'],
};

function getSetting(key) {
  return vscode.workspace.getConfiguration('harnessConsole').get(key, sidebarSettings[key][0]);
}

function getCloseSubagents() {
  return getSetting(closeSubagentsSetting);
}

function prepareHooks() {
  if (getSetting(trackingSetting) !== 'hooks') return false;
  try {
    installSubagentHooks();
    return true;
  } catch (error) {
    void vscode.window.showErrorMessage('Unable to configure Harness subagent hooks. Using Codex logs. ' + error.message);
    return false;
  }
}

function activate(context) {
  let consoleView;
  let launchPending = false;
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(viewId, {
      resolveWebviewView: (view) => {
        const launch = resolveConsoles(view, context.extensionUri, launchPending);
        launchPending = false;
        consoleView = launch;
        view.onDidDispose(() => {
          if (consoleView === launch) consoleView = undefined;
        });
      },
    }, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider('harnessConsole.sidebar', {
      resolveWebviewView: (view) => resolveSidebar(view, async () => {
        if (!consoleView) launchPending = true;
        try {
          await vscode.commands.executeCommand(viewId + '.focus');
          consoleView?.();
        } catch (error) {
          launchPending = false;
          void vscode.window.showErrorMessage('Unable to open the Harness console: ' + error.message);
        }
      }),
    }),
  );
}

function resolveSidebar(view, startCodex) {
  const { webview } = view;
  function syncSetting() {
    for (const key of Object.keys(sidebarSettings)) {
      void webview.postMessage({ type: key, value: getSetting(key) });
    }
  }
  const settings = vscode.workspace.onDidChangeConfiguration((event) => {
    if (Object.keys(sidebarSettings).some((key) => event.affectsConfiguration('harnessConsole.' + key))) syncSetting();
  });
  const messages = webview.onDidReceiveMessage(async (message) => {
    if (message?.type === 'startCodex') void startCodex();
    if (message?.type === 'ready') syncSetting();
    if (Object.hasOwn(sidebarSettings, message?.type) && sidebarSettings[message.type].includes(message.value)) {
      try {
        await vscode.workspace.getConfiguration('harnessConsole').update(
          message.type, message.value, vscode.ConfigurationTarget.Global);
      } catch (error) {
        void vscode.window.showErrorMessage('Unable to update the Harness setting: ' + error.message);
      }
      syncSetting();
    }
  });
  view.onDidDispose(() => {
    messages.dispose();
    settings.dispose();
  });
  const nonce = randomBytes(16).toString('hex');
  webview.options = { enableScripts: true, localResourceRoots: [] };
  webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Harness</title>
  <style nonce="${nonce}">
    body { padding: 12px; }
    button {
      width: 100%;
      padding: 6px 12px;
      border: 1px solid var(--vscode-button-border, transparent);
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      font: inherit;
      cursor: pointer;
    }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
    label { display: block; margin: 16px 0 4px; }
    select {
      box-sizing: border-box;
      width: 100%;
      padding: 4px;
      border: 1px solid var(--vscode-dropdown-border, transparent);
      background: var(--vscode-dropdown-background);
      color: var(--vscode-dropdown-foreground);
      font: inherit;
    }
    select:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
  </style>
</head>
<body>
  <button type="button">Start Codex</button>
  <label for="subagentTracking">Subagent tracking</label>
  <select id="subagentTracking" aria-describedby="hook-help" disabled>
    <option value="logs">Codex logs</option>
    <option value="hooks">Codex hooks</option>
  </select>
  <p id="hook-help" hidden>Applies to new Codex launches. Open /hooks in Codex to review and trust the Harness handlers.</p>
  <label for="closeSubagents">Close subagents</label>
  <select id="closeSubagents" disabled>
    <option value="turnComplete">When turn complete</option>
    <option value="agentComplete">When agent complete</option>
  </select>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.querySelector('button').addEventListener('click', () => {
      vscode.postMessage({ type: 'startCodex' });
    });
    const selects = new Map();
    for (const select of document.querySelectorAll('select')) {
      selects.set(select.id, select);
      select.addEventListener('change', () => {
        select.disabled = true;
        vscode.postMessage({ type: select.id, value: select.value });
      });
    }
    window.addEventListener('message', ({ data }) => {
      const select = selects.get(data.type);
      if (!select) return;
      select.value = data.value;
      select.disabled = false;
      if (data.type === 'subagentTracking') document.getElementById('hook-help').hidden = data.value !== 'hooks';
    });
    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
}

function resolveConsoles(view, extensionUri, launchPending) {
  const { webview } = view;
  let session;
  let size;
  let started = false;
  const workspace = vscode.workspace.workspaceFolders?.find((folder) => folder.uri.scheme === 'file');
  const cwd = workspace?.uri.fsPath || os.homedir();

  function terminalAppearance() {
    const settings = vscode.workspace.getConfiguration('terminal.integrated', workspace?.uri);
    const appearance = Object.fromEntries([
      'fontSize', 'fontWeight', 'fontWeightBold', 'lineHeight',
      'drawBoldTextInBrightColors', 'minimumContrastRatio',
    ].map((key) => [key, settings.get(key)]));
    const editor = vscode.workspace.getConfiguration('editor', workspace?.uri);
    const fontFamily = settings.get('fontFamily') || editor.get('fontFamily') || 'monospace';
    return {
      ...appearance,
      fontFamily: fontFamily + ', monospace' + (process.platform === 'darwin' ? ', AppleBraille' : ''),
      letterSpacing: Math.max(-5, Math.floor(settings.get('letterSpacing', 0))),
      gpuAcceleration: settings.get('gpuAcceleration', 'auto'),
    };
  }

  webview.options = {
    enableScripts: true,
    localResourceRoots: ['media', 'node_modules/@xterm'].map((folder) => vscode.Uri.joinPath(extensionUri, ...folder.split('/'))),
  };

  function write(index, data) {
    void webview.postMessage({ index, data });
  }

  function startTerminal(codex) {
    const windows = process.platform === 'win32';
    const shell = windows ? process.env.ComSpec || 'cmd.exe' : process.env.SHELL || '/bin/sh';
    const executable = codex && !windows ? 'codex' : shell;
    const args = codex && windows ? ['/d', '/c', 'codex'] : [];
    const name = codex ? 'Codex' : 'Shell';
    const terminalName = 'xterm-256color';
    const env = { ...process.env };
    let logDirectory;
    let consoleCodex;
    let useHooks;
    started = true;
    try {
      env.HARNESS_CODEX_HOOK_SCRIPT = path.join(extensionUri.fsPath, 'subagent-hook.cjs');
      delete env.HARNESS_CODEX_HOOK_RUN;
      useHooks = prepareHooks();
      if (codex) {
        // The embedded terminal supports color even if the extension host disabled it.
        delete env.NO_COLOR;
        env.TERM = terminalName;
        env.COLORTERM = 'truecolor';
        env.RUST_LOG = 'codex_core=info';
        logDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-codex-'));
        if (useHooks) env.HARNESS_CODEX_HOOK_RUN = logDirectory;
        // Forward slashes avoid TOML and cmd.exe interpreting Windows path separators.
        const logPath = windows ? logDirectory.replace(/\\/g, '/') : logDirectory;
        args.push('-c', 'log_dir=' + JSON.stringify(logPath));
      } else {
        consoleCodex = prepareConsoleCodex(env, windows, removeLogDirectory);
        consoleCodex.setHooks(useHooks);
      }
      const pty = require('node-pty').spawn(executable, args, {
        name: terminalName, cwd, ...size, env,
        // Match VS Code's backend so programs can query the webview's terminal colors.
        useConptyDll: windows && vscode.workspace.getConfiguration('terminal.integrated', workspace?.uri)
          .get('windowsUseConptyDll', true),
      });
      const previous = session;
      let stopWatching;
      function watchRun(directory, hooks) {
        stopWatching?.();
        void webview.postMessage({ type: 'resetSubagents' });
        stopWatching = directory && watchSubagents(directory, (message) => {
          void webview.postMessage(message);
        }, getCloseSubagents, hooks);
      }
      function cleanup() {
        if (stopWatching) watchRun();
        consoleCodex?.dispose();
        if (logDirectory) removeLogDirectory(logDirectory);
      }
      session = { pty, codex, cleanup, consoleCodex };
      previous?.pty.kill();
      previous?.cleanup();
      if (codex) {
        write(0, '\x1bcStarting Codex…\r\n');
        watchRun(logDirectory, useHooks);
      } else {
        consoleCodex.watch(watchRun);
      }
      pty.onData((output) => {
        if (session?.pty === pty) write(0, output);
      });
      pty.onExit(({ exitCode }) => {
        if (session?.pty !== pty) return;
        session = undefined;
        cleanup();
        write(0, '\r\n' + name + ' exited (' + exitCode + ').\r\n');
      });
    } catch (error) {
      consoleCodex?.dispose();
      if (logDirectory) removeLogDirectory(logDirectory);
      write(0, '\r\nUnable to start ' + name + ': ' + error.message + '\r\n');
    }
  }

  function startCodex() {
    launchPending = !size;
    if (size && !session?.codex) startTerminal(true);
  }

  const messages = webview.onDidReceiveMessage(({ index, type, data, cols, rows }) => {
    if (index !== 0) return;
    if (type === 'input' && typeof data === 'string') {
      session?.pty.write(data);
      return;
    }
    if (type !== 'resize' || !Number.isInteger(cols) || !Number.isInteger(rows) ||
        cols < 2 || rows < 1 || cols > 1000 || rows > 1000) return;

    size = { cols, rows };
    if (launchPending) {
      startCodex();
    } else if (session) {
      session.pty.resize(cols, rows);
    } else if (!started) {
      startTerminal(false);
    }
  });

  const appearanceChanges = vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('harnessConsole.' + trackingSetting) && session?.consoleCodex) {
      try {
        session.consoleCodex.setHooks(prepareHooks());
      } catch (error) {
        void vscode.window.showErrorMessage('Unable to update subagent tracking for new console launches. ' + error.message);
      }
    }
    if (event.affectsConfiguration('terminal.integrated', workspace?.uri) ||
        event.affectsConfiguration('editor.fontFamily', workspace?.uri)) {
      void webview.postMessage({ type: 'terminalAppearance', appearance: terminalAppearance() });
    }
  });
  view.onDidDispose(() => {
    messages.dispose();
    appearanceChanges.dispose();
    const previous = session;
    session = undefined;
    previous?.pty.kill();
    previous?.cleanup();
  });

  const asset = (...parts) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, ...parts));
  const nonce = randomBytes(16).toString('hex');

  webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="${asset('node_modules', '@xterm', 'xterm', 'css', 'xterm.css')}">
  <link rel="stylesheet" href="${asset('media', 'terminals.css')}">
  <title>Harness</title>
</head>
<body>
  <main>
    <section aria-label="Main console"><div class="terminal-host"></div></section>
    <div class="console-list" role="region" aria-label="Subagent output" tabindex="0"></div>
  </main>
  <script nonce="${nonce}" type="application/json" id="terminal-appearance">${JSON.stringify(terminalAppearance()).replace(/</g, '\\u003c')}</script>
  <script nonce="${nonce}" src="${asset('node_modules', '@xterm', 'xterm', 'lib', 'xterm.js')}"></script>
  <script nonce="${nonce}" src="${asset('node_modules', '@xterm', 'addon-fit', 'lib', 'addon-fit.js')}"></script>
  <script nonce="${nonce}" src="${asset('node_modules', '@xterm', 'addon-webgl', 'lib', 'addon-webgl.js')}"></script>
  <script nonce="${nonce}" src="${asset('media', 'terminals.js')}"></script>
</body>
</html>`;
  return startCodex;
}

function removeLogDirectory(directory) {
  fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }, (error) => {
    if (error) console.warn('Harness could not remove temporary Codex logs:', error.message);
  });
}

module.exports = { activate };

