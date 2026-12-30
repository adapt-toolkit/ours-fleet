/**
 * Status kind registry. The envelope is fixed and the kind list is open: a client that does not know a kind renders
 * the generic card. A new kind ships with its renderer, fallback, push template and publish validation together.
 */
export interface StatusKindSpec {
  /** Agents publish it through `status.publish`; otherwise it is projected from an existing Fleet record. */
  readonly publishable: boolean;
  /** The Owner can answer it in the feed or session. */
  readonly answerable: boolean;
  /** Push title template; `<Agent>`, `<Mission>` and `<title>` are filled by the producer. */
  readonly push: string;
}

export const STATUS_KINDS: Readonly<Record<string, StatusKindSpec>> = Object.freeze({
  update: { publishable: true, answerable: false, push: '<Agent>: <title>' },
  secret: { publishable: true, answerable: true, push: '<Agent> requests a secret: <title>' },
  question: { publishable: true, answerable: true, push: '<Agent> asks: <title>' },
  alert: { publishable: true, answerable: false, push: '<Agent> needs attention: <title>' },
  progress: { publishable: false, answerable: false, push: '<Agent> · <Mission> progress: <title>' },
  review: { publishable: false, answerable: false, push: '<Mission> ready for review: <title>' },
  permission: { publishable: false, answerable: true, push: '<Agent> needs permission: <title>' },
});

export const PUBLISHABLE_STATUS_KINDS = Object.freeze(Object.keys(STATUS_KINDS).filter(kind => STATUS_KINDS[kind]!.publishable));

export function statusKind(kind: string): StatusKindSpec | undefined {
  return Object.prototype.hasOwnProperty.call(STATUS_KINDS, kind) ? STATUS_KINDS[kind] : undefined;
}
