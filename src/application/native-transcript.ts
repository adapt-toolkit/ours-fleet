export type TranscriptMessage = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  at?: string;
  truncated?: true;
};
export type CatalogueTranscript = { messages: TranscriptMessage[]; truncated?: true };

/** Callers yield newest first, after applying native visibility rules. Read at
 * most one more visible message to distinguish a full page from a partial one. */
export function transcriptPage(
  newestFirst: Iterable<TranscriptMessage>,
  limit: number,
): CatalogueTranscript {
  const messages: TranscriptMessage[] = [];
  let remaining = 128 * 1024;
  let truncated = false;
  for (const item of newestFirst) {
    if (remaining <= 0 || messages.length >= limit) {
      truncated = true;
      break;
    }
    const { id, role, at } = item;
    let text = item.text.slice(0, Math.min(remaining, 32 * 1024));
    if (text.length < item.text.length && /[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
    remaining -= text.length;
    const clipped = item.truncated || text.length < item.text.length;
    if (clipped) truncated = true;
    messages.push({
      id,
      role,
      text,
      ...(at ? { at } : {}),
      ...(clipped ? { truncated: true as const } : {}),
    });
  }
  return { messages: messages.reverse(), ...(truncated ? { truncated: true } : {}) };
}
