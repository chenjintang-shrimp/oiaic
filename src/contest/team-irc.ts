/**
 * In-memory Team IRC hub for ICPC mode.
 *
 * Provides per-team ordered message streams, automatic `@handle` mention
 * extraction, `AsyncEventHub` wakeup bridging (so `@mentions` wake a waiting
 * teammate immediately), and automatic HID lease contention notifications.
 */
import type { HarnessObserver } from "../events.js";
import type { AsyncEventHub } from "./async-events.js";
import type { HidLeaseManager } from "./hid-lease.js";

export type TeamIrcMessageKind = "chat" | "hid_request" | "system";

export interface TeamIrcMessage {
  teamId: string;
  seq: number;
  from: string;
  text: string;
  mentions: string[];
  kind: TeamIrcMessageKind;
  sentAt: number;
}

export type TeamIrcListener = (message: TeamIrcMessage) => void;

const MENTION_REGEX = /(?:^|[\s([{"'「])@([A-Za-z0-9._-]{1,64})/g;

export function extractIrcMentions(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(MENTION_REGEX)) {
    if (match[1]) found.add(match[1]);
  }
  return [...found];
}

export interface TeamIrcHubOptions {
  /** Maximum messages retained per team channel (default 500). */
  maxMessagesPerTeam?: number;
  observe?: HarnessObserver;
}

interface TeamChannel {
  seq: number;
  messages: TeamIrcMessage[];
  listeners: Set<TeamIrcListener>;
}

export class TeamIrcHub {
  private readonly maxMessagesPerTeam: number;
  private readonly observe?: HarnessObserver;
  private channels = new Map<string, TeamChannel>();

  constructor(options: TeamIrcHubOptions = {}) {
    this.maxMessagesPerTeam = Math.max(1, options.maxMessagesPerTeam ?? 500);
    this.observe = options.observe;
  }

  private getOrCreate(teamId: string): TeamChannel {
    const id = teamId.trim();
    if (!id) throw new Error("teamId is required");
    let ch = this.channels.get(id);
    if (!ch) {
      ch = { seq: 0, messages: [], listeners: new Set() };
      this.channels.set(id, ch);
    }
    return ch;
  }

  post(
    teamId: string,
    from: string,
    text: string,
    options: { mentions?: string[]; kind?: TeamIrcMessageKind } = {},
  ): TeamIrcMessage {
    const sender = from.trim();
    const body = text.trim();
    if (!sender) throw new Error("IRC sender is required");
    if (!body) throw new Error("IRC message text must be non-empty");

    const ch = this.getOrCreate(teamId);
    const mentionSet = new Set<string>(extractIrcMentions(body));
    for (const m of options.mentions ?? []) {
      const cleaned = m.trim().replace(/^@+/, "");
      if (cleaned) mentionSet.add(cleaned);
    }

    const msg: TeamIrcMessage = {
      teamId: teamId.trim(),
      seq: ++ch.seq,
      from: sender,
      text: body,
      mentions: [...mentionSet],
      kind: options.kind ?? "chat",
      sentAt: Date.now(),
    };

    ch.messages.push(msg);
    if (ch.messages.length > this.maxMessagesPerTeam) {
      ch.messages.shift();
    }

    this.observe?.({
      type: "team.irc",
      teamId: msg.teamId,
      seq: msg.seq,
      from: msg.from,
      text: msg.text,
      mentions: msg.mentions,
      kind: msg.kind,
      at: msg.sentAt,
    });

    for (const listener of ch.listeners) {
      try {
        listener(msg);
      } catch (err) {
        console.error("[team-irc] listener threw:", err);
      }
    }
    return msg;
  }

  history(
    teamId: string,
    options: { sinceSeq?: number; limit?: number } = {},
  ): TeamIrcMessage[] {
    const ch = this.channels.get(teamId.trim());
    if (!ch) return [];
    let out = ch.messages;
    if (options.sinceSeq !== undefined && Number.isFinite(options.sinceSeq)) {
      out = out.filter((m) => m.seq > options.sinceSeq!);
    }
    if (options.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0) {
      out = out.slice(-options.limit);
    }
    return out.map((m) => ({ ...m, mentions: [...m.mentions] }));
  }

  subscribe(teamId: string, listener: TeamIrcListener): () => void {
    const ch = this.getOrCreate(teamId);
    ch.listeners.add(listener);
    return () => ch.listeners.delete(listener);
  }

  /**
   * Bridge a team's IRC channel into one seat's `AsyncEventHub`.
   * By default, messages from other teammates that mention `@contestantId`
   * (or `@all`) are pushed immediately to wake `wait`. Set `wakeOnAll: true`
   * to forward all teammate IRC traffic.
   */
  bindSeatHub(
    teamId: string,
    contestantId: string,
    hub: AsyncEventHub,
    options: { wakeOnAll?: boolean } = {},
  ): () => void {
    const selfId = contestantId.trim();
    const selfLower = selfId.toLowerCase();
    return this.subscribe(teamId, (msg) => {
      if (msg.from === selfId) return;
      const mentioned = msg.mentions.some((m) => {
        const lower = m.toLowerCase();
        return lower === selfLower || lower === "all";
      });
      if (!options.wakeOnAll && !mentioned) return;
      hub.emit({
        kind: "irc",
        teamId: msg.teamId,
        seq: msg.seq,
        from: msg.from,
        text: msg.text,
        mentions: [...msg.mentions],
        messageKind: msg.kind,
        sentAt: msg.sentAt,
      });
    });
  }

  /**
   * Automatically post an `@holderId` IRC notification whenever another
   * teammate's `acquire` attempt is blocked by the current HID lease holder.
   */
  bindHidLeaseContention(teamId: string, lease: HidLeaseManager): () => void {
    return lease.onContested((ev) => {
      const reasonSuffix = ev.reason ? ` (${ev.reason})` : "";
      this.post(
        teamId,
        ev.requesterId,
        `@${ev.holderId} requested HID control${reasonSuffix}`,
        { mentions: [ev.holderId], kind: "hid_request" },
      );
    });
  }
}
