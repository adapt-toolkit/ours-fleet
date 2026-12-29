/** The three access modes an owner chooses from, in every client. Adapters translate them to their own settings. */
export type PermissionMode = 'ask' | 'auto' | 'allow';
export const accessLabels: readonly (readonly [PermissionMode, string])[] =
  [['ask', 'Ask before changes'], ['auto', 'Auto'], ['allow', 'Allow']];
