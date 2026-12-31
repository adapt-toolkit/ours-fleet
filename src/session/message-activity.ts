import type { PromptOrigin } from './types.js';
import { canonicalAddress, OURS_ADDRESS } from '../ours-address.js';
export type MessageSource = 'peer' | 'telegram' | 'messages';

// Each session allocates a unique prompt array per turn. Never persist the
// source or infer it from the prompt, the monitor, or a previous turn.
export class TurnMessages {
  private static readonly personal = new WeakSet<readonly string[]>();
  static promptIds(members: readonly {promptId:string; origin?:PromptOrigin}[]) {
    const ids = members.map(member => member.promptId);
    if (ids.length && members.every(({origin}) =>
      origin?.kind === 'owner-admin-console' && origin.personalApp === true))
      this.personal.add(ids);
    return ids;
  }
  static invalidateChannel(turn: readonly string[]) {
    this.personal.delete(turn);
  }
  static inboxDelivery(turn: readonly string[], payload: unknown) {
    const rows = (payload as {messages?:unknown[]})?.messages;
    if (!Array.isArray(rows) || rows.some(row => (row as {direction?:string})?.direction !== 'out'))
      this.invalidateChannel(turn);
  }
  private readonly active = new WeakMap<readonly string[], MessageSource>();
  constructor(private readonly changed: () => void) {}
  accept(turn: readonly string[], source: MessageSource) {
    if (!turn.length) return;
    const prior = this.active.get(turn);
    const next = prior && prior !== source ? 'messages' : source;
    if (next === prior) return;
    this.active.set(turn, next);
    this.changed();
  }
  // The host allocates a different array for each turn. Recheck its
  // identity at delivery, including after any concurrent inbox read.
  appResultChannel(turn?: { promptIds: readonly string[]; cancellationSource?: string }) {
    if (!turn || turn.cancellationSource || !TurnMessages.personal.has(turn.promptIds) ||
        this.active.has(turn.promptIds)) return;
    return turn.promptIds;
  }
  snapshot(turn?: readonly string[]) {
    const source = turn && this.active.get(turn);
    return source ? { messageSource: source } : {};
  }
}

export async function messageSource(
  payload: unknown,
  recipient: string,
  peer: (sender: string) => boolean,
  telegram: (wireId: string) => Promise<boolean>,
): Promise<MessageSource | undefined> {
  const rows = (payload as { messages?: unknown[] })?.messages;
  if (!Array.isArray(rows) || !OURS_ADDRESS.test(recipient)) return;
  let source: MessageSource | undefined;
  const peers = new Map<string, boolean>();
  const wires: string[] = [];
  for (const raw of rows) {
    const row = raw as { direction?: string; from?: { address?: string }; wire_id?: string };
    if (row?.direction !== 'in') continue;
    const address = row.from?.address,
      wire = row.wire_id;
    if (
      typeof address !== 'string' ||
      !OURS_ADDRESS.test(address) ||
      typeof wire !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(wire)
    )
      return 'messages';
    const sender = canonicalAddress(address);
    if (sender === canonicalAddress(recipient)) return 'messages';
    if (!peers.has(sender)) {
      if (peers.size >= 8) return 'messages';
      peers.set(sender, peer(sender));
    }
    if (peers.get(sender)) {
      if (wires.length) return 'messages';
      source = 'peer';
    } else {
      if (source === 'peer' || wires.length >= 4) return 'messages';
      wires.push(wire);
    }
  }
  if (!wires.length) return source;
  try {
    return (await Promise.all(wires.map(telegram))).every(Boolean) ? 'telegram' : 'messages';
  } catch {
    return 'messages';
  }
}
