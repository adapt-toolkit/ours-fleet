import type { MemberPreview } from './add-member.js';

// Use the same public projection for additions, initial seats and the final
// comparison against the real temporary spawn. Never expose the resolved role.
export function memberSettings(
  role: import('../config.js').ResolvedRole,
): Omit<MemberPreview, 'previewHash'> {
  const { harness, session, model, model_chain, effort } = role;
  return {
    harness,
    session,
    model: model_chain?.[0] ?? model ?? null,
    fallbacks: model_chain?.slice(1) ?? [],
    effort: effort ?? null,
  };
}

export interface MemberReview {
  roleId: string;
  preview: MemberPreview & { permissions?: import('../config.js').CommonPermissions };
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
