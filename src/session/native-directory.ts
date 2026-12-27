import { createHash } from 'node:crypto';
import { join } from 'node:path';

/** Legacy registrations lack a generation. Keep the exact existing transcript
 * and bridge addresses for both layouts. Desktop history uses a distinct key. */
export function transcriptDirectory(root: string, key: string) {
  return join(root, 'native-conversations', createHash('sha256').update(key).digest('hex'));
}
export function participantDirectory(
  root: string,
  row: { cid?: string; generation?: string },
  grant: string,
) {
  return transcriptDirectory(
    root,
    row.generation ? `${row.cid}:${grant}:${row.generation}` : `${row.cid}:${grant}`,
  );
}
