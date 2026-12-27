import type { MemberPreview } from './add-member.js';

export interface MemberReview {
  roleId: string;
  preview: MemberPreview;
  guard(): void;
  assertReservation(): void;
}

// Only emitted after a matched pre-launch refusal and successful cleanup.
// Never expose an auth/config exception or private launch data in a receipt.
export class MemberNotStarted extends Error {
  readonly reason: 'check_expired' | 'check_failed';
  constructor(
    cause: unknown,
    readonly assertReservation: () => void,
  ) {
    super(
      cause instanceof MemberCheckExpired
        ? 'The 15-second check expired. No agent started. Refresh and retry.'
        : 'The member check failed. No agent started. Check access and current settings, then retry.',
    );
    this.reason = cause instanceof MemberCheckExpired ? 'check_expired' : 'check_failed';
  }
}
export class MemberCheckExpired extends Error {}
