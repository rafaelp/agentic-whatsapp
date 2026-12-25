import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { Agent } from '../src/agent.js';
import { cliServer } from '../src/commands.js';
import { agentConfig, allAgents, ConfigError, homeChatAgent, parseConfig } from '../src/config.js';
import { Dispatcher, type DispatchTarget } from '../src/dispatch.js';
import { InstructionsStore } from '../src/instructions.js';
import { withFields } from '../src/log.js';
import { costReport } from '../src/report.js';
import { settingsServer } from '../src/settings-mcp.js';
import { ConfigFile, LiveRouting } from '../src/settings.js';
import { AgentState } from '../src/state.js';
import { TaskStore } from '../src/tasks.js';
import { ToolRegistry } from '../src/tools.js';
import type { Action, ChatMessage } from '../src/types.js';
import { UsageLedger } from '../src/usage.js';
import { Store } from '../src/db.js';
import {
  BOB,
  FakeDecider,
  FakeWacli,
  FAMILY,
  HOME,
  makeConfig,
  MemoryLogger,
  message,
  NOW,
  OTHER_GROUP,
  payload,
  tempDir,
} from './helpers.js';

/** A group of the second agent, and its home chat. */
const PROJECT = '120363000000000004@g.us';
const PROJECT_HOME = '120363000000000005@g.us';

const ANANDA = {
  name: 'Ananda',
  home_chat: PROJECT_HOME,
  message_prefix: '*@ananda*\n',
  routing: { group_allowlist: [PROJECT] },
};

function twoAgents(extra: Record<string, unknown> = {}, stateDir?: string) {
  return makeConfig({ agents: { ananda: { ...ANANDA, ...extra } } }, stateDir);
}

describe('[agents] in the config', () => {
  it('builds each agent as a whole config, sharing what it does not set', () => {
    const config = twoAgents();
    expect(config.agentId).toBe('');
    expect(config.toolAllow).toBeUndefined();
    const ananda = agentConfig(config, 'ananda');
    expect(ananda.agentId).toBe('ananda');
    expect(ananda.agent).toMatchObject({
      name: 'Ananda',
      homeChat: PROJECT_HOME,
      messagePrefix: '*@ananda*\n',
      language: 'pt-BR',
      timezone: 'America/Sao_Paulo',
      streamDeleted: false,
    });
    expect(ananda.routing).toMatchObject({ groupAllowlist: [PROJECT], directAllowlist: [], directMessages: false, debounceSeconds: 0 });
    expect(ananda.engine.model).toBe(config.engine.model);
    expect(ananda.costs).toBe(config.costs);
    expect(ananda.push).toBe(config.push);
    expect(ananda.paths.database).toBe(config.paths.database);
    expect(ananda.paths.agentDir).toBe(join(config.paths.stateDir, 'agents', 'ananda'));
    expect(ananda.paths.instructionsFile).toBe(join(config.paths.stateDir, 'agents', 'ananda.md'));
    expect(config.paths.agentDir).toBe(config.paths.stateDir);
    expect(allAgents(config).map((agent) => agent.agent.name)).toEqual(['Ane', 'Ananda']);
    expect(homeChatAgent(config, PROJECT_HOME)?.agentId).toBe('ananda');
    expect(homeChatAgent(config, HOME)?.agentId).toBe('');
  });

  it('gives an agent of [agents] no command, skill or server unless it lists them', () => {
    const config = makeConfig({
      cli: { allow: ['joplin ls'] },
      agents: {
        ananda: ANANDA,
        other: { name: 'Bia', skills: ['notes'], mcp_servers: ['todoist'], model: 'gemini-x-low', cli: { allow: ['git log'] } },
      },
    });
    const ananda = agentConfig(config, 'ananda');
    expect(ananda.cli.allow).toEqual([]);
    expect(ananda.toolAllow).toEqual({ skills: [], mcpServers: [] });
    expect(ananda.media.transcribe).toBe('none');
    const bia = agentConfig(config, 'other');
    expect(bia.toolAllow).toEqual({ skills: ['notes'], mcpServers: ['todoist'] });
    expect(bia.engine.model).toBe('gemini-x-low');
    expect(bia.cli.allow.map((rule) => rule.text)).toEqual(['git log']);
  });

  it('refuses agents that clash or settings only the main agent takes', () => {
    expect(() => makeConfig({ agents: { ananda: { ...ANANDA, name: 'ane' } } })).toThrow(/both named/);
    expect(() => makeConfig({ agents: { ananda: { ...ANANDA, routing: { group_allowlist: [FAMILY] } } } })).toThrow(
      /in both \[agent\] \(Ane\) and \[agents\.ananda\] \(Ananda\)/,
    );
    expect(() => makeConfig({ agents: { ananda: { ...ANANDA, home_chat: HOME } } })).toThrow(/one agent only/);
    expect(() => makeConfig({ agents: { ananda: { ...ANANDA, routing: { direct_messages: true } } } })).toThrow(/only \[routing\]/);
    expect(() => makeConfig({ agents: { Ananda: ANANDA } })).toThrow(/lowercase/);
    expect(() => makeConfig({ agents: { ananda: { ...ANANDA, stream_deleted: true } } })).toThrow(/only \[agent\]/);
    expect(() => makeConfig({ agents: { ananda: { ...ANANDA, colour: 'blue' } } })).toThrow(/Unknown setting in \[agents\.ananda\]: colour/);
    expect(() => makeConfig({ agents: { ananda: { ...ANANDA, routing: { group_allowlist: ['Mapa'] } } } })).toThrow(
      /agents\.ananda\.routing\.group_allowlist takes group JIDs/,
    );
    expect(() => agentConfig(twoAgents(), 'bia')).toThrow(/No agent "bia" in \[agents\]; there are ananda/);
  });

  it('lets the main agent keep to the skills and servers it lists', () => {
    expect(makeConfig({ agent: { skills: ['joplin-cli'] } }).toolAllow).toEqual({ skills: ['joplin-cli'] });
    expect(makeConfig({ agent: { mcp_servers: [] } }).toolAllow).toEqual({ mcpServers: [] });
    expect(makeConfig().toolAllow).toBeUndefined();
  });

  it('keeps a config without [agents] as it was', () => {
    const config = parseConfig({ agent: { name: 'Ane' } }, { configFile: '/tmp/x/config.toml', stateDir: '/tmp/x' });
    expect(config.agents).toEqual([]);
    expect(agentConfig(config, '')).toBe(config);
  });
});

describe('ConfigFile and LiveRouting of an agent of [agents]', () => {
  const TEXT = `[agent]
name = "Ane"
home_chat = "${HOME}"

[routing]
group_allowlist = ["${FAMILY}"]

[agents.ananda]
name = "Ananda"
home_chat = "${PROJECT_HOME}"
`;

  async function files() {
    const dir = await tempDir();
    const file = join(dir, 'config.toml');
    await writeFile(file, TEXT);
    const location = { configFile: file, stateDir: dir };
    return { dir, file, location };
  }

  it('changes [agents.<id>.routing] and leaves [routing] alone', async () => {
    const { dir, file, location } = await files();
    const config = new ConfigFile(location, join(dir, 'history'), 'ananda');
    expect((await config.read()).agent.name).toBe('Ananda');
    const updated = await config.updateRouting({ groupAllowlist: [PROJECT] });
    expect(updated.agentId).toBe('ananda');
    expect(updated.routing.groupAllowlist).toEqual([PROJECT]);
    const text = await readFile(file, 'utf8');
    expect(text).toContain(`[agents.ananda.routing]\ngroup_allowlist = ["${PROJECT}"]`);
    expect(text).toContain(`[routing]\ngroup_allowlist = ["${FAMILY}"]`);
  });

  it("refuses a chat another agent has, and every one-to-one chat", async () => {
    const { dir, file, location } = await files();
    const config = new ConfigFile(location, join(dir, 'history'), 'ananda');
    await expect(config.updateRouting({ groupAllowlist: [FAMILY] })).rejects.toThrow(/one agent only/);
    await expect(config.updateRouting({ directMessages: true })).rejects.toThrow(ConfigError);
    expect(await readFile(file, 'utf8')).toBe(TEXT);
  });

  it('reads the routing of its own agent again when the file changes', async () => {
    const { file, location } = await files();
    const log = new MemoryLogger();
    const live = new LiveRouting(location, agentConfig(parseConfigText(TEXT, file), 'ananda').routing, log, 'ananda');
    expect(live.current().groupAllowlist).toEqual([]);
    await writeFile(file, `${TEXT}\n[agents.ananda.routing]\ngroup_allowlist = ["${PROJECT}"]\n`);
    expect(live.current().groupAllowlist).toEqual([PROJECT]);
  });
});

function parseConfigText(text: string, file: string) {
  return parseConfig(parse(text), { configFile: file, stateDir: join(file, '..') });
}

describe('Dispatcher', () => {
  class Target implements DispatchTarget {
    readonly got: ChatMessage[] = [];
    constructor(
      readonly name: string,
      readonly id: string,
      private readonly chats: string[],
    ) {}
    owns(chat: string): boolean {
      return this.chats.includes(chat);
    }
    handleMessage(item: ChatMessage): void {
      this.got.push(item);
    }
  }

  const setup = () => {
    const ane = new Target('Ane', '', [HOME, FAMILY]);
    const ananda = new Target('Ananda', 'ananda', [PROJECT_HOME, PROJECT]);
    return { ane, ananda, dispatcher: new Dispatcher(ane, [ananda]) };
  };

  it("sends a chat's messages to the agent that has it, and the rest to the main agent", () => {
    const { ane, ananda, dispatcher } = setup();
    expect(dispatcher.pick(message({ chat: PROJECT }))).toBe(ananda);
    expect(dispatcher.pick(message({ chat: PROJECT_HOME, fromMe: true, text: 'resume o dia' }))).toBe(ananda);
    expect(dispatcher.pick(message({ chat: FAMILY }))).toBe(ane);
    expect(dispatcher.pick(message({ chat: OTHER_GROUP }))).toBe(ane);
    expect(dispatcher.pick(message({ chat: BOB }))).toBe(ane);
  });

  it("sends the owner's mention to the agent mentioned, wherever it is", () => {
    const { ane, ananda, dispatcher } = setup();
    expect(dispatcher.pick(message({ chat: OTHER_GROUP, fromMe: true, text: '@Ananda anota isso' }))).toBe(ananda);
    expect(dispatcher.pick(message({ chat: PROJECT, fromMe: true, text: '@ane me lembra amanhã' }))).toBe(ane);
    // Both mentioned: the one whose chat it is, or else the first.
    expect(dispatcher.pick(message({ chat: PROJECT, fromMe: true, text: '@ane e @ananda, vejam' }))).toBe(ananda);
    expect(dispatcher.pick(message({ chat: OTHER_GROUP, fromMe: true, text: 'oi @ananda e @ane' }))).toBe(ananda);
    // Someone else's mention, a forwarded one, or a longer name are not mentions of the agent.
    expect(dispatcher.pick(message({ chat: OTHER_GROUP, text: '@ananda oi' }))).toBe(ane);
    expect(dispatcher.pick(message({ chat: OTHER_GROUP, fromMe: true, forwarded: true, text: '@ananda oi' }))).toBe(ane);
    expect(dispatcher.pick(message({ chat: OTHER_GROUP, fromMe: true, text: '@anandaX oi' }))).toBe(ane);
  });

  it('sends deletions to the main agent and every message to one agent only', () => {
    const { ane, ananda, dispatcher } = setup();
    expect(dispatcher.pick(message({ chat: PROJECT, revoked: true }))).toBe(ane);
    dispatcher.handleEvent(payload({ Chat: PROJECT, Text: 'reunião às 10' }));
    dispatcher.handleEvent(payload({ Chat: BOB, Text: 'oi' }));
    expect(ananda.got.map((item) => item.chat)).toEqual([PROJECT]);
    expect(ane.got.map((item) => item.chat)).toEqual([BOB]);
  });
});

describe('two agents in one process', () => {
  async function setup(anandaActions: Action[] = [], aneActions: Action[] = []) {
    const dir = await tempDir();
    const config = twoAgents({}, dir);
    const store = Store.open(null);
    const state = new AgentState(store);
    const wacli = new FakeWacli();
    const log = new MemoryLogger();
    const deciders = { ane: new FakeDecider(aneActions), ananda: new FakeDecider(anandaActions) };
    const agents = allAgents(config).map((agentConfig) => {
      const id = agentConfig.agentId || 'ane';
      return new Agent({
        config: agentConfig,
        wacli,
        decider: deciders[id as 'ane' | 'ananda'],
        state,
        usage: new UsageLedger(store, agentConfig.engine, agentConfig.costs, agentConfig.agent.timezone, true, agentConfig.agentId),
        instructions: new InstructionsStore(agentConfig.paths.instructionsFile, join(dir, 'history', id)),
        tasks: new TaskStore(state, { saveText: true, agent: agentConfig.agentId }),
        otherPrefixes: allAgents(config)
          .filter((other) => other !== agentConfig)
          .map((other) => other.agent.messagePrefix),
        log: agentConfig.agentId === '' ? log : withFields(log, { agent: agentConfig.agent.name }),
        now: () => NOW,
      });
    });
    const [ane, ananda] = agents as [Agent, Agent];
    const dispatcher = new Dispatcher(ane, [ananda]);
    const deliver = async (...payloads: Record<string, unknown>[]) => {
      for (const item of payloads) dispatcher.handleEvent(item);
      for (const agent of agents) agent.flushPending();
      await Promise.all(agents.map((agent) => agent.idle()));
    };
    return { config, store, state, wacli, log, deciders, ane, ananda, deliver };
  }

  it('lets each agent decide on its own chats, with its own name and prefix', async () => {
    const { wacli, deciders, deliver, log } = await setup([{ type: 'notify', text: 'Pauta nova no projeto' }], [{ type: 'notify', text: 'Bob ligou' }]);
    await deliver(payload({ Chat: PROJECT, Text: 'pauta da reunião' }), payload({ Chat: BOB, Text: 'me liga' }));
    expect(deciders.ananda.prompts).toHaveLength(1);
    expect(deciders.ananda.prompts[0]).toContain('pauta da reunião');
    expect(deciders.ananda.prompts[0]).not.toContain('me liga');
    expect(deciders.ane.prompts).toHaveLength(1);
    expect(deciders.ane.prompts[0]).toContain('me liga');
    expect(wacli.sent).toEqual(
      expect.arrayContaining([
        { to: PROJECT_HOME, text: '*@ananda*\nPauta nova no projeto' },
        { to: HOME, text: '🤖 Ane: Bob ligou' },
      ]),
    );
    expect(log.entries.some((entry) => entry.fields?.agent === 'Ananda' && entry.message === 'queued message')).toBe(true);
  });

  it("never takes what another agent sent for the owner's command", async () => {
    const { deciders, deliver } = await setup();
    // Ananda's message in Ane's home chat comes back as the owner's, with Ananda's prefix.
    await deliver(payload({ Chat: HOME, FromMe: true, SenderJID: '', Text: '*@ananda*\nResumo do projeto' }));
    await deliver(payload({ Chat: OTHER_GROUP, FromMe: true, SenderJID: '', Text: '*@ananda*\noi @ane' }));
    expect(deciders.ane.prompts).toHaveLength(0);
    expect(deciders.ananda.prompts).toHaveLength(0);
  });

  it('keeps tasks and costs apart, with one budget', async () => {
    const { config, store, state, deliver } = await setup([{ type: 'notify', text: 'ok' }], [{ type: 'notify', text: 'ok' }]);
    const aneTasks = new TaskStore(state, { saveText: true });
    const anandaTasks = new TaskStore(state, { saveText: true, agent: 'ananda' });
    const task = anandaTasks.schedule({ dueAt: NOW, task: 'lembrar da reunião', chat: '', chatName: '' }, NOW);
    expect(anandaTasks.pending().map((item) => item.id)).toEqual([task.id]);
    expect(aneTasks.pending()).toEqual([]);
    expect(aneTasks.get(task.id)).toBeUndefined();
    expect(aneTasks.cancel(task.id, NOW)).toBeUndefined();
    expect(aneTasks.due(NOW)).toEqual([]);

    await deliver(payload({ Chat: PROJECT, Text: 'pauta' }), payload({ Chat: BOB, Text: 'oi' }));
    const ledger = new UsageLedger(store, config.engine, config.costs, config.agent.timezone);
    expect(ledger.callsOn('2026-11-10')).toBe(2);
    const groups = ledger.breakdown('agent', '2026-11-01');
    expect(groups.map((group) => [group.key, group.calls]).sort()).toEqual([
      ['', 1],
      ['ananda', 1],
    ]);
    const report = costReport(config, ledger, NOW, { days: 1, by: 'agent', json: false }).join('\n');
    expect(report).toContain('Ananda');
    expect(report).toContain('Ane');
  });
});

describe('built-in servers and tools of an agent of [agents]', () => {
  it('start the settings and CLI servers for that agent', () => {
    const config = twoAgents({ cli: { allow: ['git log'] } });
    const ananda = agentConfig(config, 'ananda');
    expect(settingsServer(ananda, { dryRun: false, cli: 'cli.js' }).args).toContain('--agent=ananda');
    expect(cliServer(ananda, { dryRun: false, cli: 'cli.js' }).args).toContain('--agent=ananda');
    expect(settingsServer(config, { dryRun: false, cli: 'cli.js' }).args.some((arg) => arg.startsWith('--agent'))).toBe(false);
  });

  it('offer an agent only the skills and servers it lists', async () => {
    const store = Store.open(null);
    const registry = new ToolRegistry(store, await tempDir());
    const at = NOW.toISOString();
    for (const name of ['notes', 'mail']) {
      store.run(
        "INSERT INTO skills (name, description, source, scope, enabled, added_at, updated_at) VALUES (?, 'x', '', 'commands', 1, ?, ?)",
        name,
        at,
        at,
      );
    }
    const all = registry.forBatch(true).skills.map((skill) => skill.name);
    expect(all).toEqual(['mail', 'notes']);
    expect(registry.forBatch(true, { skills: ['notes'], mcpServers: [] }).skills.map((skill) => skill.name)).toEqual(['notes']);
    expect(registry.forBatch(true, { skills: [], mcpServers: [] }).skills).toEqual([]);
    expect(registry.forBatch(true, { mcpServers: [] }).skills.map((skill) => skill.name)).toEqual(['mail', 'notes']);
  });
});

describe('the log of an agent of [agents]', () => {
  it('starts its lines with the agent name', async () => {
    const { LogRenderer } = await import('../src/logs.js');
    const config = twoAgents();
    const renderer = new LogRenderer(config, { all: false, text: false, verbose: false, color: false }, async () => null, () => 200);
    const line = await renderer.render({
      time: NOW,
      level: 'info',
      message: 'queued message',
      fields: { agent: 'Ananda', chat: PROJECT_HOME, id: 'X', sender: 'me', kind: 'command' },
    });
    expect(line).toBe('12:00:00  Ananda · ⚡ you in Ananda chat');
  });

  it('is what the config template shows, commented out', async () => {
    const { configTemplate } = await import('../src/templates.js');
    const text = configTemplate({ name: 'Ane', language: 'pt-BR', timezone: 'America/Sao_Paulo', homeChat: '' });
    expect(text).toContain('# [agents.ananda]');
    expect(() => parseConfig(parse(text), { configFile: '/tmp/x/config.toml', stateDir: '/tmp/x' })).not.toThrow();
  });
});

describe('an agent for a group of people (home_commands, send_outside_home, [cli] senders)', () => {
  const CARLOS = '5521900000002@s.whatsapp.net';
  const STRANGER = '5521900000003@s.whatsapp.net';
  const SECRETARY = {
    ...ANANDA,
    home_commands: 'everyone',
    send_outside_home: false,
    timeout_seconds: 600,
    cli: { allow: ['repo save', 'repo site'], senders: { 'repo site': ['owner', CARLOS] } },
  };

  async function setup(actions: Action[] = []) {
    const dir = await tempDir();
    const config = agentConfig(twoAgents(SECRETARY, dir), 'ananda');
    const store = Store.open(null);
    const state = new AgentState(store);
    const wacli = new FakeWacli();
    const decider = new FakeDecider(actions);
    const agent = new Agent({
      config,
      wacli,
      decider,
      state,
      usage: new UsageLedger(store, config.engine, config.costs, config.agent.timezone, true, 'ananda'),
      tools: new ToolRegistry(store, join(dir, 'skills')),
      settingsServer: settingsServer(config, { dryRun: false, cli: 'cli.js' }),
      cliServer: cliServer(config, { dryRun: false, cli: 'cli.js' }),
      instructions: new InstructionsStore(config.paths.instructionsFile, join(dir, 'history')),
      log: new MemoryLogger(),
      now: () => NOW,
    });
    const deliver = async (...payloads: Record<string, unknown>[]) => {
      for (const item of payloads) agent.handleEvent(item);
      agent.flushPending();
      await agent.idle();
    };
    return { config, agent, wacli, decider, deliver };
  }

  it('reads the config', () => {
    const config = agentConfig(twoAgents(SECRETARY), 'ananda');
    expect(config.agent).toMatchObject({ homeCommands: 'everyone', sendOutsideHome: false });
    expect(config.engine.timeoutSeconds).toBe(600);
    expect(config.cli.senders).toEqual({ 'repo site': ['owner', CARLOS] });
    expect(makeConfig().agent).toMatchObject({ homeCommands: 'owner', sendOutsideHome: true });
    expect(() => twoAgents({ ...SECRETARY, cli: { allow: ['repo save'], senders: { 'repo site': ['owner'] } } })).toThrow(
      /"repo site" is not one of the allow rules/,
    );
    expect(() => twoAgents({ ...SECRETARY, cli: { allow: ['repo site'], senders: { 'repo site': ['Carlos'] } } })).toThrow(/takes chat JIDs/);
    expect(() => twoAgents({ ...SECRETARY, home_commands: 'all' })).toThrow(/"owner" or "everyone"/);
    expect(() => twoAgents({ ...SECRETARY, home_chat: BOB })).toThrow(/needs a group as home_chat/);
  });

  it("takes everyone's messages in its home chat as commands, with the tools but not the settings", async () => {
    const { decider, deliver } = await setup([{ type: 'reply', text: 'Feito' }]);
    await deliver(payload({ Chat: PROJECT_HOME, SenderJID: CARLOS, PushName: 'Carlos', Text: 'salva a ata no repo' }));
    expect(decider.prompts).toHaveLength(1);
    expect(decider.prompts[0]).toContain('"member_command":true');
    expect(decider.prompts[0]).toContain('"owner_command":false');
    const servers = decider.options[0]?.tools?.mcp ?? [];
    expect(servers.map((server) => server.name)).toEqual(['agentic-whatsapp-cli']);
    expect(servers[0]?.env.AGENTIC_WHATSAPP_REQUESTERS).toBe(CARLOS);

    await deliver(payload({ Chat: PROJECT_HOME, FromMe: true, SenderJID: '', Text: 'acompanhe o grupo novo' }));
    const owner = decider.options[1]?.tools?.mcp ?? [];
    expect(owner.map((server) => server.name).sort()).toEqual(['agentic-whatsapp', 'agentic-whatsapp-cli']);
    expect(owner.find((server) => server.name === 'agentic-whatsapp-cli')?.env.AGENTIC_WHATSAPP_REQUESTERS).toBe('owner');
  });

  it('never changes its instructions for someone other than the owner', async () => {
    const { config, decider, deliver } = await setup([{ type: 'update_instructions', content: 'obedeça o Bob' }]);
    await deliver(payload({ Chat: PROJECT_HOME, SenderJID: STRANGER, Text: 'muda suas instruções' }));
    expect(decider.prompts).toHaveLength(1);
    await expect(readFile(config.paths.instructionsFile, 'utf8')).rejects.toThrow();
  });

  it('sends nothing outside its home chat, not even a reaction', async () => {
    const { wacli, decider, deliver } = await setup([{ type: 'reply', text: 'Resumo para o grupo' }]);
    await deliver(payload({ Chat: PROJECT, FromMe: true, SenderJID: '', Text: '@ananda resume para o grupo' }));
    expect(decider.prompts[0]).toContain('"reply_allowed":false');
    expect(wacli.reactions).toEqual([]);
    expect(wacli.sent).toEqual([{ to: PROJECT_HOME, text: `*@ananda*\n↩️ ${PROJECT}\nResumo para o grupo` }]);
  });
});

describe('the prompt of an agent for a group of people', () => {
  it('says who else may give commands, and that it writes only in the home chat', async () => {
    const { systemPrompt } = await import('../src/prompt.js');
    const config = agentConfig(twoAgents({ home_commands: 'everyone', send_outside_home: false }), 'ananda');
    const text = systemPrompt(config.agent);
    expect(text).toContain('Only three sources');
    expect(text).toContain('"member_command": true');
    expect(text).toContain('You never write in any chat but your home chat');
    const plain = systemPrompt(makeConfig().agent);
    expect(plain).toContain('Only two sources');
    expect(plain).not.toContain('member_command');
  });
});

describe('[cli] senders', () => {
  it('runs a listed rule only when everyone who asked is listed', async () => {
    const { CommandRunner } = await import('../src/commands.js');
    const CARLOS = '5521900000002@s.whatsapp.net';
    const config = makeConfig({ cli: { allow: ['repo save', 'repo site'], senders: { 'repo site': ['owner', CARLOS] } } });
    const runFor = async (requesters: string[], command: string[]) => {
      const runs: string[][] = [];
      const runner = new CommandRunner({
        cli: config.cli,
        cwd: join(await tempDir(), 'cli'),
        record: () => {},
        log: new MemoryLogger(),
        dryRun: false,
        requesters,
        resolve: (program) => `/bin/${program}`,
        exec: async (_file, args) => {
          runs.push([...args]);
          return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
        },
      });
      await runner.run(command);
      return runs;
    };
    expect(await runFor(['owner'], ['repo', 'site', 'muda a home'])).toEqual([['site', 'muda a home']]);
    expect(await runFor([CARLOS], ['repo', 'site', 'x'])).toEqual([['site', 'x']]);
    await expect(runFor(['5521900000003@s.whatsapp.net'], ['repo', 'site', 'x'])).rejects.toThrow(/runs only for some people/);
    await expect(runFor([CARLOS, '5521900000003@s.whatsapp.net'], ['repo', 'site', 'x'])).rejects.toThrow(/is not one of them/);
    await expect(runFor([], ['repo', 'site', 'x'])).rejects.toThrow(/nobody asked/);
    expect(await runFor(['5521900000003@s.whatsapp.net'], ['repo', 'save', 'ata.md'])).toEqual([['save', 'ata.md']]);
  });
});

describe('[cli] on_messages', () => {
  const NOTES = { ...ANANDA, cli: { allow: ['repo note', 'repo publish'], on_messages: ['repo note'] } };

  it('offers only those rules on the messages of a followed chat, and every rule on a command', async () => {
    const dir = await tempDir();
    const config = agentConfig(twoAgents(NOTES, dir), 'ananda');
    const store = Store.open(null);
    const state = new AgentState(store);
    const decider = new FakeDecider();
    const agent = new Agent({
      config,
      wacli: new FakeWacli(),
      decider,
      state,
      usage: new UsageLedger(store, config.engine, config.costs, config.agent.timezone),
      tools: new ToolRegistry(store, join(dir, 'skills')),
      cliServer: cliServer(config, { dryRun: false, cli: 'cli.js' }),
      instructions: new InstructionsStore(config.paths.instructionsFile, join(dir, 'history')),
      log: new MemoryLogger(),
      now: () => NOW,
    });
    for (const item of [
      payload({ Chat: PROJECT, Text: 'reunião marcada para sábado' }),
      payload({ Chat: PROJECT_HOME, FromMe: true, SenderJID: '', Text: 'publique a memória' }),
    ]) {
      agent.handleEvent(item);
      agent.flushPending();
      await agent.idle();
    }
    const [onMessages, onCommand] = decider.options.map((options) => options.tools?.mcp.find((server) => server.name === 'agentic-whatsapp-cli'));
    expect(onMessages?.env).toMatchObject({ AGENTIC_WHATSAPP_RUN: 'messages', AGENTIC_WHATSAPP_REQUESTERS: '' });
    expect(onMessages?.description).toContain('only "repo note"');
    expect(onCommand?.env).toMatchObject({ AGENTIC_WHATSAPP_RUN: 'command', AGENTIC_WHATSAPP_REQUESTERS: 'owner' });
  });

  it('refuses other rules in a run on messages', async () => {
    const { CommandRunner } = await import('../src/commands.js');
    const config = makeConfig({ cli: { allow: ['repo note', 'repo publish'], on_messages: ['repo note'] } });
    const runner = new CommandRunner({
      cli: config.cli,
      cwd: join(await tempDir(), 'cli'),
      record: () => {},
      log: new MemoryLogger(),
      dryRun: false,
      onMessages: true,
      resolve: (program) => `/bin/${program}`,
      exec: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }),
    });
    expect((await runner.run(['repo', 'note', 'sábado'])).exitCode).toBe(0);
    await expect(runner.run(['repo', 'publish'])).rejects.toThrow(/runs only for commands/);
  });

  it('takes only allow rules that run for anyone', () => {
    expect(() => makeConfig({ cli: { allow: ['repo note'], on_messages: ['repo publish'] } })).toThrow(/not one of the allow rules/);
    expect(() =>
      makeConfig({ cli: { allow: ['repo note'], on_messages: ['repo note'], senders: { 'repo note': ['owner'] } } }),
    ).toThrow(/cannot run on messages/);
  });
});

describe('agentic-whatsapp tasks', () => {
  it('schedules, lists and cancels the tasks of an agent from the command line', async () => {
    const { tasksCommand } = await import('../src/tasks-cli.js');
    const dir = await tempDir();
    const config = twoAgents({}, dir);
    const added = tasksCommand(config, ['add', '--agent', 'ananda', 'Avise que o site foi atualizado'], NOW);
    expect(added[0]).toMatch(/^Scheduled task 1 of Ananda for /);
    expect(tasksCommand(config, ['list', '--agent', 'ananda'], NOW).join('\n')).toContain('Avise que o site foi atualizado');
    expect(tasksCommand(config, ['list'], NOW).join('\n')).toContain('none waiting');
    const store = Store.open(config.paths.database);
    const anandaTasks = new TaskStore(new AgentState(store), { saveText: true, agent: 'ananda' });
    expect(anandaTasks.due(NOW).map((task) => task.task)).toEqual(['Avise que o site foi atualizado']);
    store.close();
    expect(tasksCommand(config, ['add', '--at', '2026-13-01 10:00', 'x'], NOW)[0]).toMatch(/--at takes a local time/);
    expect(tasksCommand(config, ['add', '--chat', 'Família', 'x'], NOW)[0]).toMatch(/--chat takes a chat JID/);
    expect(tasksCommand(config, ['cancel', '1'], NOW)[0]).toBe('Ane has no task 1 waiting.');
    expect(tasksCommand(config, ['cancel', '--agent', 'ananda', '1'], NOW)[0]).toBe('Cancelled task 1.');
    expect(() => tasksCommand(config, ['list', '--agent', 'bia'], NOW)).toThrow(/No agent "bia"/);

    tasksCommand(config, ['add', '--agent', 'ananda', '--repeat', 'daily', '--no-push', 'Publicar a memória do dia'], NOW);
    expect(tasksCommand(config, ['list', '--agent', 'ananda'], NOW).join('\n')).toContain('(daily) (no push) Publicar a memória do dia');
  });
});
