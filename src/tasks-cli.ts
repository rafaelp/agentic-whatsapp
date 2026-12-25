import { agentConfig, type Config } from './config.js';
import { Store } from './db.js';
import { splitFlags } from './manage.js';
import { CHAT_JID } from './settings.js';
import { AgentState } from './state.js';
import { MAX_PENDING_TASKS, MAX_TASK_LENGTH, type Task, TASK_REPEATS, type TaskRepeat, TaskStore } from './tasks.js';
import { formatLocalTime, parseLocalTime } from './time.js';

export const TASKS_USAGE = `Usage: agentic-whatsapp tasks <command>

  list [--agent ID]                 The tasks still to run, the next one first, and the last ones that ran
  add [--agent ID] [--at "YYYY-MM-DD HH:MM"] [--chat JID] [--repeat daily|weekly] [--no-push] <task>
                                    Schedule a task for the agent, now unless --at says when: the running
                                    agent does it within seconds of its time, as a command of yours. For
                                    scripts and other programs that need to tell the agent something.
                                    --no-push: what it says never goes out as a push, for a routine
                                    (a failure still does).
  cancel [--agent ID] <id>          Cancel a task that has not run yet

--agent picks an agent of [agents] by its key; without it, the main agent.`;

const FLAGS = { withValue: new Set(['--agent', '--at', '--chat', '--repeat']), booleans: new Set(['--no-push']) };

/** `agentic-whatsapp tasks`: the scheduled tasks of an agent, from the command line. */
export function tasksCommand(main: Config, args: readonly string[], now: Date = new Date()): string[] {
  const [command = 'list', ...rest] = args;
  if (command === 'help' || command === '--help') return [TASKS_USAGE];
  const { flags, positional } = splitFlags(rest, FLAGS.withValue, FLAGS.booleans);
  const flag = (name: string) => flags[name]?.at(-1)?.trim() ?? '';
  const config = agentConfig(main, flag('--agent'));
  const zone = config.agent.timezone;
  const store = Store.open(config.paths.database);
  try {
    const saveText = config.storage.saveText;
    const tasks = new TaskStore(new AgentState(store, { saveText }), { saveText, agent: config.agentId });
    switch (command) {
      case 'list': {
        const line = (task: Task) =>
          `${String(task.id).padStart(4)}  ${formatLocalTime(task.dueAt, zone)}  ${task.status.padEnd(9)} ` +
          `${task.repeat === '' ? '' : `(${task.repeat}) `}${task.push ? '' : '(no push) '}${task.chat === '' ? '' : `[${task.chatName || task.chat}] `}${task.task}`;
        const pending = tasks.pending();
        const recent = tasks.finished(10);
        return [
          `Tasks of ${config.agent.name}:`,
          ...(pending.length === 0 ? ['  none waiting'] : pending.map(line)),
          ...(recent.length === 0 ? [] : ['', 'Last ones:', ...recent.map(line)]),
        ];
      }
      case 'add': {
        const text = positional.join(' ').trim();
        if (text === '') return ['Say what to do: agentic-whatsapp tasks add "<task>"'];
        if (text.length > MAX_TASK_LENGTH) return [`A task has at most ${MAX_TASK_LENGTH} characters.`];
        const at = flag('--at');
        const dueAt = at === '' ? now : parseLocalTime(at, zone);
        if (dueAt === undefined) return [`--at takes a local time (${zone}) as YYYY-MM-DD HH:MM, got ${JSON.stringify(at)}`];
        const chat = flag('--chat');
        if (chat !== '' && !CHAT_JID.test(chat)) return [`--chat takes a chat JID, such as 120363000000000000@g.us, got ${JSON.stringify(chat)}`];
        const repeat = flag('--repeat');
        if (repeat !== '' && !TASK_REPEATS.includes(repeat as TaskRepeat)) return ['--repeat takes daily or weekly'];
        if (tasks.pending().length >= MAX_PENDING_TASKS) return [`There are already ${MAX_PENDING_TASKS} tasks waiting.`];
        const task = tasks.schedule({ dueAt, task: text, chat, chatName: '', repeat: repeat as TaskRepeat, push: !flags['--no-push'] }, now);
        return [`Scheduled task ${task.id} of ${config.agent.name} for ${formatLocalTime(task.dueAt, zone)} (${zone}).`];
      }
      case 'cancel': {
        const id = Number(positional[0]);
        if (!Number.isInteger(id)) return ['Say which task: agentic-whatsapp tasks cancel <id>'];
        return [tasks.cancel(id, now) === undefined ? `${config.agent.name} has no task ${id} waiting.` : `Cancelled task ${id}.`];
      }
      default:
        return [`Unknown command ${JSON.stringify(command)}.`, '', TASKS_USAGE];
    }
  } finally {
    store.close();
  }
}
