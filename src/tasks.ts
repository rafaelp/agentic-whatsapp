import { num, type Row, type Store, text } from './db.js';
import type { AgentState, TaskEvent } from './state.js';
import type { Action } from './types.js';

export type TaskStatus = 'pending' | 'running' | 'done' | 'failed' | 'missed' | 'cancelled';

/** How often a task comes back: '' for once. */
export type TaskRepeat = '' | 'daily' | 'weekly';
export const TASK_REPEATS: readonly TaskRepeat[] = ['daily', 'weekly'];
const REPEAT_MS: Record<Exclude<TaskRepeat, ''>, number> = { daily: 86_400_000, weekly: 7 * 86_400_000 };

/** Something the owner asked the agent to do later, at a given time. */
export interface Task {
  id: number;
  createdAt: Date;
  dueAt: Date;
  /** What to do, in the owner's words; empty once it ran when no text is kept. */
  task: string;
  /** The chat the task is about, where a reply goes; empty for a task for the owner. */
  chat: string;
  chatName: string;
  status: TaskStatus;
  finishedAt?: Date;
  /** What it did, kept like other texts. */
  result: string;
  /** Why it failed, was missed or was cancelled. */
  error: string;
  /** How often it comes back: once it finishes, the next one is scheduled. */
  repeat: TaskRepeat;
  /** False: what it tells the owner never goes out as a push, such as a daily routine. */
  push: boolean;
}

export interface NewTask {
  dueAt: Date;
  task: string;
  chat: string;
  chatName: string;
  repeat?: TaskRepeat;
  /** Default true. */
  push?: boolean;
}

/** Tasks waiting at once, so a misunderstanding cannot fill the queue. */
export const MAX_PENDING_TASKS = 100;
/** The longest a task's text may be. */
export const MAX_TASK_LENGTH = 2_000;

/**
 * The scheduled tasks of one agent, in the database: the settings server adds and cancels them,
 * and the running agent runs them when they are due. Every change also goes to the stream.
 * `agent` is '' for the main agent, or the key of an agent of [agents]: each sees, runs and
 * cancels only its own tasks.
 */
export class TaskStore {
  constructor(
    private readonly state: AgentState,
    private readonly options: { saveText: boolean; agent?: string } = { saveText: true },
  ) {}

  private get agent(): string {
    return this.options.agent ?? '';
  }

  private get store(): Store {
    return this.state.store;
  }

  schedule(input: NewTask, at: Date = new Date()): Task {
    return this.store.transaction(() => {
      const { id } = this.store.run(
        'INSERT INTO tasks (created_at, due_at, task, chat, chat_name, agent, repeat, push) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        at.toISOString(),
        input.dueAt.toISOString(),
        input.task,
        input.chat,
        input.chatName,
        this.agent,
        input.repeat ?? '',
        input.push === false ? 0 : 1,
      );
      this.state.recordTaskEvent({ id, chat: input.chat, chatName: input.chatName }, 'scheduled', at);
      return this.get(id) as Task;
    });
  }

  get(id: number): Task | undefined {
    const row = this.store.get('SELECT * FROM tasks WHERE id = ? AND agent = ?', id, this.agent);
    return row === undefined ? undefined : taskOf(row);
  }

  /** The tasks still to run, the next one first. */
  pending(): Task[] {
    return this.store.all("SELECT * FROM tasks WHERE status = 'pending' AND agent = ? ORDER BY due_at, id", this.agent).map(taskOf);
  }

  /** The last tasks that ran, failed, were missed or were cancelled, the latest first. */
  finished(limit: number): Task[] {
    return this.store
      .all(
        "SELECT * FROM tasks WHERE status NOT IN ('pending', 'running') AND agent = ? ORDER BY finished_at DESC, id DESC LIMIT ?",
        this.agent,
        limit,
      )
      .map(taskOf);
  }

  /** The pending tasks due at `now` or before, the oldest first. */
  due(now: Date): Task[] {
    return this.store
      .all("SELECT * FROM tasks WHERE status = 'pending' AND due_at <= ? AND agent = ? ORDER BY due_at, id", now.toISOString(), this.agent)
      .map(taskOf);
  }

  /** Cancels a task that has not run yet; undefined when there is no such pending task. */
  cancel(id: number, at: Date = new Date()): Task | undefined {
    return this.store.transaction(() => {
      const { changes } = this.store.run(
        "UPDATE tasks SET status = 'cancelled', finished_at = ?, error = 'cancelled by the owner' WHERE id = ? AND status = 'pending' AND agent = ?",
        at.toISOString(),
        id,
        this.agent,
      );
      if (changes === 0) return undefined;
      this.forgetText(id);
      const task = this.get(id) as Task;
      this.state.recordTaskEvent(task, 'cancelled', at);
      return task;
    });
  }

  /** Marks a task as running; false when it is no longer pending, such as cancelled meanwhile. */
  start(id: number, at: Date = new Date()): boolean {
    return (
      this.store.run(
        "UPDATE tasks SET status = 'running', started_at = ? WHERE id = ? AND status = 'pending' AND agent = ?",
        at.toISOString(),
        id,
        this.agent,
      )
        .changes > 0
    );
  }

  /**
   * Records how a task ended. A repeating one is scheduled again, at its time of day, on the next
   * day or week still ahead, whatever the outcome: one failure does not end it, cancelling does.
   */
  finish(id: number, outcome: { status: 'done' | 'failed' | 'missed'; result?: string; error?: string }, at: Date = new Date()): void {
    // Read first: without kept texts, finishing forgets the task's words.
    const before = this.get(id);
    this.store.transaction(() => {
      this.store.run(
        'UPDATE tasks SET status = ?, finished_at = ?, result = ?, error = ? WHERE id = ? AND agent = ?',
        outcome.status,
        at.toISOString(),
        this.options.saveText ? outcome.result : undefined,
        outcome.error,
        id,
        this.agent,
      );
      this.forgetText(id);
      const task = this.get(id);
      if (task !== undefined) this.state.recordTaskEvent(task, outcome.status, at);
    });
    if (before !== undefined && before.repeat !== '' && before.task !== '' && before.status !== 'cancelled') {
      const step = REPEAT_MS[before.repeat];
      let dueAt = before.dueAt.getTime() + step;
      while (dueAt <= at.getTime()) dueAt += step;
      const next = { dueAt: new Date(dueAt), task: before.task, chat: before.chat, chatName: before.chatName, repeat: before.repeat, push: before.push };
      this.schedule(next, at);
    }
  }

  /**
   * Fails the tasks that were running when the agent stopped and returns them. They are not run
   * again: what they did before stopping is unknown, and a message must not go out twice.
   */
  failInterrupted(at: Date = new Date()): Task[] {
    const running = this.store.all("SELECT id FROM tasks WHERE status = 'running' AND agent = ?", this.agent).map((row) => num(row.id));
    for (const id of running) this.finish(id, { status: 'failed', error: 'the agent stopped while it ran' }, at);
    return running.map((id) => this.get(id) as Task);
  }

  /** Without kept texts, a task's text goes once it no longer has to run. */
  private forgetText(id: number): void {
    if (!this.options.saveText) this.store.run('UPDATE tasks SET task = NULL WHERE id = ?', id);
  }
}

/** What a task's decision did, in a few lines for the stream: "→ Carol: …". */
export function taskResult(actions: readonly Action[], chatLabel: string): string {
  const lines = actions.flatMap((action) => {
    switch (action.type) {
      case 'reply':
        return [`→ ${chatLabel}: ${action.text}`];
      case 'notify':
        return [`→ you: ${action.text}`];
      case 'update_instructions':
        return ['instructions updated'];
      case 'highlight':
        return [];
    }
  });
  return lines.length === 0 ? 'nothing to do' : lines.join('\n');
}

function taskOf(row: Row): Task {
  const finished = text(row.finished_at);
  return {
    id: num(row.id),
    createdAt: new Date(text(row.created_at)),
    dueAt: new Date(text(row.due_at)),
    task: text(row.task),
    chat: text(row.chat),
    chatName: text(row.chat_name),
    status: text(row.status) as TaskStatus,
    ...(finished === '' ? {} : { finishedAt: new Date(finished) }),
    result: text(row.result),
    error: text(row.error),
    repeat: text(row.repeat) as TaskRepeat,
    push: row.push === undefined || num(row.push) !== 0,
  };
}
