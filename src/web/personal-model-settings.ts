import {getAdapter} from '../harness/registry.js';
import { harnessCapabilities } from '../application/harness-capabilities.js';
import { digest } from '../assistant-chat/store.js';
import { FleetError } from '../application/errors.js';
import { settingsSnapshot, type Settings } from '../session/model-settings.js';
import type { WebServices } from './server.js';

type Saved = {harness: string; session: string; model?: string | null; effort?: string | null};

/** Personal edits are staged for restart. Never pass a change to the live adapter. */
export async function personalModelSettings(
  services: WebServices, id: string, scope: string, revision: string, saved: Saved,
): Promise<Settings> {
  const identity = [scope, id, revision];
  const profile=getAdapter(saved.harness).modelSettings?.profile;
  const unavailable = (error: NonNullable<Settings['error']>): Settings => ({
    ...settingsSnapshot(digest(identity), {fields: []}), error,
  });
  const control = await services.session(id).catch(() => undefined);
  const snapshot = await control?.describe().then(d => d.snapshot).catch(() => undefined);
  if (!control || !snapshot?.alive) return unavailable('offline');
  if (snapshot.runningHarness && snapshot.runningHarness !== saved.harness)
    return unavailable('restart_required');
  if (!profile || !control.configureModel) return unavailable('unsupported');
  let live: Settings;
  try {
    live = await control.configureModel();
  } catch (e) {
    return unavailable(e instanceof FleetError && e.code === 'capability_unavailable'
      ? 'unsupported' : 'discovery_failed');
  }
  if (live.error) return unavailable(live.error);
  if (!live.fields.some(field => field.options.length)) return unavailable('discovery_failed');
  const source = profile.normalize?.(live.fields,saved) ?? live.fields;
  if (!source.some(field => field.options.length)) return unavailable('discovery_failed');
  const currentModel = source.find(field => field.kind === 'model')?.value;
  const target = saved.model ?? currentModel;
  const pending = target && currentModel && target !== currentModel && !profile.matchesLaunch?.(currentModel,target);
  const fields = source.map(({kind, value, options}) => ({
    kind,
    value: saved[kind] ?? (kind === 'effort' && pending ? undefined : value),
    options: options.map(({value, label}) => ({value, ...(label ? {label} : {})})),
    scope: 'agent' as const,
    effect: profile.effect,
  }));
  const effort = fields.find(f => f.kind === 'effort');
  if (pending && effort) {
    // The adapter's effort list describes the running model only.
    const catalog = await harnessCapabilities({
      harnesses:[saved.harness], checkReadiness:false,
      codexModels:services.codexModels, claudeModels:services.claudeModels,
    });
    const harness = catalog.harnesses.find(h => h.harness === saved.harness && h.discovery?.state === 'known');
    const levels = harness?.models.find(m => m.id === target && m.available)?.efforts;
    effort.options = (levels ?? []).map(value => ({value}));
  }
  return {
    ...settingsSnapshot(digest([...identity,live.generation,live.revision]), {fields}),
    warning:live.warning,
  };
}
