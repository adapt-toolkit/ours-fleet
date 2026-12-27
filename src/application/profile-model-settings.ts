import { getAdapter } from '../harness/registry.js';
import {SessionCatalog} from './session-catalog.js';
import { digest } from '../assistant-chat/store.js';
import { FleetError } from './errors.js';
import { settingsSnapshot, type Settings } from '../session/model-settings.js';
import type { AgentContext } from './agent-profile.js';

// A missing control permits editing the stored profile. Authorization and
// stale-target errors must reach the caller even when no session is available.
export function checkProfileAccess(error: unknown): undefined {
  if (
    error instanceof FleetError &&
    ['unauthorized', 'forbidden', 'stale_state'].includes(error.code)
  )
    throw error;
  return undefined;
}

type Saved = { harness: string; session: string; model?: string | null; effort?: string | null };

/** Model and effort configure the next launch. Permission is a session-only field. */
export async function personalModelSettings(
  context: AgentContext,
  scope: string,
  revision: string,
  saved: Saved,
  bindMode?: (apply: (value: string) => Promise<Settings>) => void,
): Promise<Settings> {
  const { services, id, guard, inspect } = context;
  const identity = [scope, id, revision];
  const profile = getAdapter(saved.harness).modelSettings?.profile;
  const unavailable = (error: NonNullable<Settings['error']>): Settings => ({
    ...settingsSnapshot(digest(identity), { fields: [] }),
    error,
  });
  if (!profile) return unavailable('unsupported');
  const { snapshot, model: readLive } = await inspect();
  guard();
  const profileState = !snapshot?.alive
    ? 'offline'
    : snapshot.runningHarness && snapshot.runningHarness !== saved.harness
      ? 'restart_required'
      : undefined;
  let live: Settings | undefined;
  if (!profileState) {
    try {
      live = await readLive();
    } catch (e) {
      guard();
      checkProfileAccess(e);
      return unavailable(
        e instanceof FleetError && e.code === 'capability_unavailable'
          ? 'unsupported'
          : 'discovery_failed',
      );
    }
    guard();
    if (live.error) return unavailable(live.error);
    if (!live.fields.some((field) => field.options.length)) return unavailable('discovery_failed');
  }

  const permission = id !== 'Assistant' && live?.fields.find(f => f.kind === 'permission' && f.scope === 'session');
  if (permission && live) {
    const {generation, revision} = live;
    bindMode?.(async value => {
      guard();
      const result = await readLive({kind:'permission', value, generation, revision});
      guard();
      if (!result.error && (result.generation !== generation ||
          result.fields.find(f => f.kind === 'permission')?.value !== value))
        return {...result, error:'unconfirmed'};
      return result;
    });
  }

  // Account choices apply to the next start even if the current session is
  // stopped or running another harness. Installation checks belong to launch.
  const report = await new SessionCatalog(services).describe({
    harnesses: [saved.harness],
    checkReadiness: false,
  });
  guard();
  const account = report.harnesses[0];
  const known =
    account?.discovery?.state === 'known' && account.models.some((model) => model.available);
  const available = known ? account.models.filter((model) => model.available) : [];
  const byId = new Map(available.map((model) => [model.id, model]));
  const model = saved.model ?? undefined;
  const effort = saved.effort ?? undefined;
  const active = live?.fields.find((field) => field.kind === 'model');
  const choices = active
    ? known && profile.choices
      ? profile.choices(active.options, available)
      : active.options
    : available.map(({ id, label }) => ({ value: id, label }));
  const options = choices
    .filter((option) => !known || byId.has(option.value))
    .map(({ value, label }) => ({
      value,
      ...(label ? { label } : {}),
      ...(known && value !== model && effort && !byId.get(value)?.efforts?.includes(effort)
        ? { resetEffort: true }
        : {}),
    }));
  const levels = model ? byId.get(model)?.efforts : undefined;
  const current =
    active?.value === model && model
      ? live?.fields.find((field) => field.kind === 'effort')
      : undefined;
  const efforts = current
    ? current.options
        .filter((option) => !known || levels?.includes(option.value))
        .map(({ value }) => ({ value }))
    : (levels ?? []).map((value) => ({ value }));
  const common = { scope: 'agent' as const, effect: profile.effect };
  return {
    ...settingsSnapshot(
      digest([
        ...identity,
        profileState,
        snapshot?.runningHarness,
        live?.generation,
        live?.revision,
      ]),
      {
        fields: [
          { ...common, kind: 'model', value: model, options },
          { ...common, kind: 'effort', value: effort, options: efforts },
          ...(permission ? [permission] : []),
        ],
      },
    ),
    profileState,
    warning: !model
      ? 'choose_model'
      : known && !byId.has(model)
        ? 'saved_unavailable'
        : live?.warning,
    ...(!known ? { error: 'account_unavailable' as const } : {}),
  };
}
