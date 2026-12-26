import {getAdapter} from '../harness/registry.js';
import { harnessCapabilities } from '../application/harness-capabilities.js';
import { digest } from '../assistant-chat/store.js';
import { FleetError } from '../application/errors.js';
import { settingsSnapshot, type Settings } from '../session/model-settings.js';
import type { WebServices } from './server.js';

type Saved = {harness: string; session: string; model?: string | null; effort?: string | null};

/** A profile edit configures the next launch. Never send a change to the running session. */
export async function personalModelSettings(
  services: WebServices, id: string, scope: string, revision: string, saved: Saved,
): Promise<Settings> {
  const identity = [scope, id, revision];
  const profile = getAdapter(saved.harness).modelSettings?.profile;
  const unavailable = (error: NonNullable<Settings['error']>): Settings => ({
    ...settingsSnapshot(digest(identity), {fields: []}), error,
  });
  if (!profile) return unavailable('unsupported');
  const control = await services.session(id).catch(() => undefined);
  const snapshot = await control?.describe().then(d => d.snapshot).catch(() => undefined);
  const profileState = !snapshot?.alive ? 'offline'
    : snapshot.runningHarness && snapshot.runningHarness !== saved.harness ? 'restart_required'
    : undefined;
  let live: Settings | undefined;
  if (!profileState) {
    if (!control?.configureModel) return unavailable('unsupported');
    try {
      live = await control.configureModel();
    } catch (e) {
      return unavailable(e instanceof FleetError && e.code === 'capability_unavailable'
        ? 'unsupported' : 'discovery_failed');
    }
    if (live.error) return unavailable(live.error);
    if (!live.fields.some(field => field.options.length)) return unavailable('discovery_failed');
  }

  // Account choices apply to the next start even if the current session is
  // stopped or running another harness. Installation checks belong to launch.
  const report = await harnessCapabilities({
    harnesses:[saved.harness], checkReadiness:false,
    codexModels:services.codexModels, claudeModels:services.claudeModels,
  });
  const account = report.harnesses[0];
  const known = account?.discovery?.state === 'known' && account.models.some(model => model.available);
  const available = known ? account.models.filter(model => model.available) : [];
  const byId = new Map(available.map(model => [model.id, model]));
  const model = saved.model ?? undefined;
  const effort = saved.effort ?? undefined;
  const active = live?.fields.find(field => field.kind === 'model');
  const choices = active ? (known && profile.choices ? profile.choices(active.options, available) : active.options)
    : available.map(({id, label}) => ({value:id, label}));
  const options = choices.filter(option => !known || byId.has(option.value)).map(({value, label}) => ({
    value, ...(label ? {label} : {}),
    ...(known && value !== model && effort && !byId.get(value)?.efforts?.includes(effort) ? {resetEffort:true} : {}),
  }));
  const levels = model ? byId.get(model)?.efforts : undefined;
  const current = active?.value === model && model ? live?.fields.find(field => field.kind === 'effort') : undefined;
  const efforts = current
    ? current.options.filter(option => !known || levels?.includes(option.value)).map(({value})=>({value}))
    : (levels ?? []).map(value=>({value}));
  const common = {scope:'agent' as const, effect:profile.effect};
  return {
    ...settingsSnapshot(digest([...identity,profileState,snapshot?.runningHarness,live?.generation,live?.revision]), {
      fields: [
        {...common,kind:'model',value:model,options},
        {...common,kind:'effort',value:effort,options:efforts},
      ],
    }),
    profileState,
    warning: !model ? 'choose_model' : known && !byId.has(model) ? 'saved_unavailable' : live?.warning,
    ...(!known ? {error:'account_unavailable' as const} : {}),
  };
}
