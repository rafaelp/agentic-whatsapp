import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { parse } from 'smol-toml';
import { type CommandRule, parseCommandRule } from './command-rules.js';
import { isValidTimeZone, systemTimeZone } from './time.js';
import { errorMessage, isNotFound, isRecord } from './util.js';

export interface AgentConfig {
  name: string;
  language: string;
  timezone: string;
  homeChat: string;
  messagePrefix: string;
  /** Lets the agent change [routing] when the owner asks in the home chat (Antigravity only). */
  settingsTools: boolean;
  /** Reaction put on the owner's commands while the agent works on them; empty: none. */
  workingReaction: string;
  /** Reaction that replaces the working one once a command was handled; empty: none. */
  doneReaction: string;
  /** Show in the stream the messages other people delete, with their text. */
  streamDeleted: boolean;
  /**
   * Who gives commands in the home chat: "owner", only the owner's messages; "everyone", the
   * messages of every person in it too, without the owner's own powers (settings and instructions).
   */
  homeCommands: 'owner' | 'everyone';
  /**
   * Off: the agent sends nothing outside its home chat, not even a reaction; replies elsewhere
   * become suggestions in the home chat.
   */
  sendOutsideHome: boolean;
}

export interface RoutingConfig {
  /** Every one-to-one conversation goes to the model. Off: only those in directAllowlist. */
  directMessages: boolean;
  /** One-to-one conversations that go to the model even with directMessages off. */
  directAllowlist: string[];
  groupAllowlist: string[];
  autoReplyChats: string[];
  debounceSeconds: number;
  maxMessageAgeMinutes: number;
}

export type EngineKind = 'antigravity' | 'gemini-cli';

const ENGINE_DEFAULTS: Record<EngineKind, { command: string; model: string }> = {
  // -low answered 5 to 7 times faster than -medium with the same decisions in testing.
  antigravity: { command: 'agy', model: 'gemini-3.8-flash-low' },
  'gemini-cli': { command: 'gemini', model: 'gemini-3.8-flash' },
};

export interface EngineConfig {
  kind: EngineKind;
  command: string;
  model: string;
  timeoutSeconds: number;
  maxCallsPerDay: number;
  contextMessages: number;
  extraArgs: string[];
}

export interface WacliConfig {
  command: string;
  store: string;
  listenHost: string;
  listenPort: number;
  syncArgs: string[];
}

export interface ServiceConfig {
  logMaxBytes: number;
  logKeep: number;
  notify: boolean;
}

/** What goes to the owner's phone as a push. */
export type PushKind = 'tasks' | 'notify' | 'alerts';
const PUSH_KINDS: readonly PushKind[] = ['tasks', 'notify', 'alerts'];

/** Push notifications through Pushover. */
export interface PushConfig {
  /** Both keys are set. */
  enabled: boolean;
  /** The owner's Pushover user (or group) key. */
  user: string;
  /** The API token of a Pushover application. */
  token: string;
  /**
   * "tasks": what scheduled tasks tell the owner, reminders included, and a task that could not
   * run. "notify": everything the agent tells the owner. "alerts": WhatsApp sync or the model failing.
   */
  send: PushKind[];
  /** Pushover priority, -2 (no alert) to 1 (high, past quiet hours). */
  priority: number;
  /** A Pushover sound name; empty: the user's default. */
  sound: string;
}

export interface CostsConfig {
  /** Label of the currency the prices are in. */
  currency: string;
  /** Prices per million tokens; unset ones come from the known prices of the model. */
  inputPerMillion?: number;
  outputPerMillion?: number;
  cachedPerMillion?: number;
  /** 0: no limit. */
  maxPerDay: number;
  maxPerWeek: number;
  maxPerMonth: number;
  /** Tell the owner once a limit is this far used up. 0: never. */
  warnPercent: number;
}

export interface StorageConfig {
  /** Keep message text, prompts, answers and sent text in the database. */
  saveText: boolean;
  /** Delete those texts after this many days; tokens and costs stay. 0: keep them. */
  retentionDays: number;
}

export interface MediaConfig {
  /** Describe images with the model. */
  images: boolean;
  /** Transcribe audio and voice notes with the model. */
  audio: boolean;
  /** Larger files are not downloaded. */
  maxBytes: number;
  /**
   * Transcribe every audio other people send in these chats, followed or not, and send the
   * transcript to the home chat.
   */
  transcribe: AudioTranscribe;
  /** Where those transcripts go: the home chat, the stream, or both. */
  transcribeTo: TranscriptDestination;
}

export type AudioTranscribe = 'none' | 'direct' | 'group' | 'both';
const AUDIO_TRANSCRIBE: readonly AudioTranscribe[] = ['none', 'direct', 'group', 'both'];
export type TranscriptDestination = 'home' | 'stream' | 'both';
const TRANSCRIPT_DESTINATIONS: readonly TranscriptDestination[] = ['home', 'stream', 'both'];

/** Command-line programs the agent may run for the owner, through its run_cli tool. */
export interface CliConfig {
  allow: CommandRule[];
  deny: CommandRule[];
  /**
   * Allow rules that run only for some people, by the rule's text: "owner" and the JIDs of the
   * people of the home chat. Every person whose command is in the batch must be listed.
   */
  senders: Record<string, string[]>;
  /**
   * Allow rules the agent may also run on the messages of the chats it follows, not only on
   * commands, such as appending notes to a log. Everything else runs for commands only.
   */
  onMessages: string[];
  /** "commands": a command the owner typed, in any chat. "home": only in the home chat. */
  scope: 'commands' | 'home';
  timeoutSeconds: number;
}

/** Where a hook runs: the home chat, one-to-one chats, groups. */
export type HookChat = 'home' | 'direct' | 'group';
export type HookMedia = 'image' | 'audio' | 'video' | 'document';

/**
 * A media hook: when a file of these types arrives in these chats, the agent runs the skill on
 * it, with its tools, and tells the owner what it did.
 */
export interface HookConfig {
  name: string;
  media: HookMedia[];
  /** MIME types, such as "application/pdf" or "image/*"; empty: any. */
  mime: string[];
  chats: HookChat[];
  /** A skill installed with `agentic-whatsapp skills add`. */
  skill: string;
  /** Tell the owner in the home chat what the hook did. */
  notify: boolean;
}

const HOOK_CHATS: readonly HookChat[] = ['home', 'direct', 'group'];
const HOOK_MEDIA: readonly HookMedia[] = ['image', 'audio', 'video', 'document'];
const HOOK_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** The skills and MCP servers an agent may use, by name; a list left out allows every enabled one. */
export interface ToolAllow {
  skills?: string[];
  mcpServers?: string[];
}

export interface Paths {
  configFile: string;
  instructionsFile: string;
  stateDir: string;
  /**
   * This agent's own folder: the engine's workspaces and the history of its instructions. The
   * state folder for the main agent, `agents/<id>` in it for the others.
   */
  agentDir: string;
  healthFile: string;
  /** SQLite database with messages, decisions, calls and costs, skills and MCP servers. */
  database: string;
  /** Installed copies of the skills. */
  skillsDir: string;
  /** Downloaded images and audio, one folder per chat. */
  mediaDir: string;
  logDir: string;
  /** Everything the agent logs, rotated by size. */
  agentLog: string;
  /** stdout and stderr of the launchd service: crashes and startup errors. */
  launchdLog: string;
}

export interface Config {
  agent: AgentConfig;
  routing: RoutingConfig;
  engine: EngineConfig;
  wacli: WacliConfig;
  service: ServiceConfig;
  push: PushConfig;
  costs: CostsConfig;
  storage: StorageConfig;
  media: MediaConfig;
  cli: CliConfig;
  hooks: HookConfig[];
  paths: Paths;
  /** '' for the main agent, set by [agent]; the key of its table for an agent of [agents]. */
  agentId: string;
  /**
   * The skills and MCP servers this agent may use. The main agent uses every enabled one unless
   * [agent] lists them; an agent of [agents] uses only those it lists.
   */
  toolAllow?: ToolAllow;
  /**
   * The agents of [agents], each as a whole config: its own [agent], [routing], [cli] and
   * [[hooks]], the rest shared with the main agent. Empty in their own configs.
   */
  agents: Config[];
}

/** The key of an agent in [agents], such as "ananda" in [agents.ananda]. */
export const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Every agent of a config: the main one first, then those of [agents]. */
export function allAgents(config: Config): Config[] {
  return [config, ...config.agents];
}

/**
 * The config of one agent: the main one for '' (or its own id), one of [agents] by its key.
 * Built-in servers started by agy pass it as --agent.
 */
export function agentConfig(config: Config, agentId: string): Config {
  if (agentId === '' || agentId === config.agentId) return config;
  const agent = config.agents.find((candidate) => candidate.agentId === agentId);
  if (agent === undefined) {
    const known = config.agents.map((candidate) => candidate.agentId);
    throw new ConfigError(
      `No agent ${JSON.stringify(agentId)} in [agents]${known.length === 0 ? '' : `; there are ${known.join(', ')}`}`,
    );
  }
  return agent;
}

/** The agent whose home chat this is, if any. */
export function homeChatAgent(config: Config, chat: string): Config | undefined {
  if (chat === '') return undefined;
  return allAgents(config).find((agent) => agent.agent.homeChat === chat);
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export const AGENT_NAME_PATTERN = /^[\p{L}\p{N}_-]{2,32}$/u;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGENTIC_WHATSAPP_CONFIG) return env.AGENTIC_WHATSAPP_CONFIG;
  const base = env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'agentic-whatsapp', 'config.toml');
}

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGENTIC_WHATSAPP_STATE_DIR) return env.AGENTIC_WHATSAPP_STATE_DIR;
  const base = env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  return join(base, 'agentic-whatsapp');
}

/** ~/Library/Logs/agentic-whatsapp on macOS, next to the state elsewhere. */
export function defaultLogDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.AGENTIC_WHATSAPP_LOG_DIR) return env.AGENTIC_WHATSAPP_LOG_DIR;
  return platform === 'darwin'
    ? join(homedir(), 'Library', 'Logs', 'agentic-whatsapp')
    : join(defaultStateDir(env), 'logs');
}

export function defaultMessagePrefix(name: string): string {
  return `🤖 ${name}: `;
}

export async function loadConfig(
  configFile: string = defaultConfigPath(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<Config> {
  let text: string;
  try {
    text = await readFile(configFile, 'utf8');
  } catch (error) {
    if (isNotFound(error)) {
      throw new ConfigError(
        `No config file at ${configFile}. Create one with: agentic-whatsapp init --name <name>`,
      );
    }
    throw error;
  }

  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    throw new ConfigError(`Invalid TOML in ${configFile}: ${errorMessage(error)}`);
  }
  return parseConfig(raw, { configFile, stateDir: defaultStateDir(env), logDir: defaultLogDir(env) });
}

export function parseConfig(
  raw: unknown,
  location: { configFile: string; stateDir: string; logDir?: string },
): Config {
  if (!isRecord(raw)) throw new ConfigError('The config file must be a TOML table');
  const root = new Section(raw, '');

  const agentSection = root.section('agent');
  const agent = parseAgent(agentSection, {
    language: 'en',
    timezone: systemTimeZone(),
    settingsTools: true,
    workingReaction: '✨',
    doneReaction: '✅',
    streamDeleted: true,
  });
  // With several agents, the main one can keep to its own skills and servers too.
  const mainTools: ToolAllow = {
    ...(agentSection.has('skills') ? { skills: [...new Set(agentSection.strings('skills', []))] } : {}),
    ...(agentSection.has('mcp_servers') ? { mcpServers: [...new Set(agentSection.strings('mcp_servers', []))] } : {}),
  };
  agentSection.finish();

  const routing = parseRouting(root.section('routing'), { debounceSeconds: 15, maxMessageAgeMinutes: 60, main: true });

  const engineSection = root.section('engine');
  const kind = engineSection.string('kind', 'antigravity').trim();
  if (kind !== 'antigravity' && kind !== 'gemini-cli') {
    throw new ConfigError(`engine.kind must be "antigravity" or "gemini-cli", got ${JSON.stringify(kind)}`);
  }
  const engine: EngineConfig = {
    kind,
    command: engineSection.string('command', ENGINE_DEFAULTS[kind].command),
    model: engineSection.string('model', ENGINE_DEFAULTS[kind].model),
    timeoutSeconds: engineSection.integer('timeout_seconds', 120, 10, 600),
    maxCallsPerDay: engineSection.integer('max_calls_per_day', 300, 1, 100_000),
    contextMessages: engineSection.integer('context_messages', 20, 0, 100),
    extraArgs: engineSection.strings('extra_args', []),
  };
  engineSection.finish();

  const wacliSection = root.section('wacli');
  const wacli: WacliConfig = {
    command: wacliSection.string('command', 'wacli'),
    store: wacliSection.string('store', ''),
    listenHost: wacliSection.string('listen_host', '127.0.0.1'),
    listenPort: wacliSection.integer('listen_port', 0, 0, 65_535),
    syncArgs: wacliSection.strings('sync_args', []),
  };
  if (!LOOPBACK_HOSTS.has(wacli.listenHost)) {
    throw new ConfigError(
      `wacli.listen_host must be a loopback address (127.0.0.1, ::1 or localhost), got ${JSON.stringify(wacli.listenHost)}`,
    );
  }
  wacliSection.finish();

  const serviceSection = root.section('service');
  const service: ServiceConfig = {
    logMaxBytes: serviceSection.integer('log_max_mb', 5, 1, 1024) * 1024 * 1024,
    logKeep: serviceSection.integer('log_keep', 5, 1, 50),
    notify: serviceSection.boolean('notify', true),
  };
  serviceSection.finish();

  const pushSection = root.section('push');
  const pushUser = pushSection.string('pushover_user', '').trim();
  const pushToken = pushSection.string('pushover_token', '').trim();
  if ((pushUser === '') !== (pushToken === '')) {
    throw new ConfigError('push: set both pushover_user and pushover_token, or neither');
  }
  const push: PushConfig = {
    enabled: pushUser !== '',
    user: pushUser,
    token: pushToken,
    send: [...new Set(pushSection.strings('send', ['tasks']))] as PushKind[],
    priority: pushSection.integer('priority', 0, -2, 1),
    sound: pushSection.string('sound', '').trim(),
  };
  for (const kind of push.send) {
    if (!PUSH_KINDS.includes(kind)) throw new ConfigError(`push.send takes ${PUSH_KINDS.map((k) => `"${k}"`).join(', ')}, got ${JSON.stringify(kind)}`);
  }
  pushSection.finish();

  const costsSection = root.section('costs');
  const costs: CostsConfig = {
    currency: costsSection.string('currency', 'USD').trim() || 'USD',
    inputPerMillion: costsSection.optionalNumber('input_per_million', 0, 1_000),
    outputPerMillion: costsSection.optionalNumber('output_per_million', 0, 1_000),
    cachedPerMillion: costsSection.optionalNumber('cached_per_million', 0, 1_000),
    maxPerDay: costsSection.optionalNumber('max_per_day', 0, 1_000_000) ?? 0,
    maxPerWeek: costsSection.optionalNumber('max_per_week', 0, 1_000_000) ?? 0,
    maxPerMonth: costsSection.optionalNumber('max_per_month', 0, 1_000_000) ?? 0,
    warnPercent: costsSection.integer('warn_percent', 80, 0, 99),
  };
  costsSection.finish();

  const storageSection = root.section('storage');
  const storage: StorageConfig = {
    saveText: storageSection.boolean('save_text', true),
    retentionDays: storageSection.integer('retention_days', 0, 0, 36_500),
  };
  storageSection.finish();

  const mediaSection = root.section('media');
  const media: MediaConfig = {
    images: mediaSection.boolean('images', true),
    audio: mediaSection.boolean('audio', true),
    maxBytes: mediaSection.integer('max_size_mb', 20, 1, 100) * 1024 * 1024,
    transcribe: mediaSection.string('audio_transcribe', 'none').trim() as AudioTranscribe,
    transcribeTo: mediaSection.string('audio_transcribe_to', 'home').trim() as TranscriptDestination,
  };
  if (!AUDIO_TRANSCRIBE.includes(media.transcribe)) {
    throw new ConfigError(`media.audio_transcribe must be "none", "direct", "group" or "both", got ${JSON.stringify(media.transcribe)}`);
  }
  if (!TRANSCRIPT_DESTINATIONS.includes(media.transcribeTo)) {
    throw new ConfigError(`media.audio_transcribe_to must be "home", "stream" or "both", got ${JSON.stringify(media.transcribeTo)}`);
  }
  mediaSection.finish();

  const cli = parseCli(root.section('cli'));
  const hooks = parseHooks(root);
  const agentsSection = root.section('agents');
  const agentSections = agentsSection.subsections();
  agentsSection.finish();
  root.finish();

  const logDir = location.logDir ?? join(location.stateDir, 'logs');
  const main: Config = {
    agent,
    routing,
    engine,
    wacli,
    service,
    push,
    costs,
    storage,
    media,
    cli,
    hooks,
    paths: {
      configFile: location.configFile,
      instructionsFile: join(dirname(location.configFile), 'instructions.md'),
      stateDir: location.stateDir,
      agentDir: location.stateDir,
      healthFile: join(location.stateDir, 'health.json'),
      database: join(location.stateDir, 'agentic-whatsapp.db'),
      skillsDir: join(location.stateDir, 'skills'),
      mediaDir: join(location.stateDir, 'media'),
      logDir,
      agentLog: join(logDir, 'agent.log'),
      launchdLog: join(logDir, 'launchd.log'),
    },
    agentId: '',
    ...(Object.keys(mainTools).length > 0 ? { toolAllow: mainTools } : {}),
    agents: [],
  };
  main.agents = agentSections.map(([id, section]) => parseExtraAgent(id, section, main));
  checkAgents(main);
  return main;
}

/** Defaults of the [agent] keys, from the code for the main agent and from it for the others. */
interface AgentDefaults {
  language: string;
  timezone: string;
  settingsTools: boolean;
  workingReaction: string;
  doneReaction: string;
  streamDeleted: boolean;
}

/** The keys of [agent], which a table of [agents] also takes. Leaves the section open for more. */
function parseAgent(section: Section, defaults: AgentDefaults): AgentConfig {
  const name = section.string('name').trim();
  if (!AGENT_NAME_PATTERN.test(name)) {
    throw new ConfigError(
      `${section.label('name')} must be 2 to 32 letters, digits, "_" or "-" (got ${JSON.stringify(name)})`,
    );
  }
  const timezone = section.string('timezone', defaults.timezone).trim();
  if (!isValidTimeZone(timezone)) {
    throw new ConfigError(`${section.label('timezone')} is not a valid IANA time zone: ${JSON.stringify(timezone)}`);
  }
  const homeChat = section.string('home_chat', '').trim();
  if (homeChat !== '') requireJid(homeChat, section.label('home_chat'));
  const homeCommands = section.string('home_commands', 'owner').trim();
  if (homeCommands !== 'owner' && homeCommands !== 'everyone') {
    throw new ConfigError(`${section.label('home_commands')} must be "owner" or "everyone", got ${JSON.stringify(homeCommands)}`);
  }
  if (homeCommands === 'everyone' && !homeChat.endsWith('@g.us')) {
    throw new ConfigError(`${section.label('home_commands')} = "everyone" needs a group as home_chat`);
  }
  const sendOutsideHome = section.boolean('send_outside_home', true);
  if (!sendOutsideHome && homeChat === '') {
    throw new ConfigError(`${section.label('send_outside_home')} = false needs a home_chat`);
  }
  return {
    name,
    language: section.string('language', defaults.language).trim(),
    timezone,
    homeChat,
    messagePrefix: section.string('message_prefix', defaultMessagePrefix(name)),
    settingsTools: section.boolean('settings_tools', defaults.settingsTools),
    workingReaction: section.string('working_reaction', defaults.workingReaction).trim(),
    doneReaction: section.string('done_reaction', defaults.doneReaction).trim(),
    streamDeleted: section.boolean('stream_deleted', defaults.streamDeleted),
    homeCommands,
    sendOutsideHome,
  };
}

/**
 * [routing]. Only the main agent takes direct_messages: the agents of [agents] read just the
 * chats they list, and the main agent every chat no other agent has.
 */
function parseRouting(
  section: Section,
  defaults: { debounceSeconds: number; maxMessageAgeMinutes: number; main: boolean },
): RoutingConfig {
  const routing: RoutingConfig = {
    directMessages: defaults.main ? section.boolean('direct_messages', false) : false,
    directAllowlist: section.strings('direct_allowlist', []),
    groupAllowlist: section.strings('group_allowlist', []),
    autoReplyChats: section.strings('auto_reply_chats', []),
    debounceSeconds: section.integer('debounce_seconds', defaults.debounceSeconds, 0, 600),
    maxMessageAgeMinutes: section.integer('max_message_age_minutes', defaults.maxMessageAgeMinutes, 0, 10_080),
  };
  for (const group of routing.groupAllowlist) {
    if (!group.endsWith('@g.us')) {
      throw new ConfigError(
        `${section.label('group_allowlist')} takes group JIDs ending in @g.us, and ${JSON.stringify(group)} is not one. ` +
          'Group names are not accepted because anyone in a group can rename it. List your groups with: wacli groups list',
      );
    }
  }
  for (const chat of routing.directAllowlist) {
    if (!/@(s\.whatsapp\.net|lid)$/.test(chat)) {
      throw new ConfigError(
        `${section.label('direct_allowlist')} takes contact JIDs ending in @s.whatsapp.net or @lid, and ${JSON.stringify(chat)} is not one. ` +
          'Find them with: wacli chats list',
      );
    }
  }
  for (const chat of routing.autoReplyChats) requireJid(chat, section.label('auto_reply_chats'));
  section.finish();
  return routing;
}

function parseCli(section: Section): CliConfig {
  const rules = (key: string): CommandRule[] =>
    section.strings(key, []).map((text) => {
      const rule = parseCommandRule(text);
      if (typeof rule === 'string') throw new ConfigError(`${section.label(key)}: ${rule}`);
      return rule;
    });
  const scope = section.string('scope', 'commands').trim();
  if (scope !== 'commands' && scope !== 'home') {
    throw new ConfigError(`${section.label('scope')} must be "commands" or "home", got ${JSON.stringify(scope)}`);
  }
  const allow = rules('allow');
  const senders = section.stringLists('senders');
  for (const [rule, people] of Object.entries(senders)) {
    if (!allow.some((candidate) => candidate.text === rule)) {
      throw new ConfigError(`${section.label('senders')}: ${JSON.stringify(rule)} is not one of the allow rules`);
    }
    if (people.length === 0) throw new ConfigError(`${section.label('senders')}: ${JSON.stringify(rule)} lists nobody`);
    for (const person of people) if (person !== 'owner') requireJid(person, `${section.label('senders')}.${rule}`);
  }
  const onMessages = [...new Set(section.strings('on_messages', []))];
  for (const rule of onMessages) {
    if (!allow.some((candidate) => candidate.text === rule)) {
      throw new ConfigError(`${section.label('on_messages')}: ${JSON.stringify(rule)} is not one of the allow rules`);
    }
    if (senders[rule] !== undefined) {
      throw new ConfigError(`${section.label('on_messages')}: ${JSON.stringify(rule)} runs only for some people, so it cannot run on messages`);
    }
  }
  const cli: CliConfig = {
    allow,
    deny: rules('deny'),
    senders,
    onMessages,
    scope,
    timeoutSeconds: section.integer('timeout_seconds', 60, 1, 600),
  };
  section.finish();
  return cli;
}

/** The [[hooks]] of a table: the root for the main agent, [agents.<id>] for the others. */
function parseHooks(parent: Section): HookConfig[] {
  const hooks = parent.tables('hooks').map((section): HookConfig => {
    const name = section.string('name').trim();
    if (!HOOK_NAME.test(name)) throw new ConfigError(`${section.label('name')} must be 1 to 64 letters, digits, "_" or "-", got ${JSON.stringify(name)}`);
    const pick = <T extends string>(key: string, allowed: readonly T[]): T[] => {
      const values = section.strings(key, []);
      if (values.length === 0) throw new ConfigError(`hook ${name}: ${key} must list at least one of ${allowed.join(', ')}`);
      for (const value of values) {
        if (!allowed.includes(value as T)) throw new ConfigError(`hook ${name}: ${key} takes ${allowed.join(', ')}, got ${JSON.stringify(value)}`);
      }
      return [...new Set(values)] as T[];
    };
    const hook: HookConfig = {
      name,
      media: pick('media', HOOK_MEDIA),
      mime: section.strings('mime', []).map((mime) => mime.toLowerCase()),
      chats: pick('chats', HOOK_CHATS),
      skill: section.string('skill').trim(),
      notify: section.boolean('notify', true),
    };
    if (!HOOK_NAME.test(hook.skill)) throw new ConfigError(`hook ${name}: skill must be the name of an installed skill`);
    section.finish();
    return hook;
  });
  if (new Set(hooks.map((hook) => hook.name)).size !== hooks.length) throw new ConfigError('Two hooks have the same name');
  return hooks;
}

/**
 * One table of [agents]: another agent in the same process, with its own name, home chat,
 * instructions, chats, model, [cli], tools and [[hooks]]. What it does not set comes from the
 * main agent, except what would widen what it can do: it runs no command and uses no skill or
 * MCP server unless its table lists them.
 */
function parseExtraAgent(id: string, section: Section, main: Config): Config {
  if (!AGENT_ID_PATTERN.test(id)) {
    throw new ConfigError(
      `[${section.path}]: an agent's key must be 1 to 32 lowercase letters, digits, "_" or "-", starting with a letter or digit`,
    );
  }
  const agent = parseAgent(section, {
    language: main.agent.language,
    timezone: main.agent.timezone,
    settingsTools: main.agent.settingsTools,
    workingReaction: main.agent.workingReaction,
    doneReaction: main.agent.doneReaction,
    // Deleted messages reach the main agent only, whatever the chat.
    streamDeleted: false,
  });
  if (agent.streamDeleted) throw new ConfigError(`${section.label('stream_deleted')}: only [agent] shows deleted messages`);
  const model = section.string('model', main.engine.model).trim();
  const timeoutSeconds = section.integer('timeout_seconds', main.engine.timeoutSeconds, 10, 900);
  if (model === '') throw new ConfigError(`${section.label('model')} must not be empty`);
  const instructions = section.string('instructions', join('agents', `${id}.md`)).trim();
  if (instructions === '') throw new ConfigError(`${section.label('instructions')} must not be empty`);
  const toolAllow: ToolAllow = {
    skills: [...new Set(section.strings('skills', []))],
    mcpServers: [...new Set(section.strings('mcp_servers', []))],
  };
  const routingSection = section.section('routing');
  if (routingSection.has('direct_messages')) {
    throw new ConfigError(
      `${routingSection.label('direct_messages')}: only [routing] takes it; list the chats of this agent in direct_allowlist`,
    );
  }
  const routing = parseRouting(routingSection, {
    debounceSeconds: main.routing.debounceSeconds,
    maxMessageAgeMinutes: main.routing.maxMessageAgeMinutes,
    main: false,
  });
  const cli = parseCli(section.section('cli'));
  const hooks = parseHooks(section);
  section.finish();
  const agentDir = join(main.paths.stateDir, 'agents', id);
  return {
    ...main,
    agent,
    routing,
    engine: { ...main.engine, model, timeoutSeconds },
    // Audio of chats nobody follows is transcribed for the main agent only.
    media: { ...main.media, transcribe: 'none' },
    cli,
    hooks,
    paths: {
      ...main.paths,
      instructionsFile: isAbsolute(instructions) ? instructions : join(dirname(main.paths.configFile), instructions),
      agentDir,
    },
    agentId: id,
    toolAllow,
    agents: [],
  };
}

/**
 * Every agent answers to its own name, and every chat belongs to one agent at most: its home
 * chat, the chats it follows and those it replies in. A chat no agent of [agents] lists is the
 * main agent's.
 */
function checkAgents(main: Config): void {
  const agents = allAgents(main);
  const names = new Map<string, Config>();
  for (const agent of agents) {
    const key = agent.agent.name.normalize('NFC').toLowerCase();
    const other = names.get(key);
    if (other !== undefined) {
      throw new ConfigError(`${agentLabel(other)} and ${agentLabel(agent)} are both named ${agent.agent.name}; each agent needs its own name`);
    }
    names.set(key, agent);
  }
  const owners = new Map<string, Config>();
  for (const agent of agents) {
    for (const chat of ownedChats(agent)) {
      const other = owners.get(chat);
      if (other !== undefined && other !== agent) {
        throw new ConfigError(
          `The chat ${chat} is in both ${agentLabel(other)} and ${agentLabel(agent)}; a chat belongs to one agent only`,
        );
      }
      owners.set(chat, agent);
    }
  }
}

/** The chats an agent's settings name: its home chat, the chats it follows and those it replies in. */
export function ownedChats(config: Config, routing: RoutingConfig = config.routing): string[] {
  const chats = [config.agent.homeChat, ...routing.groupAllowlist, ...routing.directAllowlist, ...routing.autoReplyChats];
  return [...new Set(chats.filter((chat) => chat !== ''))];
}

/** "[agent] (Ane)" or "[agents.ananda] (Ananda)", for messages. */
export function agentLabel(config: Config): string {
  return `${config.agentId === '' ? '[agent]' : `[agents.${config.agentId}]`} (${config.agent.name})`;
}

function requireJid(value: string, setting: string): void {
  if (!value.includes('@')) {
    throw new ConfigError(
      `${setting} takes chat JIDs such as 120363000000000000@g.us or 5511999999999@s.whatsapp.net, got ${JSON.stringify(value)}`,
    );
  }
}

/** One TOML table. Tracks which keys were read so unknown (misspelled) keys are rejected. */
class Section {
  private readonly used = new Set<string>();

  constructor(
    private readonly table: Record<string, unknown>,
    readonly path: string,
  ) {}

  /** True when the key is set; does not count as reading it. */
  has(key: string): boolean {
    return this.table[key] !== undefined;
  }

  /** Every key of this table as a table of its own, such as each [agents.<id>] of [agents]. */
  subsections(): [string, Section][] {
    return Object.keys(this.table).map((key) => {
      const value = this.read(key);
      if (!isRecord(value)) throw new ConfigError(`[${this.label(key)}] must be a table`);
      return [key, new Section(value, this.label(key))];
    });
  }

  /** An array of tables, such as [[hooks]]; empty when absent. */
  tables(key: string): Section[] {
    const value = this.read(key);
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every(isRecord)) throw new ConfigError(`[[${this.label(key)}]] must be tables`);
    return value.map((table, index) => new Section(table, `${this.label(key)}[${index}]`));
  }

  section(key: string): Section {
    const value = this.read(key);
    if (value === undefined) return new Section({}, this.label(key));
    if (!isRecord(value)) throw new ConfigError(`[${this.label(key)}] must be a table`);
    return new Section(value, this.label(key));
  }

  string(key: string, fallback?: string): string {
    const value = this.read(key);
    if (value === undefined) {
      if (fallback === undefined) throw new ConfigError(`${this.label(key)} is required`);
      return fallback;
    }
    if (typeof value !== 'string') throw new ConfigError(`${this.label(key)} must be a string`);
    return value;
  }

  boolean(key: string, fallback: boolean): boolean {
    const value = this.read(key);
    if (value === undefined) return fallback;
    if (typeof value !== 'boolean') throw new ConfigError(`${this.label(key)} must be true or false`);
    return value;
  }

  integer(key: string, fallback: number, min: number, max: number): number {
    const value = this.read(key);
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      throw new ConfigError(`${this.label(key)} must be a whole number from ${min} to ${max}`);
    }
    return value;
  }

  /** A number, whole or not, or undefined when the key is absent. */
  optionalNumber(key: string, min: number, max: number): number | undefined {
    const value = this.read(key);
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
      throw new ConfigError(`${this.label(key)} must be a number from ${min} to ${max}`);
    }
    return value;
  }

  /** A table of lists of strings, such as [cli] senders; empty when absent. */
  stringLists(key: string): Record<string, string[]> {
    const value = this.read(key);
    if (value === undefined) return {};
    if (!isRecord(value)) throw new ConfigError(`${this.label(key)} must be a table of lists of strings`);
    const lists: Record<string, string[]> = {};
    for (const [name, items] of Object.entries(value)) {
      if (!Array.isArray(items) || !items.every((item) => typeof item === 'string')) {
        throw new ConfigError(`${this.label(key)}.${name} must be a list of strings`);
      }
      lists[name] = [...new Set(items.map((item: string) => item.trim()).filter((item) => item !== ''))];
    }
    return lists;
  }

  strings(key: string, fallback: string[]): string[] {
    const value = this.read(key);
    if (value === undefined) return fallback;
    if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
      throw new ConfigError(`${this.label(key)} must be a list of strings`);
    }
    return value.map((item: string) => item.trim()).filter((item) => item !== '');
  }

  finish(): void {
    const unknown = Object.keys(this.table).filter((key) => !this.used.has(key));
    if (unknown.length > 0) {
      const where = this.path === '' ? 'the config file' : `[${this.path}]`;
      throw new ConfigError(`Unknown setting in ${where}: ${unknown.join(', ')}`);
    }
  }

  private read(key: string): unknown {
    this.used.add(key);
    return this.table[key];
  }

  label(key: string): string {
    return this.path === '' ? key : `${this.path}.${key}`;
  }
}
