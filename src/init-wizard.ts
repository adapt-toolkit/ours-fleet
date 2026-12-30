import { createInterface } from 'node:readline';
import { agentName } from './application/agent-name.js';
import {
  chmodSync, closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readFileSync, readdirSync, renameSync, rmSync, statSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import type { ReadStream, WriteStream } from 'node:tty';
import { replaceFileAtomically, withFileLock } from './atomic-file.js';
import { loadConfig, splitRootFor, type CommonPermissions } from './config.js';
import { packagedPresetRoot } from './preset-bootstrap.js';
import { packagedModelCatalog, type PackagedModel } from './application/model-catalog.js';
import { parse as parseYaml } from 'yaml';
import { listTemplates } from './rooms-tasks/templates.js';

export type Subscription = 'codex' | 'claude';
export type WorkKind = 'development' | 'review' | 'coordination';
export type AssignmentStrategy = 'one-model' | 'per-job';

/** The exact harness, model and effort chosen for one purpose; `effort: null` only for a model without effort. */
export interface PurposeChoice {
  harness: 'codex' | 'claude-code';
  session: 'acp';
  model: string;
  effort: string | null;
}

import { setupPermissions } from './application/permission-choices.js';
export { setupPermissions };

export interface InitAnswers {
  assistantPermissions?: CommonPermissions;
  /** The name chosen for the personal agent. There is no default: its role ID `Assistant` is never shown instead. */
  assistantName: string;
  subscriptions: Subscription[];
  assignmentStrategy: AssignmentStrategy;
  models: Partial<Record<WorkKind, PurposeChoice>> & { coordination: PurposeChoice };
}

export interface Choice<T> { label: string; value: T }

export interface InitPrompter {
  confirm(message: string, detail: string): Promise<boolean | undefined>;
  multiSelect<T>(message: string, choices: Choice<T>[]): Promise<T[] | undefined>;
  select<T>(message: string, choices: Choice<T>[], initial?: number): Promise<T | undefined>;
  /** One line of text; `check` throws the reason an entry cannot be used. */
  text(message: string, check: (value: string) => string): Promise<string | undefined>;
  note(message: string): void;
}

export interface GeneratedSetup { files: Map<string, string>; answers: InitAnswers }

export interface InitPublishResult {
  configPath: string;
  splitRoot: string;
  recoveryPath: string;
  replacedExisting: boolean;
  manifestExisted: boolean;
  rootExisted: boolean;
}

export interface InitExecutionDeps {
  hostSetup(): Promise<void>;
  publish(configuration: string, setup: GeneratedSetup): Promise<InitPublishResult>;
  generate?(answers: InitAnswers): GeneratedSetup;
  preflight?(configuration: string): InitPathState;
}

const WORK_KINDS: WorkKind[] = ['development', 'review', 'coordination'];
const ROLE_WORK: Record<string, WorkKind> = {
  Developer: 'development', Engineer: 'development', Critic: 'review',
  LocalCoordinator: 'coordination', Coordinator: 'coordination', Assistant: 'coordination',
};
/** The three editable purpose Brains setup creates, by kind of work. */
export const PURPOSE_BRAINS: Record<WorkKind, { id: string; label: string }> = {
  development: { id: 'development', label: 'Development' },
  review: { id: 'critic', label: 'Critic' },
  coordination: { id: 'coordination', label: 'Coordination' },
};
/** Short names offered for the personal agent; the App offers the same ones. Any other name can be entered. */
export const NAME_SUGGESTIONS = ['Max', 'Brian', 'Sam', 'Leo', 'Mia', 'Assistant'];
// Legacy --settings files chose one reasoning level for every purpose.
const LEGACY_REASONING: Record<string, string> = { quick: 'low', balanced: 'medium', thorough: 'high' };

const labelOf = (choice: Pick<PurposeChoice, 'harness' | 'model'>): string =>
  packagedModelCatalog().find(model => model.harness === choice.harness && model.model === choice.model)?.label ?? choice.model;

const hasExactKeys = (value: Record<string, unknown>, keys: string[]): boolean =>
  Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Read and validate the complete public InitAnswers JSON shape without side effects. */
export function readInitSettings(path: string): InitAnswers {
  let value: unknown;
  try { value = JSON.parse(readFileSync(resolve(path), 'utf8')); }
  catch (error) { throw new Error(`cannot read valid Fleet init settings ${path}: ${(error as Error).message}`, { cause: error }); }
  if (!isObject(value)) throw new Error('Fleet init settings must be a JSON object');
  const legacy = hasExactKeys(value, ['assistantName', 'subscriptions', 'assignmentStrategy', 'models', 'reasoning']);
  if (!legacy && !hasExactKeys(value, ['assistantName', 'subscriptions', 'assignmentStrategy', 'models']))
    throw new Error('Fleet init settings must contain exactly assistantName, subscriptions, assignmentStrategy, and models');
  const models = value.models;
  if (!isObject(models) || !hasExactKeys(models, WORK_KINDS))
    throw new Error('Fleet init settings models must contain exactly development, review, and coordination');
  const chosen = {} as Record<WorkKind, PurposeChoice>;
  for (const work of WORK_KINDS) {
    const model = models[work];
    if (legacy) {
      // The earlier shape: catalog entries plus one reasoning level; each purpose gets that exact effort.
      if (!isObject(model) || !hasExactKeys(model, ['harness', 'session', 'model', 'efforts']))
        throw new Error(`Fleet init settings ${work} model must contain exactly harness, session, model, and efforts`);
      const effort = LEGACY_REASONING[String(value.reasoning)];
      if (!effort) throw new Error(`unsupported reasoning preference: ${String(value.reasoning)}`);
      chosen[work] = { harness: model.harness as PurposeChoice['harness'], session: model.session as 'acp',
        model: model.model as string, effort };
    } else {
      if (!isObject(model) || !hasExactKeys(model, ['harness', 'session', 'model', 'effort']))
        throw new Error(`Fleet init settings ${work} model must contain exactly harness, session, model, and effort`);
      chosen[work] = model as unknown as PurposeChoice;
    }
  }
  const answers: InitAnswers = {
    assistantName: value.assistantName as string,
    subscriptions: value.subscriptions as Subscription[],
    assignmentStrategy: value.assignmentStrategy as AssignmentStrategy,
    models: chosen,
  };
  // Generation is the single semantic/catalog validator for wizard and file input.
  generateSetup(answers);
  return answers;
}

const subscriptionFor = (model: Pick<PurposeChoice, 'harness'>): Subscription =>
  model.harness === 'codex' ? 'codex' : 'claude';

export async function askInitQuestions(
  prompter: InitPrompter, configuration: string,
): Promise<InitAnswers | undefined> {
  const configPath = resolve(configuration);
  const splitRoot = splitRootFor(configPath);
  const confirmed = await prompter.confirm(
    'Add missing default Fleet configuration while preserving existing files. Continue?',
    `It will add missing defaults under ${configPath} and ${splitRoot}; existing configuration and templates remain byte-identical. Explicit default adoption is a separate migration. Identities and project files are not changed. Host service setup may also be updated after you finish the questions.`,
  );
  if (!confirmed) return undefined;

  const suggested = await prompter.select<string>('What would you like to call your personal agent?',
    [...NAME_SUGGESTIONS.map(name => ({ label: name, value: name })), { label: 'Another name…', value: '' }]);
  if (suggested === undefined) return undefined;
  const assistantName = suggested || await prompter.text('Name of your personal agent:', agentName);
  if (assistantName === undefined) return undefined;

  const subscriptions = await prompter.multiSelect<Subscription>(
    'Which supported subscriptions do you have?',
    [{ label: 'Codex', value: 'codex' }, { label: 'Claude', value: 'claude' }],
  );
  if (!subscriptions) return undefined;
  if (subscriptions.length === 0) throw new Error('Select at least one subscription.');

  const available = packagedModelCatalog().filter(model => subscriptions.includes(subscriptionFor(model)));
  if (!available.length) throw new Error('None of the selected subscriptions has a supported model.');
  prompter.note([
    'These are exact supported catalog IDs, not recommendations or entitlement claims.',
    'After setup, run ours-fleet doctor for local Codex availability. Claude entitlement is validated when a role launches.',
  ].join(' '));
  const assignmentStrategy = await prompter.select<AssignmentStrategy>(
    'How should models be assigned?',
    [
      { label: 'One model for every job — ordinary setup', value: 'one-model' },
      { label: 'Different models by job — specialized setup', value: 'per-job' },
    ], 0,
  );
  if (!assignmentStrategy) return undefined;
  const choices = available.map(model => ({
    label: `${model.label} (${subscriptionFor(model) === 'codex' ? 'Codex' : 'Claude'}) — ${model.model}; supported catalog ID, not a recommendation`,
    value: model,
  }));
  const askEffort = async (purpose: string, model: PackagedModel): Promise<string | null | undefined> => {
    if (!model.efforts.length) {
      prompter.note(`${model.label} has no effort setting; the ${purpose} Brain sets none.`);
      return null;
    }
    const initial = Math.max(0, model.efforts.indexOf('medium'));
    return prompter.select(`Which effort should the ${purpose} Brain use with ${model.label}?`,
      model.efforts.map(effort => ({ label: effort, value: effort })), initial);
  };
  const selected = {} as Record<WorkKind, PurposeChoice>;
  if (assignmentStrategy === 'one-model') {
    const model = await prompter.select('Which model should handle every job?', choices, 0);
    if (!model) return undefined;
    for (const work of WORK_KINDS) {
      const effort = await askEffort(PURPOSE_BRAINS[work].label, model);
      if (effort === undefined) return undefined;
      selected[work] = { harness: model.harness, session: model.session, model: model.model, effort };
    }
  } else {
    for (const work of WORK_KINDS) {
      const model = await prompter.select(
        `Which model should the ${PURPOSE_BRAINS[work].label} Brain use?`, choices, 0,
      );
      if (!model) return undefined;
      const effort = await askEffort(PURPOSE_BRAINS[work].label, model);
      if (effort === undefined) return undefined;
      selected[work] = { harness: model.harness, session: model.session, model: model.model, effort };
    }
  }
  const answers = { assistantName, subscriptions: [...subscriptions].sort(), assignmentStrategy, models: selected };
  const summary = formatSetupSummary(answers, configuration);
  const finalized = await prompter.confirm(
    'Create this default Fleet setup?',
    `${summary}\n\nNo changes have been made yet.`,
  );
  return finalized ? answers : undefined;
}

export function formatSetupSummary(answers: InitAnswers, configuration: string): string {
  const configPath = resolve(configuration);
  const splitRoot = splitRootFor(configPath);
  const configExists = existsSync(configPath);
  const rootExists = existsSync(splitRoot);
  const existing = configExists && rootExists ? 'both targets exist'
    : configExists ? 'only the manifest exists'
      : rootExists ? 'only the split configuration directory exists' : 'neither target exists';
  const friendly = (work: WorkKind) => {
    const choice = answers.models[work]!;
    return `${PURPOSE_BRAINS[work].label} Brain (${PURPOSE_BRAINS[work].id}): ${labelOf(choice)} (${
      subscriptionFor(choice) === 'codex' ? 'Codex' : 'Claude'}, ${choice.model}), effort ${choice.effort ?? 'none (model has no effort setting)'}`;
  };
  return [
    'Your default Fleet setup:',
    `  Manifest: ${configPath}`,
    `  Split configuration: ${splitRoot}`,
    `  Existing state: ${existing}`,
    `  Model assignment: ${answers.assignmentStrategy === 'one-model' ? 'one model for every job' : 'different models by job'}`,
    ...WORK_KINDS.filter(work => answers.models[work]).map(work => `  ${friendly(work)}`),
    '  Availability: catalog support is not a recommendation or entitlement claim',
    '  Entitlement check: run ours-fleet doctor for Codex; Claude is validated when a role launches',
    '  Automatic model fallback: none (no model_chain is generated)',
    '  One-agent work: one Developer',
    '  Reviewed pair: Developer + independent Critic',
    '  Team: LocalCoordinator + Developer + Critic',
    '  Gated engineering: Engineer (gate pipeline) + independent Critic',
    `  Personal agent: ${answers.assistantName}, Coordination Brain`,
    answers.models.development && answers.models.review
      ? '  Brains: three editable purpose Brains (development, critic, coordination); change them or add more in Settings > Brains'
      : '  Brains: personal agent only; choose mission models when you need a team',
    '',
    'After the final Yes, Fleet performs host service setup before publishing the complete configuration.',
    'A hard termination after that Yes can leave host integration or private stage/recovery evidence to inspect.',
  ].join('\n');
}

function preset(relative: string): string {
  return readFileSync(join(packagedPresetRoot(), 'fleet', relative), 'utf8');
}

/** The YAML of one purpose Brain holding exactly the chosen triple. */
export function purposeBrainYaml(work: WorkKind, choice: PurposeChoice): string {
  return [
    `# ${PURPOSE_BRAINS[work].label} Brain created by Fleet setup. Edit it in Settings > Brains.`,
    `harness: ${choice.harness}`,
    `session: ${choice.session}`,
    `model: ${choice.model}`,
    ...(choice.effort === null ? [] : [`effort: ${choice.effort}`]),
    '',
  ].join('\n');
}

/** Build the exact, deterministic default experience without writing to disk. */
export function generateSetup(answers: InitAnswers): GeneratedSetup {
  if (!['one-model', 'per-job'].includes(answers.assignmentStrategy))
    throw new Error(`unsupported model assignment strategy: ${String(answers.assignmentStrategy)}`);
  if (!Array.isArray(answers.subscriptions) || answers.subscriptions.length === 0
    || new Set(answers.subscriptions).size !== answers.subscriptions.length
    || answers.subscriptions.some(subscription => !['codex', 'claude'].includes(subscription)))
    throw new Error('subscriptions must be a non-empty unique selection of Codex and/or Claude');
  const supported = packagedModelCatalog();
  const files = new Map<string, string>();
  files.set('fleet.yaml', [
    'api_version: ours.network/fleet/v2',
    '',
    'defaults:',
    '  permissions: { approval: ask, filesystem: workspace }',
    '',
  ].join('\n'));
  if (!answers.models.coordination) throw new Error('Choose a model for the personal agent');
  if (!!answers.models.development !== !!answers.models.review)
    throw new Error('Choose both Developer and Critic models, or leave mission models for later');
  for (const work of WORK_KINDS) {
    const proposed = answers.models?.[work];
    if (!proposed) continue;
    if (!answers.subscriptions.includes(subscriptionFor(proposed)))
      throw new Error(`${work} uses a model outside the selected subscriptions`);
    const matches = supported.filter(model => model.harness === proposed.harness
      && model.session === proposed.session && model.model === proposed.model);
    if (matches.length !== 1) throw new Error(`${work} uses an unknown or ambiguous supported model`);
    const model = matches[0];
    // The chosen effort is kept exactly; nothing is substituted.
    if (model.efforts.length === 0) {
      if (proposed.effort !== null) throw new Error(`${model.label} has no effort setting; ${work} effort must be null`);
    } else if (typeof proposed.effort !== 'string' || !model.efforts.includes(proposed.effort)) {
      throw new Error(`${model.label} does not support effort '${String(proposed.effort)}' for ${work}; choose one of: ${model.efforts.join(', ')}`);
    }
    files.set(`brains/${PURPOSE_BRAINS[work].id}.yaml`, purposeBrainYaml(work, proposed));
  }
  if (answers.assignmentStrategy === 'one-model') {
    const tuples = new Set(Object.values(answers.models).map(model => {
      return `${model.harness}\0${model.session}\0${model.model}`;
    }));
    if (tuples.size !== 1)
      throw new Error('one-model assignment requires the same exact model for development, review, and coordination');
  }
  for (const role of ['Coordinator', 'LocalCoordinator', 'Developer', 'Engineer', 'Critic']) {
    files.set(`roles/${role}.yaml`, preset(`roles/${role}.yaml`));
    if (role === 'Coordinator') continue;
    files.set(`agent_templates/${role}.yaml`, [
      `role: { ref: ${role} }`,
      // First use configures only the personal Assistant, never future mission models.
      ...(answers.models.development && answers.models.review
        ? [`brain: { ref: ${PURPOSE_BRAINS[ROLE_WORK[role]].id} }`] : []),
      'coordinator: Assistant',
      // Temporary default while the product is being tested: prepared agents work without asking.
      'permissions: { approval: allow, filesystem: unrestricted }',
      'monitor: { mode: fleet, interrupt: after_tool }',
      '',
    ].join('\n'));
  }
  const access = setupPermissions(answers.assistantPermissions, answers.models.coordination.harness);
  let assistant = preset('agents/Assistant.yaml')
    .replace('brain: { ref: claude-default }', `brain: { ref: ${PURPOSE_BRAINS.coordination.id} }`);
  if (access) {
    if (!/^permissions: .*$/m.test(assistant)) throw new Error('Missing Assistant permission preset');
    assistant = assistant.replace(/^permissions: .*$/m, `permissions: { approval: ${access.approval}, filesystem: ${access.filesystem} }`);
  }
  // Only the display name of a new personal agent. An existing agent file is never rewritten.
  const name = agentName(answers.assistantName);
  if (name !== 'Assistant') assistant += `identity: ${JSON.stringify(name)}\n`;
  files.set('agents/Assistant.yaml', assistant);
  for (const name of ['single', 'pair', 'team', 'engineering']) {
    files.set(`room_templates/${name}.yaml`, preset(`room_templates/${name}.yaml`));
    files.set(`room_layouts/${name}.yaml`, preset(`room_layouts/${name}.yaml`));
  }
  return { files, answers };
}

/** Setup stopped because an existing purpose Brain holds other settings than the chosen ones. */
export class PurposeBrainConflictError extends Error {}
/** Only emitted after both original paths have been restored and verified. */
export class SetupRestoredError extends Error {}

/**
 * Setup preserves existing files. A purpose Brain that already exists with a different
 * harness, session, model or effort is never overwritten; setup stops and says so.
 */
export function purposeBrainConflicts(configuration: string, answers: InitAnswers): string[] {
  const brains = join(splitRootFor(resolve(configuration)), 'brains');
  return WORK_KINDS.flatMap(work => {
    const wanted = answers.models[work];
    if (!wanted) return [];
    const { id } = PURPOSE_BRAINS[work];
    const path = join(brains, `${id}.yaml`);
    if (!existsSync(path)) return [];
    let value: Record<string, unknown>;
    try { value = (parseYaml(readFileSync(path, 'utf8')) ?? {}) as Record<string, unknown>; }
    catch { return [`brains/${id}.yaml exists and cannot be read`]; }
    const same = value.harness === wanted.harness && (value.session ?? 'acp') === wanted.session
      && value.model === wanted.model && (value.effort ?? null) === wanted.effort;
    return same ? [] : [`brains/${id}.yaml already exists with different settings`];
  });
}

/** Run the mutation boundary only after the complete questionnaire is accepted. */
export async function executeInitWizard(
  prompter: InitPrompter,
  configuration: string,
  deps: InitExecutionDeps,
): Promise<InitPublishResult | undefined> {
  const answers = await askInitQuestions(prompter, configuration);
  if (!answers) return undefined;
  const result = await executeInitAnswers(answers, configuration, deps);
  // Only an interactive owner can opt in. Settings imports share the publish step, never this prompt.
  return result;
}

/** Execute already-collected answers through the same validation and mutation boundary. */
export async function executeInitAnswers(
  answers: InitAnswers, configuration: string, deps: InitExecutionDeps,
): Promise<InitPublishResult> {
  // Resolve every catalog/preset dependency before crossing the first mutation
  // boundary. Production owns this new map; the optional seam forces failures
  // deterministically in tests.
  const setup = (deps.generate ?? generateSetup)(answers);
  (deps.preflight ?? preflightInitPaths)(configuration);
  const conflicts = purposeBrainConflicts(configuration, answers);
  if (conflicts.length) throw new PurposeBrainConflictError(`Setup would not use the chosen models: ${conflicts.join('; ')}. `
    + 'Existing Brains are kept; change them in Settings > Brains or choose matching models.');
  try {
    await deps.hostSetup();
  } catch (error) {
    throw new Error([
      'Host setup failed before configuration publication began.',
      'Host integration or Fleet state directories may have changed; the configuration was not published.',
      (error as Error).message,
    ].join(' '), { cause: error });
  }
  try {
    return await deps.publish(configuration, setup);
  } catch (error) {
    throw new Error([
      'Host setup completed, but configuration publication failed.',
      'Host integration or Fleet state directories may have changed; inspect them and any private init stage/recovery evidence.',
      (error as Error).message,
    ].join(' '), { cause: error });
  }
}

function canonicalGeneratedSetup(setup: GeneratedSetup): GeneratedSetup {
  const expected = generateSetup(setup.answers).files;
  const actualPaths = [...setup.files.keys()].sort();
  const expectedPaths = [...expected.keys()].sort();
  if (JSON.stringify(actualPaths) !== JSON.stringify(expectedPaths))
    throw new Error('generated setup has an unexpected, missing, or unsafe file path');
  for (const path of expectedPaths) if (setup.files.get(path) !== expected.get(path))
    throw new Error(`generated setup content does not match the accepted answers: ${path}`);
  // Return the newly generated map, never the caller-owned map checked above.
  return { files: expected, answers: setup.answers };
}

function preserveExistingSetup(configPath: string, setup: GeneratedSetup): GeneratedSetup {
  const files = new Map(setup.files);
  if (existsSync(configPath)) files.set('fleet.yaml', readFileSync(configPath, 'utf8'));
  const root = splitRootFor(configPath);
  const visit = (directory: string, prefix = ''): void => {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory)) {
      const absolute = join(directory, entry); const relative = join(prefix, entry);
      const stat = lstatSync(absolute);
      if (stat.isDirectory()) visit(absolute, relative);
      else files.set(relative, readFileSync(absolute, 'utf8'));
    }
  };
  visit(root);
  return { files, answers: setup.answers };
}

export interface InitPathInspectionDeps {
  exists?(path: string): boolean;
  lstat?(path: string): Stats;
  stat?(path: string): Stats;
  uid?(): number | undefined;
  entries?(path: string): string[];
}

export interface InitPathState {
  configPath: string;
  splitRoot: string;
  parent: string;
  manifestExisted: boolean;
  rootExisted: boolean;
}

function pathDeps(overrides: InitPathInspectionDeps = {}) {
  return {
    exists: overrides.exists ?? existsSync,
    lstat: overrides.lstat ?? lstatSync,
    stat: overrides.stat ?? statSync,
    uid: overrides.uid ?? (() => process.getuid?.()),
    entries: overrides.entries ?? readdirSync,
  };
}

function assertOwnerPrivate(
  path: string, kind: 'file' | 'directory', overrides: InitPathInspectionDeps = {},
): void {
  const deps = pathDeps(overrides);
  const stat = deps.lstat(path);
  if (stat.isSymbolicLink() || (kind === 'file' ? !stat.isFile() : !stat.isDirectory()))
    throw new Error(`init refuses non-regular ${kind}: ${path}`);
}

function assertPrivateTree(path: string, overrides: InitPathInspectionDeps = {}): void {
  const deps = pathDeps(overrides);
  assertOwnerPrivate(path, 'directory', overrides);
  for (const entry of deps.entries(path)) {
    const child = join(path, entry);
    const stat = deps.lstat(child);
    if (stat.isDirectory()) assertPrivateTree(child, overrides);
    else assertOwnerPrivate(child, 'file', overrides);
  }
}

/** Read-only safety gate. Run once before host setup and again under the init lock. */
export function preflightInitPaths(
  configuration: string, overrides: InitPathInspectionDeps = {},
): InitPathState {
  const deps = pathDeps(overrides);
  const configPath = resolve(configuration);
  const splitRoot = splitRootFor(configPath);
  const parent = dirname(configPath);
  if (dirname(splitRoot) !== parent)
    throw new Error('manifest and configuration directory must share one parent');
  if (!deps.exists(parent)) throw new Error(`configuration parent does not exist: ${parent}`);
  const parentStat = deps.lstat(parent);
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink())
    throw new Error(`init requires a directory parent: ${parent}`);
  const manifestExisted = deps.exists(configPath);
  const rootExisted = deps.exists(splitRoot);
  if (manifestExisted) assertOwnerPrivate(configPath, 'file', overrides);
  if (rootExisted) assertPrivateTree(splitRoot, overrides);
  for (const target of [configPath, splitRoot]) {
    if (deps.exists(target) && deps.stat(target).dev !== parentStat.dev)
      throw new Error(`init requires same-filesystem publication: ${target}`);
  }
  return { configPath, splitRoot, parent, manifestExisted, rootExisted };
}

function fsyncPath(path: string): void {
  const fd = openSync(path, constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function writeStaged(stageManifest: string, setup: GeneratedSetup): void {
  const stageRoot = splitRootFor(stageManifest);
  for (const [relative, contents] of setup.files) {
    const target = relative === 'fleet.yaml' ? stageManifest : join(stageRoot, relative);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    chmodSync(dirname(target), 0o700);
    replaceFileAtomically(target, contents, 0o600);
    fsyncPath(target);
  }
  for (const kind of ['agents', 'agent_templates', 'roles', 'brains', 'room_templates', 'room_layouts'])
    fsyncPath(join(stageRoot, kind));
  fsyncPath(stageRoot);
  fsyncPath(dirname(stageManifest));
}

function validateStaged(stageManifest: string): void {
  const config = loadConfig(stageManifest, { yamlMode: 'strict' });
  const templates = listTemplates(config.roomTemplates ?? {});
  const names = new Set(templates.map(template => template.name));
  if (!['pair', 'single', 'team', 'engineering'].every(name => names.has(name)))
    throw new Error('generated setup did not resolve the default single, pair, team, and engineering experiences');
  for (const template of templates) for (const member of template.members)
    if (!config.agentTemplates?.[member.agent_template])
      throw new Error(`generated setup cannot resolve ${template.name} member ${member.agent_template}`);
  if (!config.roles.some(role => role.name === 'Assistant'))
    throw new Error('generated setup cannot resolve the default coordinator');
}

function inode(path: string): string {
  const stat = lstatSync(path);
  return `${stat.dev}:${stat.ino}`;
}

/** Replace the complete configuration under one lock, retaining a private recovery copy. */
export async function publishSetup(
  configuration: string, setup: GeneratedSetup,
  hooks: {
    beforeStage?(): void;
    beforeArtifact?(entry: 'stage' | 'recovery'): void;
    beforePublish?(entry: 'root' | 'manifest'): void;
  } = {},
): Promise<InitPublishResult> {
  // The setup object is exported for deterministic tests and orchestration. Treat
  // it as untrusted here: no caller-provided path reaches join()/write before the
  // complete path set and contents are regenerated from the accepted answers.
  let canonicalSetup = canonicalGeneratedSetup(setup);
  const initial = preflightInitPaths(configuration);
  const { configPath, splitRoot, parent } = initial;
  const stem = basename(splitRoot);
  return withFileLock(join(parent, `.${stem}.init.lock`), async () => {
    hooks.beforeStage?.();
    const locked = preflightInitPaths(configuration);
    const { manifestExisted, rootExisted } = locked;
    const originalRoot = rootExisted ? inode(splitRoot) : undefined;
    const originalManifest = manifestExisted ? inode(configPath) : undefined;
    canonicalSetup = preserveExistingSetup(configPath, canonicalSetup);

    const nonce = `${new Date().toISOString().replace(/[^0-9]/g, '')}-${process.pid}-${randomUUID()}`;
    const stagePath = join(parent, `.${stem}.init-stage-${nonce}`);
    const recoveryPath = join(parent, `.${stem}.init-recovery-${nonce}`);
    const stageManifest = join(stagePath, 'fleet.yaml');
    const stageRoot = splitRootFor(stageManifest);
    let createdStage = false;
    let createdRecovery = false;
    let publishedRoot: string | undefined;
    let publishedManifest: string | undefined;
    let backedRoot = false;
    let backedManifest = false;
    try {
      hooks.beforeArtifact?.('stage');
      mkdirSync(stagePath, { mode: 0o700 }); createdStage = true;
      hooks.beforeArtifact?.('recovery');
      mkdirSync(recoveryPath, { mode: 0o700 }); createdRecovery = true;
      writeStaged(stageManifest, canonicalSetup);
      assertPrivateTree(stagePath);
      validateStaged(stageManifest);
      replaceFileAtomically(join(recoveryPath, 'state.json'), `${JSON.stringify({
        version: 1, configPath, splitRoot,
        manifestExisted, rootExisted,
      }, null, 2)}\n`, 0o600);
      fsyncPath(join(recoveryPath, 'state.json'));
      if (existsSync(splitRoot)) { renameSync(splitRoot, join(recoveryPath, 'fleet')); backedRoot = true; }
      if (existsSync(configPath)) { renameSync(configPath, join(recoveryPath, 'fleet.yaml')); backedManifest = true; }
      fsyncPath(recoveryPath);
      fsyncPath(parent);
      const rootProof = inode(stageRoot);
      hooks.beforePublish?.('root');
      if (existsSync(splitRoot)) throw new Error(`refusing to overwrite unproven path during publication: ${splitRoot}`);
      if (inode(stageRoot) !== rootProof) throw new Error(`staged configuration changed before publication: ${stageRoot}`);
      renameSync(stageRoot, splitRoot); publishedRoot = rootProof;
      fsyncPath(parent);
      const manifestProof = inode(stageManifest);
      hooks.beforePublish?.('manifest');
      if (existsSync(configPath)) throw new Error(`refusing to overwrite unproven path during publication: ${configPath}`);
      if (inode(stageManifest) !== manifestProof) throw new Error(`staged manifest changed before publication: ${stageManifest}`);
      renameSync(stageManifest, configPath); publishedManifest = manifestProof;
      fsyncPath(parent);
      validateStaged(configPath);
      rmSync(stagePath, { recursive: true });
      fsyncPath(parent);
      return {
        configPath, splitRoot, recoveryPath,
        replacedExisting: manifestExisted || rootExisted,
        manifestExisted, rootExisted,
      };
    } catch (error) {
      const publicationStarted = backedRoot || backedManifest || publishedRoot || publishedManifest;
      if (!publicationStarted) {
        if (createdStage) try { rmSync(stagePath, { recursive: true }); } catch { /* retain evidence */ }
        if (createdRecovery) try { rmSync(recoveryPath, { recursive: true }); } catch { /* retain evidence */ }
        fsyncPath(parent);
        throw new Error(`init preparation failed before publication; no configuration was changed: ${(error as Error).message}`, { cause: error });
      }
      let rollbackError: unknown;
      try {
        if (publishedManifest && existsSync(configPath) && inode(configPath) === publishedManifest)
          rmSync(configPath);
        if (publishedRoot && existsSync(splitRoot) && inode(splitRoot) === publishedRoot)
          rmSync(splitRoot, { recursive: true });
        if (backedRoot) {
          if (existsSync(splitRoot)) throw new Error(`refusing to overwrite unproven path during rollback: ${splitRoot}`);
          renameSync(join(recoveryPath, 'fleet'), splitRoot);
        }
        if (backedManifest) {
          if (existsSync(configPath)) throw new Error(`refusing to overwrite unproven path during rollback: ${configPath}`);
          renameSync(join(recoveryPath, 'fleet.yaml'), configPath);
        }
        fsyncPath(parent);
        if ((existsSync(configPath) ? inode(configPath) : undefined) !== originalManifest ||
            (existsSync(splitRoot) ? inode(splitRoot) : undefined) !== originalRoot)
          throw new Error('could not verify the restored configuration paths');
      } catch (rollback) { rollbackError = rollback; }
      if (rollbackError)
        throw new Error(`init publication and rollback failed; recovery evidence retained at ${recoveryPath}; staging retained at ${stagePath}: ${(rollbackError as Error).message}`, { cause: error });
      throw new SetupRestoredError(`init publication failed; original configuration restored; recovery evidence retained at ${recoveryPath}; staging retained at ${stagePath}: ${(error as Error).message}`, { cause: error });
    }
  });
}

type Key = 'up' | 'down' | 'space' | 'enter' | 'escape' | 'yes' | 'no' | 'other';

export function decodeKey(chunk: Buffer | string): Key {
  const value = chunk.toString();
  if (value === '\u001b[A') return 'up';
  if (value === '\u001b[B') return 'down';
  if (value === ' ') return 'space';
  if (value === '\r' || value === '\n') return 'enter';
  if (value === '\u001b' || value === '\u0003' || value === '\u0004') return 'escape';
  if (/^y$/i.test(value)) return 'yes';
  if (/^n$/i.test(value)) return 'no';
  return 'other';
}

export interface MultiSelectState { cursor: number; selected: boolean[] }

export function updateMultiSelect(state: MultiSelectState, key: Key): MultiSelectState {
  if (key === 'up') return { ...state, cursor: (state.cursor - 1 + state.selected.length) % state.selected.length };
  if (key === 'down') return { ...state, cursor: (state.cursor + 1) % state.selected.length };
  if (key === 'space') {
    const selected = [...state.selected]; selected[state.cursor] = !selected[state.cursor];
    return { ...state, selected };
  }
  return state;
}

export class TerminalPrompter implements InitPrompter {
  private readonly notes: string[] = [];

  constructor(private readonly input: ReadStream, private readonly output: WriteStream) {}

  note(message: string): void { this.notes.push(message); this.output.write(`${message}\n`); }

  async confirm(message: string, detail: string): Promise<boolean | undefined> {
    this.output.write(`\n${message}\n${detail}\nPress Y to continue or N to cancel. [N]\n`);
    for (;;) {
      const key = await this.key();
      if (key === 'yes') return true;
      if (key === 'no' || key === 'enter' || key === 'escape') return undefined;
    }
  }

  async multiSelect<T>(message: string, choices: Choice<T>[]): Promise<T[] | undefined> {
    let state: MultiSelectState = { cursor: 0, selected: choices.map(() => false) };
    let help = '↑/↓ move • Space toggle • Enter continue • Esc cancel';
    for (;;) {
      this.render(message, choices.map((choice, index) => `${state.selected[index] ? '[x]' : '[ ]'} ${choice.label}`), state.cursor,
        help);
      const key = await this.key();
      if (key === 'escape') return undefined;
      if (key === 'enter') {
        if (state.selected.some(Boolean)) return choices.filter((_, i) => state.selected[i]).map(choice => choice.value);
        help = 'Select at least one choice. • ↑/↓ move • Space toggle • Enter continue • Esc cancel';
      } else {
        state = updateMultiSelect(state, key);
        help = '↑/↓ move • Space toggle • Enter continue • Esc cancel';
      }
    }
  }

  async select<T>(message: string, choices: Choice<T>[], initial = 0): Promise<T | undefined> {
    let cursor = Math.max(0, Math.min(initial, choices.length - 1));
    for (;;) {
      this.render(message, choices.map(choice => choice.label), cursor,
        'Current highlight only — ↑/↓ move • Enter records choice • Esc cancel');
      const key = await this.key();
      if (key === 'escape') return undefined;
      if (key === 'enter') return choices[cursor].value;
      if (key === 'up') cursor = (cursor - 1 + choices.length) % choices.length;
      if (key === 'down') cursor = (cursor + 1) % choices.length;
    }
  }

  async text(message: string, check: (value: string) => string): Promise<string | undefined> {
    for (;;) {
      const lines = createInterface({ input: this.input, output: this.output });
      // End of input or Ctrl+C cancels, as Esc does in the other questions.
      const value = await new Promise<string | undefined>(resolve => {
        lines.once('close', () => resolve(undefined));
        lines.question(`\n${message} `, resolve);
      });
      lines.close();
      if (value === undefined) return undefined;
      try { return check(value); }
      catch (error) { this.output.write(`${(error as Error).message}\n`); }
    }
  }

  private render(message: string, lines: string[], cursor: number, help: string): void {
    const notes = this.notes.length ? `${this.notes.join('\n')}\n\n` : '';
    this.output.write(`\u001b[2J\u001b[H${notes}${message}\n\n`);
    lines.forEach((line, index) => this.output.write(`${index === cursor ? '❯' : ' '} ${line}\n`));
    this.output.write(`\n${help}\n`);
  }

  private key(): Promise<Key> {
    return new Promise((resolve, reject) => {
      const raw = this.input.isRaw;
      let settled = false;
      const cleanup = () => {
        this.input.off('data', onData);
        this.input.off('end', onEnd);
        this.input.off('error', onError);
        try { this.input.setRawMode(raw); } catch { /* stream is already closing */ }
        try { this.input.pause(); } catch { /* stream is already closing */ }
      };
      const finish = (key: Key) => {
        if (settled) return; settled = true; cleanup(); resolve(key);
      };
      const onData = (chunk: Buffer) => finish(decodeKey(chunk));
      const onEnd = () => finish('escape');
      const onError = (error: Error) => {
        if (settled) return; settled = true; cleanup(); reject(error);
      };
      try {
        this.input.setRawMode(true);
        this.input.once('data', onData);
        this.input.once('end', onEnd);
        this.input.once('error', onError);
        this.input.resume();
      } catch (error) { onError(error as Error); }
    });
  }
}

export const isInteractiveTerminal = (input: NodeJS.ReadStream, output: NodeJS.WriteStream): boolean =>
  input.isTTY === true && output.isTTY === true && typeof (input as ReadStream).setRawMode === 'function';
