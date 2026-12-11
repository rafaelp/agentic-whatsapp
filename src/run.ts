import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Agent, type AgentEvents } from './agent.js';
import { allAgents, type Config } from './config.js';
import { Store } from './db.js';
import { Dispatcher } from './dispatch.js';
import { createEngine, hookRunnerOf, mediaReaderOf } from './engine.js';
import { Health } from './health.js';
import { InstructionsStore } from './instructions.js';
import { createLogger, type Logger, rotateIfLarge, withFields } from './log.js';
import { MediaProcessor } from './media.js';
import { createNotifier } from './notify.js';
import { createPusher, type Pusher } from './push.js';
import { systemPrompt } from './prompt.js';
import { startReceiver } from './receiver.js';
import { cliServer } from './commands.js';
import { settingsServer } from './settings-mcp.js';
import { LiveRouting } from './settings.js';
import { AgentState } from './state.js';
import { TaskStore } from './tasks.js';
import { ToolRegistry } from './tools.js';
import { UsageLedger } from './usage.js';
import { errorMessage } from './util.js';
import { SyncSupervisor, Wacli } from './wacli.js';

const DRAIN_TIMEOUT_MS = 15_000;
const PRUNE_EVERY_MS = 6 * 3_600_000;
const DAILY_COST_CHECK_MS = 60_000;
const TASK_CHECK_MS = 15_000;

export interface RunOptions {
  dryRun: boolean;
  verbose: boolean;
  /** Started by launchd: log to the log file only, and raise macOS notifications. */
  service: boolean;
}

/** Something the user has to fix before the agent can start. The service does not retry it. */
export class StartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StartupError';
  }
}

/**
 * Runs the agent until SIGINT or SIGTERM: a webhook receiver on localhost, then
 * `wacli sync --follow` pointed at it. The webhook secret is random on every start,
 * so it is never stored anywhere. Everything is logged to the agent log, which
 * `agentic-whatsapp logs` follows.
 */
export async function runAgent(config: Config, options: RunOptions): Promise<void> {
  const { paths, service } = config;
  if (options.service) rotateIfLarge(paths.launchdLog, service.logMaxBytes, service.logKeep);
  const log = createLogger({
    verbose: options.verbose,
    stderr: !options.service,
    file: { path: paths.agentLog, maxBytes: service.logMaxBytes, keep: service.logKeep },
  });
  const push = createPusher(config.push, log);
  const notify = createNotifier(log, options.service && service.notify, config.push.send.includes('alerts') ? push : undefined);

  const wacli = new Wacli(config.wacli.command, config.wacli.store);
  let auth;
  try {
    auth = await wacli.authStatus();
  } catch (error) {
    throw new StartupError(errorMessage(error));
  }
  if (!auth.authenticated) {
    throw new StartupError(`WhatsApp is not linked. Run "wacli auth", then "agentic-whatsapp restart".\n${auth.detail}`);
  }

  const store = Store.open(paths.database);
  const state = new AgentState(store, { saveText: config.storage.saveText });
  const imported = await state.importLegacy(join(paths.stateDir, 'state.json'));
  if (imported > 0) log.info('imported state.json into the database', { entries: imported, database: paths.database });
  const registry = new ToolRegistry(store, paths.skillsDir);
  const prune = async () => {
    if (config.storage.retentionDays === 0) return;
    const before = new Date(Date.now() - config.storage.retentionDays * 86_400_000);
    try {
      const cleared = state.pruneText(before);
      if (cleared > 0) log.info('deleted old texts from the database', { rows: cleared, before: before.toISOString() });
      const files = state.takeMediaFiles(before);
      for (const file of files) await rm(file, { force: true });
      if (files.length > 0) log.info('deleted old images and audio', { files: files.length, before: before.toISOString() });
    } catch (error) {
      log.warn('could not delete old texts', { error: errorMessage(error) });
    }
  };
  await prune();
  const pruneTimer = setInterval(() => void prune(), PRUNE_EVERY_MS);
  pruneTimer.unref();

  const health = new Health(paths.healthFile, notify, config.agent.name);
  const events = {
    onQueued: () => health.messageQueued(),
    onDecision: (error?: string) => {
      if (error === undefined) {
        health.decided();
        health.succeeded('engine');
      } else {
        health.failed('engine', error);
      }
    },
  };
  const configs = allAgents(config);
  const agents: Agent[] = [];
  for (const agentConfig of configs) {
    const otherPrefixes = configs.filter((other) => other !== agentConfig).map((other) => other.agent.messagePrefix);
    agents.push(await startAgent(agentConfig, { wacli, store, state, registry, log, push, events, otherPrefixes, dryRun: options.dryRun, service: options.service }));
  }
  const [main] = agents as [Agent, ...Agent[]];
  const dispatcher = new Dispatcher(main, agents.slice(1));
  main.reportDailyCost();
  const costTimer = setInterval(() => main.reportDailyCost(), DAILY_COST_CHECK_MS);
  costTimer.unref();

  const secret = randomBytes(32).toString('hex');
  const receiver = await startReceiver({
    host: config.wacli.listenHost,
    port: config.wacli.listenPort,
    secret,
    onEvent: (payload) => dispatcher.handleEvent(payload),
    log,
  });

  const sync = new SyncSupervisor(
    wacli,
    [
      'sync',
      '--follow',
      `--webhook=${receiver.url}`,
      `--webhook-secret=${secret}`,
      '--webhook-allow-private',
      ...config.wacli.syncArgs,
    ],
    log,
    {
      onExit: ({ code, signal, lastLine }) => {
        const how = signal === null ? `code ${String(code)}` : signal;
        health.failed('wacli', `wacli sync stopped (${how})${lastLine === '' ? '' : `: ${lastLine}`}`);
      },
      onHealthy: () => health.succeeded('wacli'),
    },
  );
  sync.start();
  // Tasks send through wacli like any decision, so they start once sync does.
  for (const agent of agents) {
    agent.failInterruptedTasks();
    agent.runDueTasks();
  }
  const taskTimer = setInterval(() => {
    for (const agent of agents) agent.runDueTasks();
  }, TASK_CHECK_MS);
  taskTimer.unref();

  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });

  log.info('stopping');
  clearInterval(taskTimer);
  await receiver.close();
  const dropped = agents.reduce((total, agent) => total + agent.discardPending(), 0);
  if (dropped > 0) log.warn('dropped chats still waiting for their debounce', { chats: dropped });
  await Promise.race([
    Promise.all(agents.map((agent) => agent.idle())),
    new Promise((resolve) => setTimeout(resolve, DRAIN_TIMEOUT_MS).unref()),
  ]);
  await sync.stop();
  clearInterval(pruneTimer);
  clearInterval(costTimer);
  store.close();
  health.stopped();
  await health.save();
  log.info('stopped');
}

function hasEnabledTools(registry: ToolRegistry): boolean {
  return registry.skills().some((skill) => skill.enabled) || registry.servers().some((server) => server.enabled);
}

/** What every agent in the process shares. */
interface Shared {
  wacli: Wacli;
  store: Store;
  state: AgentState;
  registry: ToolRegistry;
  log: Logger;
  push: Pusher | undefined;
  events: AgentEvents;
  /** The message prefixes of the other agents. */
  otherPrefixes: string[];
  dryRun: boolean;
  /** Started by launchd. */
  service: boolean;
}

/**
 * Builds one agent: the main one, or one of [agents] with its own engine workspaces,
 * instructions, routing, tools, tasks and log field, sharing WhatsApp, the database and the
 * budget with the others.
 */
async function startAgent(config: Config, shared: Shared): Promise<Agent> {
  const { paths } = config;
  const { wacli, store, state, registry, push, dryRun } = shared;
  const log = config.agentId === '' ? shared.log : withFields(shared.log, { agent: config.agent.name });
  const usage = new UsageLedger(store, config.engine, config.costs, config.agent.timezone, config.storage.saveText, config.agentId);
  const tasks = new TaskStore(state, { saveText: config.storage.saveText, agent: config.agentId });
  const tools = config.engine.kind === 'antigravity' ? registry : undefined;
  if (config.agentId === '' && tools === undefined && hasEnabledTools(registry)) {
    log.warn('skills and MCP servers only work with engine.kind = "antigravity"; they are not used');
  }
  if (tools === undefined && config.hooks.length > 0) {
    log.warn('[[hooks]] only work with engine.kind = "antigravity"; they are not run');
  }
  if (tools === undefined && config.cli.allow.length > 0) {
    log.warn('[cli] only works with engine.kind = "antigravity"; no command can be run');
  }
  if (config.toolAllow !== undefined) {
    const missing = [
      ...(config.toolAllow.skills ?? []).filter((name) => !registry.skills().some((skill) => skill.name === name)),
      ...(config.toolAllow.mcpServers ?? []).filter((name) => !registry.servers().some((server) => server.name === name)),
    ];
    if (missing.length > 0) log.warn('skills or MCP servers this agent lists are not installed', { missing });
  }

  const instructions = new InstructionsStore(paths.instructionsFile, join(paths.agentDir, 'instructions-history'));
  const engine = createEngine(config.engine, paths.agentDir, systemPrompt(config.agent, config.push));
  await engine.prepare();
  const reader = mediaReaderOf(engine);
  const readsMedia = config.media.images || config.media.audio;
  if (config.agentId === '' && reader === undefined && readsMedia) {
    log.info('images and audio are only read with engine.kind = "antigravity"; the model sees just their type');
  }
  const media =
    reader === undefined || !readsMedia
      ? undefined
      : new MediaProcessor({
          config: config.media,
          agent: config.agent,
          dir: paths.mediaDir,
          wacli,
          reader,
          keepFiles: config.storage.saveText,
        });

  const agent = new Agent({
    config,
    wacli,
    decider: engine,
    state,
    usage,
    tools,
    media,
    settingsServer: tools !== undefined && config.agent.settingsTools ? settingsServer(config, { dryRun }) : undefined,
    cliServer: tools !== undefined && config.cli.allow.length > 0 ? cliServer(config, { dryRun }) : undefined,
    hookRunner: tools === undefined ? undefined : hookRunnerOf(engine),
    routing: new LiveRouting({ configFile: paths.configFile, stateDir: paths.stateDir, logDir: paths.logDir }, config.routing, log, config.agentId),
    tasks,
    instructions,
    push,
    otherPrefixes: shared.otherPrefixes,
    log,
    dryRun,
    events: shared.events,
  });

  if (config.agent.homeChat === '') {
    log.warn(`${config.agentId === '' ? 'agent' : `agents.${config.agentId}`}.home_chat is not set: notifications only go to this log`);
  }
  log.info('agent running', {
    name: config.agent.name,
    engine: config.engine.kind,
    model: config.engine.model,
    dryRun,
    service: shared.service,
    directMessages: config.routing.directMessages || undefined,
    allowlistedDirect: config.routing.directMessages ? undefined : config.routing.directAllowlist.length,
    allowlistedGroups: config.routing.groupAllowlist.length,
    settingsTools: tools !== undefined && config.agent.settingsTools,
    cliRules: tools === undefined ? undefined : config.cli.allow.length || undefined,
    hooks: tools === undefined ? undefined : config.hooks.map((hook) => hook.name),
    scheduledTasks: tasks.pending().length || undefined,
    skills: tools?.forBatch(true, config.toolAllow).skills.length,
    mcpServers: tools?.forBatch(true, config.toolAllow).mcp.length,
    media: media === undefined ? undefined : [config.media.images && 'images', config.media.audio && 'audio'].filter(Boolean),
  });
  return agent;
}
