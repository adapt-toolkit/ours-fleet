import { directWords } from './owner-source.js';
import { canonicalAddress } from '../ours-address.js';
import { digest } from '../assistant-chat/store.js';
import { ownerTelegramChannel } from '../web/telegram-routes.js';
import { telegramOwnerSource } from './assistant-telegram-source.js';

interface Inbound {
  deliveryId?: string;
  proposalSource?: string;
  proposal?: string[];
  proposalAt?: number;
  direct: string[];
  acknowledged?: boolean;
  turn?: WeakRef<readonly string[]>;
  sender: string;
  recipient: string;
  wireId: string;
  routeVersion: string;
}
export interface TelegramDelivery {
  proposalOrigin?: { source: string; at: number };
  proposal?: string[];
  direct?: string[];
  acknowledged?: () => boolean;
  id: string;
  sourceId: string;
  edited: boolean;
  updateId: number;
  routeVersion: string;
  current: () => boolean;
  inTurn?: (turn: readonly string[] | undefined) => boolean;
}
/** Host-only receipts for this authenticated Assistant generation. Retain neither bodies nor files. */
export class TelegramDeliveries {
  private pendingQuestion?: { at: number; words: string[]; channel: string; source?: string };
  private readonly received = new Map<string, Inbound>();
  constructor(
    private readonly selected: typeof ownerTelegramChannel = ownerTelegramChannel,
    private readonly lookup?: Parameters<typeof telegramOwnerSource>[2],
  ) {}
  accept(result: unknown, recipient: string, turn?: readonly string[]) {
    const owner = this.selected();
    if (!owner?.revision || !/^Assistant@[a-fA-F0-9]{64}$/.test(recipient)) return;
    const rows = (result as { messages?: unknown[] })?.messages;
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      const m = row as {
        text?: unknown;
        occurred_at_ms?: unknown;
        message_kind?: string;
        direction?: string;
        wire_id?: string;
        from?: { address?: string };
      };
      if (
        m?.direction !== 'in' ||
        m.message_kind !== 'text' ||
        typeof m.from?.address !== 'string' ||
        canonicalAddress(m.from.address) !== canonicalAddress(owner.address) ||
        typeof m.wire_id !== 'string' ||
        !/^[a-f0-9]{64}$/i.test(m.wire_id)
      )
        continue;
      const question = this.pendingQuestion;
      this.pendingQuestion = undefined;
      // Reading an old inbox item after asking does not make it an answer.
      const sent = m.occurred_at_ms,
        now = Date.now();
      const answered =
        question &&
        question.channel === digest(owner) &&
        typeof sent === 'number' &&
        Number.isSafeInteger(sent) &&
        sent >= question.at &&
        sent <= now &&
        now - question.at < 30 * 60_000;
      this.received.set(m.wire_id, {
        ...(answered
          ? { proposal: question.words, proposalAt: question.at, proposalSource: question.source }
          : {}),
        // ACP and Codex allocate one promptIds array per active turn. Compare object
        // identity, never user-controlled prompt strings or elapsed wall time.
        turn: turn?.length ? new WeakRef(turn) : undefined,
        sender: m.from.address,
        direct: directWords(m.text),
        recipient,
        wireId: m.wire_id,
        routeVersion: digest(owner),
      });
      if (this.received.size > 512) this.received.delete(this.received.keys().next().value!);
    }
  }
  acknowledge(turn: readonly string[], contact: string, question?: string[]) {
    const channel = this.selected();
    if (!channel?.revision || canonicalAddress(channel.address) !== canonicalAddress(contact))
      return;
    const sources = new Set<string>();
    for (const entry of this.received.values()) {
      if (entry.turn?.deref() !== turn || entry.routeVersion !== digest(channel)) continue;
      entry.acknowledged = true;
      if (entry.deliveryId) sources.add(entry.deliveryId);
    }
    const source = sources.size === 1 ? [...sources][0] : undefined;
    this.pendingQuestion = question
      ? { at: Date.now(), words: question, channel: digest(channel), source }
      : undefined;
  }
  async resolve(wireId: string, recipient: string): Promise<TelegramDelivery | undefined> {
    const row = this.received.get(wireId);
    if (!row || row.recipient !== recipient) return;
    const current = () => {
      const owner = this.selected();
      return this.received.get(wireId) === row && !!owner && row.routeVersion === digest(owner);
    };
    if (!current()) return;
    const proof = await telegramOwnerSource(row, this.selected, this.lookup);
    if (!proof || proof.routeVersion !== row.routeVersion || !current()) return;
    const sourceId = 'tg1_' + proof.key;
    const id = proof.edited ? 'tg1_' + proof.deliveryKey : sourceId;
    row.deliveryId = id;
    const proposal = () => {
      const age = Date.now() - (row.proposalAt ?? NaN);
      return age >= 0 && age < 30 * 60_000 ? row.proposal : undefined;
    };
    return {
      id,
      get proposalOrigin() {
        return proposal() && row.proposalSource && row.proposalAt !== undefined
          ? { source: row.proposalSource, at: row.proposalAt }
          : undefined;
      },
      sourceId,
      direct: row.direct,
      get proposal() {
        return proposal();
      },
      acknowledged: () => !!row.acknowledged,
      edited: proof.edited,
      updateId: proof.updateId,
      routeVersion: row.routeVersion,
      current,
      inTurn: (turn) => !!turn?.length && row.turn?.deref() === turn && current(),
    };
  }
}
