const vscode = acquireVsCodeApi();
let appearance = JSON.parse(document.getElementById('terminal-appearance').textContent);
const ansiColors = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta',
  'brightCyan', 'brightWhite'];

function terminalAppearance() {
  const styles = getComputedStyle(document.body);
  const style = (token) => styles.getPropertyValue('--vscode-' + token).trim() || undefined;
  const foreground = style('terminal-foreground') || style('foreground');
  const theme = {
    background: style('terminal-background') || style('panel-background'),
    foreground,
    cursor: style('terminalCursor-foreground') || foreground,
    cursorAccent: style('terminalCursor-background'),
    selectionBackground: style('terminal-selectionBackground'),
    selectionInactiveBackground: style('terminal-inactiveSelectionBackground'),
    selectionForeground: style('terminal-selectionForeground'),
  };
  for (const color of ansiColors) {
    theme[color] = style('terminal-ansi' + color[0].toUpperCase() + color.slice(1));
  }
  const { gpuAcceleration, ...options } = appearance;
  return { ...options, theme };
}

function createTerminal(host, interactive) {
  const terminal = new Terminal({
    ...terminalAppearance(),
    disableStdin: !interactive,
    convertEol: !interactive,
    cursorInactiveStyle: interactive ? 'outline' : 'none',
  });
  const fit = new FitAddon.FitAddon();
  terminal.loadAddon(fit);
  terminal.open(host);
  let renderer;
  let gpuAcceleration;
  function updateRenderer() {
    if (gpuAcceleration === appearance.gpuAcceleration) return;
    gpuAcceleration = appearance.gpuAcceleration;
    renderer?.dispose();
    renderer = undefined;
    if (gpuAcceleration === 'off') return;
    try {
      const webgl = new WebglAddon.WebglAddon();
      webgl.onContextLoss(() => {
        webgl.dispose();
        renderer = undefined;
        resize();
      });
      terminal.loadAddon(webgl);
      renderer = webgl;
    } catch {
      // xterm keeps its DOM renderer when WebGL is unavailable.
    }
  }
  if (interactive) {
    terminal.onData((data) => vscode.postMessage({ type: 'input', index: 0, data }));
  } else {
    terminal.write('\x1b[?25l');
  }

  let lastSize;
  function resize() {
    if (!host.clientWidth || !host.clientHeight) return;
    fit.fit();
    if (!interactive) return;
    const { cols, rows } = terminal;
    const size = cols + 'x' + rows;
    if (size === lastSize) return;
    lastSize = size;
    vscode.postMessage({ type: 'resize', index: 0, cols, rows });
  }
  const observer = new ResizeObserver(resize);
  observer.observe(host);
  updateRenderer();
  return {
    terminal,
    applyAppearance(options) {
      terminal.options = options;
      updateRenderer();
      resize();
    },
    dispose() {
      observer.disconnect();
      terminal.dispose();
    },
  };
}

const mainConsole = createTerminal(document.querySelector('.terminal-host'), true);

const agentList = document.querySelector('.console-list');
const agentLogs = new Map();

function updateTerminalAppearance() {
  const options = terminalAppearance();
  for (const pane of [mainConsole, ...agentLogs.values()]) {
    pane.applyAppearance(options);
  }
}

const themeObserver = new MutationObserver(updateTerminalAppearance);
themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });

function updateListBorder() {
  const lastPane = agentList.lastElementChild;
  if (!lastPane) {
    agentList.classList.remove('is-full');
    return;
  }
  const listBottom = agentList.getBoundingClientRect().bottom;
  const contentBottom = lastPane.getBoundingClientRect().bottom + agentList.scrollTop;
  agentList.classList.toggle('is-full', contentBottom >= listBottom);
}

const listObserver = new ResizeObserver(updateListBorder);
listObserver.observe(agentList);

window.addEventListener('message', ({ data: { type, index, name, model, effort, data, appearance: settings } }) => {
  if (type === 'terminalAppearance') {
    appearance = settings;
    updateTerminalAppearance();
  } else if (index === 0) {
    mainConsole.terminal.write(data);
  } else if (type === 'resetSubagents') {
    for (const log of agentLogs.values()) log.dispose();
    agentLogs.clear();
    agentList.replaceChildren();
    updateListBorder();
  } else if (type === 'closeSubagent') {
    const agent = agentLogs.get(index);
    if (!agent) return;
    agent.dispose();
    agent.pane.remove();
    agentLogs.delete(index);
    updateListBorder();
  } else if (type === 'subagent') {
    const pane = document.createElement('section');
    const header = document.createElement('header');
    header.textContent = name || 'Unnamed agent';
    const log = document.createElement('div');
    log.className = 'terminal-host';
    log.setAttribute('role', 'region');
    log.setAttribute('aria-label', header.textContent + ' log');
    pane.append(header, log);
    agentList.append(pane);
    agentLogs.set(index, { ...createTerminal(log, false), pane, header, name });
    updateListBorder();
  } else if (type === 'subagentSettings') {
    const agent = agentLogs.get(index);
    if (agent) {
      agent.header.textContent = [agent.name || 'Unnamed agent', model, effort].filter(Boolean).join(' · ');
    }
  } else {
    const log = agentLogs.get(index);
    if (!log || typeof data !== 'string') return;
    // Keep color sequences and discard controls that can reposition or clear the transcript.
    const text = data.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]/g,
      (sequence) => /^\x1b\[[\d;:]*m$/.test(sequence) ? sequence : '');
    log.terminal.write(text.replace(/\r\n?/g, '\n'));
  }
});
