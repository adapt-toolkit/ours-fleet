import { assistantAddress } from './agent-contact.js';
import { canonicalAddress } from '../ours-address.js';
import { digest } from '../assistant-chat/store.js';
import { ownerTelegramChannel } from '../web/telegram-routes.js';
import { telegramOwnerSource } from './assistant-telegram-source.js';

interface Inbound {
  turn?: WeakRef<readonly string[]>;
  sender: string;
  recipient: string;
  wireId: string;
  routeVersion: string;
}
export interface TelegramDelivery {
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
  private readonly received = new Map<string, Inbound>();
  constructor(
    private readonly selected: typeof ownerTelegramChannel = ownerTelegramChannel,
    private readonly lookup?: Parameters<typeof telegramOwnerSource>[2],
    private readonly assistant: () => string | undefined = assistantAddress,
  ) {}
  accept(result: unknown, recipient: string, turn?: readonly string[]) {
    const owner = this.selected();
    if (!owner?.revision || canonicalAddress(recipient) !== this.assistant()) return;
    const rows = (result as { messages?: unknown[] })?.messages;
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      const m = row as {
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
      this.received.set(m.wire_id, {
        // ACP and Codex allocate one promptIds array per active turn. Compare object
        // identity, never user-controlled prompt strings or elapsed wall time.
        turn: turn?.length ? new WeakRef(turn) : undefined,
        sender: m.from.address,
        recipient,
        wireId: m.wire_id,
        routeVersion: digest(owner),
      });
      if (this.received.size > 512) this.received.delete(this.received.keys().next().value!);
    }
  }
  async resolve(wireId: string, recipient: string): Promise<TelegramDelivery | undefined> {
    const row = this.received.get(wireId);
    if (!row || row.recipient !== recipient) return;
    const current = () => {
      const owner = this.selected();
      return this.received.get(wireId) === row && !!owner && row.routeVersion === digest(owner);
    };
    if (!current()) return;
    const proof = await telegramOwnerSource(row, this.selected, this.lookup, this.assistant);
    if (!proof || proof.routeVersion !== row.routeVersion || !current()) return;
    const sourceId = 'tg1_' + proof.key;
    const id = proof.edited ? 'tg1_' + proof.deliveryKey : sourceId;
    return {
      id, sourceId,
      edited: proof.edited,
      updateId: proof.updateId,
      routeVersion: row.routeVersion,
      current,
      inTurn: (turn) => !!turn?.length && row.turn?.deref() === turn && current(),
    };
  }
}
