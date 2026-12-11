import type { ChatMessage } from './types.js';
import { mentionPattern } from './router.js';
import { fromWebhookPayload } from './whatsapp.js';

/** What the Dispatcher needs of an agent: the Agent class, or a fake in tests. */
export interface DispatchTarget {
  /** The name the owner mentions: "@name". */
  readonly name: string;
  /** '' for the main agent. */
  readonly id: string;
  /** True when the agent's settings name this chat. */
  owns(chat: string): boolean;
  handleMessage(message: ChatMessage): void;
}

/**
 * Sends every message from WhatsApp to exactly one agent, which records it and decides what to
 * do, so a message is never handled twice:
 *
 * - a deletion: the main agent, which keeps the stream of deleted messages
 * - the owner's own message mentioning an agent ("@ananda"): that agent; mentioning several,
 *   the one whose chat it is, or else the first one mentioned. A forwarded message carries
 *   someone else's words, so its mentions do not count.
 * - otherwise, the agent whose chat it is: its home chat, or a chat it follows or replies in
 * - anything else: the main agent
 *
 * What an agent sends comes back as the owner's message, with its prefix. It goes to whichever
 * agent the rules above pick, and every agent knows the others' prefixes, so it skips it.
 */
export class Dispatcher {
  constructor(
    private readonly main: DispatchTarget,
    private readonly others: readonly DispatchTarget[],
  ) {}

  handleEvent(payload: unknown): void {
    const message = fromWebhookPayload(payload);
    if (message !== null) this.pick(message).handleMessage(message);
  }

  /** The agent that handles this message. */
  pick(message: ChatMessage): DispatchTarget {
    if (message.revoked) return this.main;
    const agents = [this.main, ...this.others];
    // The agent whose settings name the chat; none for a chat that is only the main agent's by default.
    const named = agents.find((agent) => agent !== this.main && agent.owns(message.chat)) ?? (this.main.owns(message.chat) ? this.main : undefined);
    const owner = named ?? this.main;
    if (message.fromMe && !message.forwarded) {
      const text = message.text.normalize('NFC');
      const mentioned = agents
        .map((agent) => ({ agent, at: mentionIndex(text, agent.name) }))
        .filter((entry) => entry.at >= 0)
        .sort((a, b) => a.at - b.at)
        .map((entry) => entry.agent);
      if (mentioned.length > 0) return named !== undefined && mentioned.includes(named) ? named : (mentioned[0] as DispatchTarget);
    }
    return owner;
  }

  /** Every agent, the main one first. */
  get agents(): DispatchTarget[] {
    return [this.main, ...this.others];
  }
}

/** Where "@name" first appears as a mention, or -1. */
function mentionIndex(text: string, name: string): number {
  return text.search(mentionPattern(name));
}
