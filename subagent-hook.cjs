const fs = require('node:fs');
const path = require('node:path');

const directory = process.env.HARNESS_CODEX_HOOK_RUN;
if (directory) {
  const event = JSON.parse(fs.readFileSync(0, 'utf8'));
  const { hook_event_name: type, agent_id: id } = event;
  const thread = type === 'SessionStart' &&
    (path.basename(event.transcript_path || '').match(/([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\.jsonl$/i)?.[1] ||
      event.session_id);
  if (thread || ((type === 'SubagentStart' || type === 'SubagentStop') && typeof id === 'string')) {
    const record = { type, id, thread, time: Date.now() };
    try {
      fs.appendFileSync(path.join(directory, 'subagent-hooks.jsonl'), JSON.stringify(record) + '\n');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  process.stdout.write('{}');
}
