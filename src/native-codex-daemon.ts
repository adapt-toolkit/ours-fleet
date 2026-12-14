export type CodexDaemonGrant = { grant: string; codexSocket?: string; codexHome?: string };
export type CodexDaemonRun = (command: string, args: string[], options: { env: NodeJS.ProcessEnv; timeout: number; signal: AbortSignal; killSignal: 'SIGKILL'; maxBuffer: number }) => Promise<unknown>;
export type CodexDaemonOptions = { authorization: () => CodexDaemonGrant | undefined; home: string; platform?: NodeJS.Platform; now?: () => number; run?: CodexDaemonRun; log?: (line: string) => void };

/** API scaffolding: existing behavior performs no daemon recovery. */
export class CodexDaemonRecovery {
  constructor(_options: CodexDaemonOptions) {}
  async start(_signal?: AbortSignal): Promise<boolean> { return false; }
  async recover(_error: unknown, _signal?: AbortSignal): Promise<boolean> { return false; }
  connected(): void {}
}
