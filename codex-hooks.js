const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const command = 'node -e "if(process.env.HARNESS_CODEX_HOOK_SCRIPT && process.env.HARNESS_CODEX_HOOK_RUN) require(process.env.HARNESS_CODEX_HOOK_SCRIPT); else console.log(JSON.stringify({}))"';

function installSubagentHooks() {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const filename = path.join(home, 'hooks.json');
  const raw = fs.existsSync(filename) ? fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/, '') : '';
  const config = raw.trim() ? JSON.parse(raw) : {};
  if (!isObject(config) || (config.hooks !== undefined && !isObject(config.hooks))) {
    throw new Error('Expected an object in ' + filename);
  }
  config.hooks ??= {};
  let changed = false;
  for (const event of ['SessionStart', 'SubagentStart', 'SubagentStop']) {
    const groups = config.hooks[event] ??= [];
    if (!Array.isArray(groups)) throw new Error('Expected a hook list for ' + event + ' in ' + filename);
    if (groups.some((group) => !group?.matcher && Array.isArray(group?.hooks) &&
        group.hooks.some((hook) => hook?.type === 'command' && hook.command === command &&
          !hook.commandWindows))) continue;
    groups.push({ hooks: [{ type: 'command', command, timeout: 5 }] });
    changed = true;
  }
  if (!changed) return;
  fs.mkdirSync(home, { recursive: true });
  const temporary = filename + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, filename);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

module.exports = { installSubagentHooks };
