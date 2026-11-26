const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const pollInterval = 750;
const chunkSize = 64 * 1024;
const sessionThread = /session_loop\{thread_id=([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\}/i;
const rolloutStamp = /^rollout-(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-.*\.jsonl$/;
const rootTurnInput = /operation="turn_input" parent_turn_id=None root_turn_id=None|codex\.op="(?:turn_input|user_input)"/;

function watchSubagents(directory, postMessage, getCloseSubagents, useHooks) {
  const sessions = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
  const started = new Date();
  const firstDay = new Date(started.getFullYear(), started.getMonth(), started.getDate());
  const files = new Map();
  const threads = new Set();
  const events = openRollout(path.join(directory, useHooks ? 'subagent-hooks.jsonl' : 'codex-tui.log'));
  const sqlite = useHooks ? undefined : openSqliteLogs(path.join(directory, 'logs_2.sqlite'));
  const rootCandidates = new Map();
  const hookedAgents = new Set();
  const shutdowns = new Map();
  let rootId;
  let root;
  let rootSince = started.getTime();
  let searchedHistory = false;
  let stopped = false;
  let timer;
  let nextIndex = 1;

  function switchRoot(id, time) {
    if (id === rootId || stopped) return;
    if (rootId) {
      files.clear();
      threads.clear();
      root = undefined;
      rootSince = time;
      searchedHistory = false;
      nextIndex = 1;
      postMessage({ type: 'resetSubagents' });
    }
    rootId = id;
    threads.add(id);
  }

  function recordLog(id, body, time) {
    if (body.includes('Shutting down Codex instance')) shutdowns.set(id, time);
    if (rootTurnInput.test(body) || /\}: codex_core::session(?:::\w+)*: new$/.test(body)) {
      const firstSeen = rootCandidates.get(id)?.time;
      rootCandidates.delete(id);
      rootCandidates.set(id, { time: firstSeen ?? time, expires: Date.now() + 5000 });
    }
  }

  async function selectLogRoot() {
    for (const [id, candidate] of [...rootCandidates].reverse()) {
      if (stopped) return;
      if (id === rootId) {
        rootCandidates.clear();
        return;
      }
      const filename = await findRootRollout(sessions, 3, id);
      const meta = filename && await readRecords(openRollout(filename), true);
      if (!meta) {
        if (Date.now() >= candidate.expires) rootCandidates.delete(id);
        continue;
      }
      if (stopped) return;
      if (meta.id !== id || meta.parent_thread_id || meta.source?.subagent) {
        rootCandidates.delete(id);
        continue;
      }
      switchRoot(id, candidate.time);
      root = createRoot(filename);
      for (const previousId of rootCandidates.keys()) {
        rootCandidates.delete(previousId);
        if (previousId === id) break;
      }
      return;
    }
  }

  async function poll() {
    try {
      for await (const line of readLines(events, true)) {
        if (useHooks) {
          const event = JSON.parse(line);
          if (event.type === 'SessionStart' && event.thread) {
            switchRoot(event.thread, event.time);
          } else if (event.type === 'SubagentStart' || event.type === 'SubagentStop') {
            hookedAgents.add(event.id);
            if (event.type === 'SubagentStop') shutdowns.set(event.id, event.time);
          }
          continue;
        }
        const threadId = sessionThread.exec(line)?.[1];
        if (!threadId) continue;
        const time = Date.parse(line.split(' ', 1)[0]) || Date.now();
        if (!rootId && !rootCandidates.size) rootCandidates.set(threadId, { time, expires: Date.now() + 5000 });
        recordLog(threadId, line, time);
      }
      if (stopped) return;
      if (!useHooks) {
        if (!events.offset) {
          for (const { thread_id: id, body, time } of sqlite.read()) recordLog(id, body, time);
        }
        await selectLogRoot();
      }
      if (!rootId || stopped) return;
      await discover(firstDay, new Date());
      if (!searchedHistory && !stopped) {
        if (!root) {
          const filename = await findRootRollout(sessions, 3, rootId);
          if (filename) root = createRoot(filename);
        }
        if (root) {
          // Children can live in any daily directory from the root's creation onward.
          const [year, month, day] = path.relative(sessions, path.dirname(root.filename)).split(path.sep).map(Number);
          const lastHistoricalDay = new Date(firstDay);
          lastHistoricalDay.setDate(lastHistoricalDay.getDate() - 1);
          await discover(new Date(year, month - 1, day), lastHistoricalDay);
          searchedHistory = true;
        }
      }
      if (root && !stopped) await readRecords(root);
      const closeOnAgentComplete = getCloseSubagents() === 'agentComplete';
      for (const file of files.values()) {
        if (stopped) break;
        if (!file.index && threads.has(file.parent)) {
          threads.add(file.id);
          file.index = nextIndex++;
        }
        if (file.index && (!useHooks || hookedAgents.has(file.id))) {
          await readOutput(file, closeOnAgentComplete);
        }
      }
    } catch (error) {
      if (!stopped) console.warn('Harness could not read Codex session logs:', error.message);
    } finally {
      if (!stopped) timer = setTimeout(poll, pollInterval);
    }
  }

  function createRoot(filename) {
    return { ...openRollout(filename), completedTurns: new Set(), since: rootSince };
  }

  // A resumed thread keeps writing to the rollout from the day it was created.
  async function findRootRollout(directory, depth, id) {
    if (stopped) return;
    if (depth === 0) {
      const name = (await readDirectory(directory)).find((entry) => entry.endsWith('-' + id + '.jsonl'));
      return name && path.join(directory, name);
    }
    for (const name of (await readDirectory(directory)).sort().reverse()) {
      if (!/^\d+$/.test(name) || stopped) continue;
      const rollout = await findRootRollout(path.join(directory, name), depth - 1, id);
      if (rollout) return rollout;
    }
  }

  async function discover(from, through) {
    for (const day = new Date(from); day <= through && !stopped; day.setDate(day.getDate() + 1)) {
      const directory = path.join(sessions, String(day.getFullYear()),
        String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'));
      const names = await readDirectory(directory);
      for (const name of names.sort()) {
        if (stopped) return;
        const stamp = rolloutStamp.exec(name);
        if (!stamp) continue;
        const filename = path.join(directory, name);
        if (name.endsWith('-' + rootId + '.jsonl')) {
          root ??= createRoot(filename);
          continue;
        }
        const createdAt = Date.parse(stamp[1] + ':' + stamp[2] + ':' + stamp[3]);
        if (files.has(filename)) continue;
        const meta = await readRecords(openRollout(filename), true);
        if (!meta) continue;
        const spawn = meta.source?.subagent?.thread_spawn;
        files.set(filename, {
          ...openRollout(filename),
          id: meta.id,
          parent: spawn && (spawn.parent_thread_id || meta.parent_thread_id),
          name: spawn?.agent_path || spawn?.agent_nickname || meta.agent_nickname,
          firstOrdinal: meta.subagent_history_start_ordinal || 0,
          activityAt: Date.parse(meta.timestamp) || createdAt,
        });
      }
    }
  }

  async function readOutput(file, closeOnAgentComplete) {
    const previousModel = file.model;
    const previousEffort = file.effort;
    let data = await readRecords(file);
    if (stopped) return;
    // Replayed history belongs to an earlier turn. Close it on the next live turn completion.
    const rootComplete = file.rootTurnId && file.activityAt >= rootSince
      ? root?.completedTurns.has(file.rootTurnId)
      : root?.completedAt >= file.activityAt;
    const agentClosed = shutdowns.get(file.id) >= file.activityAt;
    const complete = agentClosed || (!closeOnAgentComplete && (file.turnComplete || rootComplete));
    if (complete && file.visible) {
      file.closeAt ??= Date.now() + pollInterval;
    } else {
      file.closeAt = undefined;
    }
    if (complete && (!file.visible || Date.now() >= file.closeAt)) {
      file.needsReplay = true;
      if (file.visible) {
        postMessage({ type: 'closeSubagent', index: file.index });
        file.visible = false;
      }
      return;
    }
    const opening = !file.visible;
    if (opening) {
      if (file.needsReplay) {
        Object.assign(file, openRollout(file.filename), { hasOutput: false });
        data = await readRecords(file, false, true);
        if (stopped) return;
        file.needsReplay = false;
      }
      postMessage({ type: 'subagent', index: file.index, name: file.name });
      file.visible = true;
    }
    if (opening || file.model !== previousModel || file.effort !== previousEffort) {
      postMessage({ type: 'subagentSettings', index: file.index, model: file.model, effort: file.effort });
    }
    if (data) postMessage({ index: file.index, data });
  }

  void poll();
  return () => {
    stopped = true;
    clearTimeout(timer);
    sqlite?.close();
  };
}

function openSqliteLogs(filename) {
  let database;
  let statement;
  let lastId = 0;
  let unavailable = false;
  return {
    read() {
      if (unavailable) return [];
      try {
        if (!database) {
          const { DatabaseSync } = require('node:sqlite');
          database = new DatabaseSync(filename, { readOnly: true });
        }
        statement ??= database.prepare(
          "SELECT id, thread_id, feedback_log_body AS body, ts * 1000 + ts_nanos / 1000000 AS time " +
          "FROM logs WHERE id > ? AND target = 'codex_core::session::handlers' AND thread_id IS NOT NULL " +
          "AND (feedback_log_body LIKE '%operation=\"turn_input\"%' " +
          "OR feedback_log_body LIKE '%Shutting down Codex instance%') ORDER BY id");
        const rows = statement.all(lastId);
        if (rows.length) lastId = rows.at(-1).id;
        return rows;
      } catch (error) {
        if (error.code === 'ERR_UNKNOWN_BUILTIN_MODULE') unavailable = true;
        // Codex can create or initialize the database after the watcher starts.
        return [];
      }
    },
    close() {
      database?.close();
    },
  };
}

function openRollout(filename) {
  return { filename, offset: 0, pending: Buffer.alloc(0), ordinal: 0 };
}

function readDirectory(directory) {
  return fs.readdir(directory).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
}

async function* readLines(file, drain) {
  const handle = await fs.open(file.filename, 'r').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!handle) return;
  const buffer = Buffer.allocUnsafe(chunkSize);
  try {
    let bytesRead;
    do {
      ({ bytesRead } = await handle.read(buffer, 0, buffer.length, file.offset));
      file.offset += bytesRead;
      file.pending = Buffer.concat([file.pending, buffer.subarray(0, bytesRead)]);
      let newline;
      while ((newline = file.pending.indexOf(10)) !== -1) {
        const line = file.pending.toString('utf8', 0, newline);
        file.pending = file.pending.subarray(newline + 1);
        yield line;
      }
    } while (drain && bytesRead);
  } finally {
    await handle.close();
  }
}

async function readRecords(file, metadataOnly = false, drain = false) {
  let output = '';
  for await (const line of readLines(file, drain || metadataOnly || file.completedTurns)) {
    const ordinal = file.ordinal++;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      if (metadataOnly) return {};
      continue;
    }
    if (metadataOnly) return record.type === 'session_meta' ? record.payload : {};
    if (file.completedTurns) {
      if (isTurnEnd(record) && Date.parse(record.timestamp) >= file.since) {
        file.completedAt = Date.parse(record.timestamp);
        const turnId = record.payload.root_turn_id || record.payload.turn_id;
        if (turnId) file.completedTurns.add(turnId);
      }
      continue;
    }
    if (ordinal >= file.firstOrdinal) {
      if (record.type === 'event_msg' && record.payload?.type === 'task_started') {
        const { turn_id: turnId, root_turn_id: rootTurnId } = record.payload;
        // Forked rollouts can contain a copy of the parent turn.
        if (turnId && turnId === rootTurnId) continue;
        file.turnId = turnId;
        file.rootTurnId = rootTurnId;
        file.turnComplete = false;
        file.activityAt = Date.parse(record.timestamp) || file.activityAt;
      }
      if (isTurnEnd(record)) {
        const { turn_id: turnId, root_turn_id: rootTurnId } = record.payload;
        if ((!turnId || turnId !== rootTurnId) && (!file.turnId || !turnId || file.turnId === turnId)) {
          file.turnComplete = true;
        }
      }
      if (record.type === 'turn_context' && record.payload) {
        const { model, effort } = record.payload;
        file.model = typeof model === 'string' && model ? model : undefined;
        file.effort = typeof effort === 'string' && effort ? effort : undefined;
      }
      const entry = formatRecord(record);
      if (entry) {
        if (file.hasOutput) output += '\n\n';
        output += entry;
        file.hasOutput = true;
      }
    }
  }
  return output;
}

function isTurnEnd(record) {
  return record.type === 'event_msg' &&
    (record.payload?.type === 'task_complete' || record.payload?.type === 'turn_aborted');
}

function formatRecord({ type, payload }) {
  if (type !== 'event_msg' || !payload) return '';
  switch (payload.type) {
    case 'task_started': return '\x1b[2mWorking…\x1b[0m';
    case 'task_complete': return '\x1b[2mTurn complete.\x1b[0m';
    case 'turn_aborted': return '\x1b[33mTurn interrupted.\x1b[0m';
    case 'agent_message': return formatText(payload.message);
    case 'exec_command_end': return formatCommand(payload);
    case 'item_completed': {
      const item = payload.item;
      if (item?.type === 'CommandExecution') return formatCommand(item);
      if (item?.type !== 'AgentMessage' || !Array.isArray(item.content)) return '';
      const text = item.content.map((part) => typeof part === 'string' ? part : part?.text || '').join('');
      return formatText(text);
    }
    default: return '';
  }
}

function formatText(text) {
  const content = typeof text === 'string' ? text.replace(/[\r\n]+$/, '') : '';
  return content ? content + '\x1b[0m' : '';
}

function formatCommand(event) {
  const command = Array.isArray(event.command) ? event.command.join(' ') : event.command;
  const output = event.formatted_output || event.aggregated_output || event.stdout;
  const status = Number.isInteger(event.exit_code)
    ? (event.exit_code === 0 ? '\x1b[2m' : '\x1b[31m') + 'Exit code: ' + event.exit_code + '\x1b[0m'
    : '';
  return [command && '\x1b[36m$ ' + command + '\x1b[0m', formatText(output), status]
    .filter(Boolean).join('\n');
}

module.exports = { watchSubagents };
