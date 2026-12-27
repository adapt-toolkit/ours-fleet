import { FleetError } from '../application/errors.js';
import type { WebAuth } from './auth.js';

/** Check the original browser grant, without extending it or charging a second mutation. */
export function sessionAuthority(
  auth: WebAuth,
  session: ReturnType<WebAuth['authenticate']>,
  allowed: () => boolean = () => true,
  command = true,
) {
  function guard() {
    if (!auth.sessionValid(session)) {
      if (!command) throw new FleetError('unauthorized', 'Session has expired.');
      throw new FleetError('unauthorized', 'Session expired. The command was not submitted.', {
        details: { submitted: false },
      });
    }
    if (!allowed())
      throw new FleetError(
        'forbidden',
        'Use the personal conversation',
        command ? { details: { submitted: false } } : undefined,
      );
  }
  return {
    guard,
    // Losing view rights after dispatch cannot undo a command already issued.
    checkResponse(submitted = true) {
      try {
        guard();
      } catch (error) {
        if (!submitted || !(error instanceof FleetError)) throw error;
        throw new FleetError(
          error.code,
          'Request submitted. Check its result before trying again.',
          {
            retryable: false,
            details: { submitted: true },
          },
        );
      }
    },
  };
}
