import { sendTelegram, statusChannel, statusMessage } from './telegram.js';
import { canonicalAddress, OURS_ADDRESS } from '../ours-address.js';
/**
 * Canonical store of Fleet agents' native statuses (update, question, alert).
 *
 * One file per status under `statuses/<authorCid>/<statusId>.json`, each replaced atomically under the author's
 * lock, so an author's mutations (including a supersede that closes an older question) are serialized across the
 * manager and supervisor processes. The author and mission are never taken from the request: callers pass the
 * authenticated binding. Retention: statuses are kept until the author's data or the mission is deleted; there is
 * no automatic pruning or expiry.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

import { replaceFileAtomically, withSynchronousFileLock } from '../atomic-file.js';
import { priorEdit, prepareCard, cardDigest, dropCard, indexCard, type PersonalCard } from '../assistant-chat/cards.js';
import { fenced, type ChatBinding } from '../assistant-chat/binding.js';
import { digest } from '../assistant-chat/store.js';
import { canonicalJson } from '../canonical-json.js';
import { stateRoot } from '../paths.js';
import { PUBLISHABLE_STATUS_KINDS, statusKind } from './status-kinds.js';

export const STATUS_TITLE_MAX = 120;
export const STATUS_BODY_MAX_BYTES = 64 * 1024;
export const STATUS_ATTACHMENTS_MAX = 10;
export const STATUS_OPTIONS_MIN = 2;
export const STATUS_OPTIONS_MAX = 12;
export const STATUS_CLOSE_REASON_MAX = 500;

export type StatusErrorCode = 'invalid_request' | 'limit_exceeded' | 'not_found' | 'forbidden' | 'conflict' | 'idempotency_conflict';
export class StatusError extends Error {
  constructor(readonly code: StatusErrorCode, message: string) { super(message); }
}

export interface StatusAuthorBinding {
  personal?:ChatBinding;
  /** Durable identity CID of the authenticated agent. */
  identityCid: string;
  role: string;
  displayName?: string;
  /** From the supervisor's task binding only. */
  taskId?: string;
  /** Only where Fleet itself asks for this agent about a mission. */
  about?: QuestionAbout;
  /** For each attachment, the conversation-file store that holds it (resolved by Fleet, never by the agent). */
  attachmentStores?: Record<string, string>;
}
/** A file the agent delivered through its conversation-file store, referenced by its artifact ID. */
export interface StatusAttachment { id: string; name: string; media_type: string; size: number; sha256: string }
export interface StatusOption { id: string; label: string; description?: string; recommended?: boolean }
export interface StatusInteraction {
  mode: 'text' | 'single' | 'multi';
  options?: StatusOption[];
  allowOther?: boolean;
  placeholder?: string;
}
export interface PermissionDetails {
  session_generation: string;
  permission_id: string;
  tool_call_id?: string;
  /** The harness's own options, IDs and labels unchanged; answered only through the existing permission route. */
  /** `scope`: what the choice changes and where; `input`: it takes an optional note for the agent. */
  options: Array<{ option_id: string; name: string; kind: string; scope?: string; input?: true }>;
  /** The native prompt has choices not shown here ("More choices are in your terminal."). */
  more?: true;
  requested_at: string;
  /** From the harness's own resolution record. */
  resolution?: { decision: 'allowed' | 'denied' | 'cancelled' | 'expired'; decision_source: 'automatic' | 'manual'; option_id?: string; reason?: string; at: string };
}
export interface PermissionRequestInput {
  sessionGeneration: string; permissionId: string; toolCallId?: string; title?: string;
  options: Array<{ optionId: string; name: string; kind: string; scope?: string; input?: true }>; more?: true; requestedAt: string;
}
export interface PermissionResolutionInput {
  sessionGeneration: string; permissionId: string;
  decision: 'allowed' | 'denied' | 'cancelled' | 'expired'; decisionSource: 'automatic' | 'manual'; optionId?: string; reason?: string; at: string;
}

/**
 * What a question is about in a mission: its block (`of` is the reason), or an ordinary question an agent asked about
 * it. `decision` was a decision in a To review package, which an earlier Fleet still had.
 */
export interface QuestionAbout { task_id: string; what: 'block' | 'question' | 'decision'; of: string }

export interface StatusRecord {
  personal?: PersonalCard;
  telegram_only?: true;
  version: 1;
  status_id: string;
  source: 'fleet';
  kind: string;
  author: { identity_cid: string; role: string; display_name?: string };
  task_id?: string;
  revision: number;
  title: string;
  body: string;
  attachments: StatusAttachment[];
  secret_path?: string;
  interaction?: StatusInteraction;
  /** The mission this question is about. Set by Fleet where it asks for an agent, never taken from a publish request. */
  about?: QuestionAbout;
  state: 'active' | 'closed';
  /** `settled`: Fleet closed it because the mission went on, so it is not news for the Owner. */
  closed?: { reason: string; at: string; superseded_by?: string; settled?: true };
  supersedes?: string;
  request_key?: string;
  /** The Owner's one accepted answer to a question, committed atomically with its delivery state. */
  answer?: StatusAnswer;
  /** The last revision the Owner has seen (informational statuses and ended questions only). */
  seen_revision?: number;
  /** The seen revision whose notification rows were resolved (seen before that link existed: absent). */
  seen_notified?: number;
  /** A harness permission request, exactly as the harness raised it (kind `permission` only). */
  permission?: PermissionDetails;
  /** Pending push work, committed atomically with the change that caused it and removed once the service accepted it. */
  notification_events?: StatusNotificationEvent[];
  /** Server-only: the conversation-file store holding each attachment, so its file stays readable after a fresh session. */
  attachment_stores?: Record<string, string>;
  created_at: string;
  updated_at: string;
}
export type AnswerDelivery =
  | { state: 'pending'; command_id: string; at: string }
  | { state: 'delivered'; command_id: string; at: string; prompt_id: string; session_generation?: string }
  | { state: 'not_delivered'; command_id: string; at: string; reason: string };
export interface StatusAnswer {
  viaAssistant?:true;
  /** Private admission actor, preserved across a manual delivery retry. */
  delivery_actor?: string;
  submission_id: string;
  /** Chosen option IDs for single/multi questions. */
  selection?: string[];
  /** Free text for a text question, or the "Other…" text of a choice question. */
  text?: string;
  answered_at: string;
  /** Where the Owner answered. */
  surface: 'feed' | 'session';
  /** New Feed answers use typed provenance; old delivery attempts retain their original admission. */
  feed_reply?: true;
  delivery: AnswerDelivery;
}
export interface AnswerInput { viaAssistant?:true; secret?: string; expectedRevision: number; submissionId: string; selection?: string[]; text?: string; surface?: 'feed' | 'session' }
export const STATUS_ANSWER_TEXT_MAX = 8_000;
/** The existing session admission refuses prompts over 32 KiB (RoleSessionControlAdapter.submitPromptV2). */
export const ANSWER_PROMPT_MAX_BYTES = 32 * 1024;
const SUBMISSION_ID = /^[A-Za-z0-9_-]{8,128}$/;
export class AlreadyAnsweredError extends StatusError {
  constructor(readonly status: StatusRecord) { super('conflict', 'already_answered: this question already has an accepted answer'); }
}
/**
 * One push event (`send`, one per publication or material revision) or the end of a status's notification
 * (`resolve`: a question answered, closed or superseded; an update or alert seen). Owner answers, seen changes and
 * closes never push.
 */
export type StatusNotificationEvent =
  | { op: 'send'; eventId: string; delivery: 'inbox' | 'until-resolved' }
  | { op: 'resolve'; eventId: string };
const sendEvent = (status: Pick<StatusRecord, 'status_id' | 'revision' | 'kind'>): StatusNotificationEvent =>
  ({ op: 'send', eventId: `status:${status.status_id}:${status.revision}`, delivery: (status.kind === 'question' || status.kind === 'secret') ? 'until-resolved' : 'inbox' });
/** Ending an unanswered open question resolves its pending notification. */
const resolveEvents = (status: StatusRecord): StatusNotificationEvent[] =>
  (status.kind === 'question' || status.kind === 'secret') && status.state === 'active' && !status.answer ? [{ op: 'resolve', eventId: `status:${status.status_id}:${status.revision}` }] : [];
/**
 * Resolves for the rows of revisions seen since the last link: every revision may have pushed (one row each); a
 * revision that never did is "event not found". Questions and requests are resolved by their answer or decision.
 */
const seenEvents = (status: StatusRecord, revision: number): StatusNotificationEvent[] =>
  (status.kind === 'question' || status.kind === 'secret') || status.kind === 'permission' ? []
    : status.personal ? (status.seen_notified ? [] : [{op:'resolve',eventId:`status:${status.status_id}:1`}])
    : Array.from({ length: Math.max(0, revision - (status.seen_notified ?? 0)) }, (_, index) =>
      ({ op: 'resolve', eventId: `status:${status.status_id}:${(status.seen_notified ?? 0) + index + 1}` }));
const withEvents = (status: StatusRecord, events: StatusNotificationEvent[]): StatusRecord =>
  !status.telegram_only && events.length ? { ...status, notification_events: [...(status.notification_events ?? []), ...events] } : status;

export interface PublishInput {
  kind: string;
  title: string;
  body: string;
  attachments?: StatusAttachment[];
  secret_path?: string;
  interaction?: StatusInteraction;
  supersedes?: string;
  request_key?: string;
}

const CID = OURS_ADDRESS;
const STATUS_ID = /^st_[a-z0-9]{8,64}$/;
/** A harness permission request: `permission:<authorCid>:<sessionGeneration>:<permissionId>`, the native identity. */
export const PERMISSION_STATUS_ID = new RegExp(`^permission:(${OURS_ADDRESS.source.slice(1, -1)}):([A-Za-z0-9-]{1,64}):([A-Za-z0-9_.-]{1,256})$`, 'iu');
const PERMISSION_FILE = /^pm_[a-f0-9]{40}$/;
const knownStatusId = (id: unknown): id is string => typeof id === 'string' && (STATUS_ID.test(id) || PERMISSION_STATUS_ID.test(id));
const REQUEST_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const OPTION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const TASK_ID = /^[A-Za-z0-9_-]{1,120}$/;
const PUBLISH_FIELDS = ['secret_path', 'kind', 'title', 'body', 'attachments', 'interaction', 'supersedes', 'request_key'];

export const statusesDir = () => join(stateRoot(), 'statuses');
const authorDir = (cid: string) => join(statusesDir(), cid);
/** A permission identity holds ':' and may be long; its file name is a digest of it. */
const statusFile = (id: string) => PERMISSION_STATUS_ID.test(id) ? `pm_${createHash('sha256').update(id).digest('hex').slice(0, 40)}` : id;
const statusPath = (cid: string, id: string) => join(authorDir(cid), `${statusFile(id)}.json`);
const authorLock = (cid: string) => join(statusesDir(), '.locks', cid);
/** Taken before the author lock: agents of one mission decide one at a time whether the same news is already waiting. */
const missionLock = (taskId: string) => join(statusesDir(), '.locks', 'mission-' + createHash('sha256').update(taskId).digest('hex').slice(0, 40));
/** The outcome of a keyed publication held back as a duplicate: where its request_key leads, whatever happens to that status. */
interface Repeat { status_id: string; content: string; scope?: string; task_id?: string }
const repeatPath = (cid: string, id: string) => join(authorDir(cid), `.repeat-${id}`);
const readRepeat = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Repeat;

const codePoints = (value: string) => [...value].length;
const invalid = (message: string): never => { throw new StatusError('invalid_request', message); };
const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function closedObject(value: unknown, allowed: readonly string[], what: string): Record<string, unknown> {
  if (!plain(value)) invalid(`${what} must be an object`);
  const extra = Object.keys(value as object).filter(key => !allowed.includes(key));
  if (extra.length) invalid(`${what} has unsupported field ${extra[0]}`);
  return value as Record<string, unknown>;
}
function line(value: unknown, what: string, max: number): string {
  if (typeof value !== 'string' || !value.trim()) invalid(`${what} must be non-empty text`);
  const text = value as string;
  if (/[\x00-\x1f\x7f]/.test(text)) invalid(`${what} must be one line without control characters`);
  if (codePoints(text) > max) throw new StatusError('limit_exceeded', `${what} exceeds the ${max}-character limit`);
  return text;
}

export function canonicalCid(value: string): string {
  const cid = canonicalAddress(value);
  if (!CID.test(cid)) throw new StatusError('forbidden', 'a status author needs a verified identity address');
  return cid;
}

function validInteraction(value: unknown): StatusInteraction {
  const item = closedObject(value, ['mode', 'options', 'allowOther', 'placeholder'], 'interaction');
  if (item.mode !== 'text' && item.mode !== 'single' && item.mode !== 'multi') invalid('interaction.mode must be text, single or multi');
  const result: StatusInteraction = { mode: item.mode as StatusInteraction['mode'] };
  if (item.placeholder !== undefined) result.placeholder = line(item.placeholder, 'interaction.placeholder', 200);
  if (item.mode === 'text') {
    if (item.options !== undefined || item.allowOther !== undefined) invalid('a text question has no options');
    return result;
  }
  if (!Array.isArray(item.options) || item.options.length < STATUS_OPTIONS_MIN || item.options.length > STATUS_OPTIONS_MAX)
    invalid(`a choice question needs ${STATUS_OPTIONS_MIN}-${STATUS_OPTIONS_MAX} options`);
  const ids = new Set<string>();
  result.options = (item.options as unknown[]).map((raw, index) => {
    const option = closedObject(raw, ['id', 'label', 'description', 'recommended'], `interaction.options[${index}]`);
    if (typeof option.id !== 'string' || !OPTION_ID.test(option.id)) invalid('option id must be 1-64 letters, digits, "_" or "-"');
    if (ids.has(option.id as string)) invalid(`option id ${option.id} is not unique`);
    ids.add(option.id as string);
    if (option.recommended !== undefined && typeof option.recommended !== 'boolean') invalid('option recommended must be a boolean');
    return { id: option.id as string, label: line(option.label, 'option label', 200),
      ...(option.description === undefined ? {} : { description: line(option.description, 'option description', 500) }),
      ...(option.recommended === undefined ? {} : { recommended: option.recommended as boolean }) };
  });
  if (item.allowOther !== undefined) {
    if (typeof item.allowOther !== 'boolean') invalid('interaction.allowOther must be a boolean');
    result.allowOther = item.allowOther as boolean;
  }
  return result;
}

function validAttachments(value: unknown): StatusAttachment[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return invalid('attachments must be a list');
  if (value.length > STATUS_ATTACHMENTS_MAX) throw new StatusError('limit_exceeded', `a status can have at most ${STATUS_ATTACHMENTS_MAX} attachments`);
  return value.map((raw, index) => {
    const item = closedObject(raw, ['id', 'name', 'media_type', 'size', 'sha256'], `attachments[${index}]`);
    if (typeof item.id !== 'string' || !/^[a-f0-9-]{36}$/.test(item.id)) invalid('attachment id must be a delivered file ID');
    const name = line(item.name, 'attachment name', 240);
    if (/[\\/]/.test(name) || name === '.' || name === '..') invalid('attachment name must not contain slashes');
    const mediaType = line(item.media_type, 'attachment media_type', 255);
    if (!Number.isSafeInteger(item.size) || (item.size as number) < 0) invalid('attachment size must be a non-negative integer');
    if (typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)) invalid('attachment sha256 must be 64 lowercase hex characters');
    return { id: item.id as string, name, media_type: mediaType, size: item.size as number, sha256: item.sha256 as string };
  });
}

/** Validates a publish request in full before anything is stored. Author and mission are refused as inputs. */
export function validatePublish(raw: unknown): Required<Pick<PublishInput, 'kind' | 'title' | 'body'>> & PublishInput & { attachments: StatusAttachment[] } {
  if (!plain(raw)) return invalid('publish input must be an object');
  for (const key of ['author', 'author_cid', 'authorCid', 'task_id', 'taskId', 'mission', 'source'])
    if (key in raw) invalid(`${key} cannot be set: the author and mission come from the agent's authenticated binding`);
  const input = closedObject(raw, PUBLISH_FIELDS, 'publish input');
  if (typeof input.kind !== 'string' || !statusKind(input.kind) || !statusKind(input.kind)!.publishable)
    invalid(`kind must be one of ${PUBLISHABLE_STATUS_KINDS.join(', ')}`);
  const kind = input.kind as string;
  const title = line(input.title, 'title', STATUS_TITLE_MAX);
  if (typeof input.body !== 'string') invalid('body must be Markdown text');
  if (Buffer.byteLength(input.body as string, 'utf8') > STATUS_BODY_MAX_BYTES)
    throw new StatusError('limit_exceeded', `body exceeds the 64 KiB Markdown limit`);
  const attachments = validAttachments(input.attachments);
  if (kind === 'secret') {
    if (typeof input.secret_path !== 'string' || !isAbsolute(input.secret_path) || /[\x00-\x1f]/.test(input.secret_path) || input.secret_path.length > 4096)
      invalid('A secret request needs an absolute secret_path on the Fleet host.');
  } else if (input.secret_path !== undefined) invalid('Only a secret request takes secret_path.');
  const answerable = kind === 'question';
  if (answerable && input.interaction === undefined) invalid(`a ${kind} needs an interaction`);
  if (!answerable && input.interaction !== undefined) invalid(`a ${kind} cannot have an interaction`);
  if (input.supersedes !== undefined && (kind !== 'question' || typeof input.supersedes !== 'string' || !STATUS_ID.test(input.supersedes)))
    invalid('only a question can supersede, and supersedes must be a status ID');
  if (input.request_key !== undefined && (typeof input.request_key !== 'string' || !REQUEST_KEY.test(input.request_key)))
    invalid('request_key must be 1-128 letters, digits, ".", "_", ":" or "-"');
  return { kind, title, body: input.body as string, attachments,
    ...(kind === 'secret' ? { secret_path: input.secret_path as string } : {}),
    ...(input.interaction === undefined ? {} : { interaction: validInteraction(input.interaction) }),
    ...(input.supersedes === undefined ? {} : { supersedes: input.supersedes as string }),
    ...(input.request_key === undefined ? {} : { request_key: input.request_key as string }) };
}

function validBinding(binding: StatusAuthorBinding): StatusAuthorBinding & { identityCid: string } {
  const identityCid = canonicalCid(binding.identityCid ?? '');
  if (typeof binding.role !== 'string' || !binding.role) throw new StatusError('forbidden', 'a status author needs a role');
  if (binding.taskId !== undefined && !TASK_ID.test(binding.taskId)) throw new StatusError('invalid_request', 'invalid task binding');
  return { ...binding, identityCid };
}

function readStatus(path: string): StatusRecord {
  const record = JSON.parse(readFileSync(path, 'utf8')) as StatusRecord;
  if (record?.version !== 1 || typeof record.status_id !== 'string') throw new Error(`unsupported status record ${path}`);
  return record;
}
function writeStatus(record: StatusRecord, deferIndex=false): void {
  replaceFileAtomically(statusPath(record.author.identity_cid, record.status_id), JSON.stringify(record, null, 2) + '\n', 0o600, {}, { durable: true });
  // The committed file is authoritative. Index failure must never prevent answer delivery.
  if(record.personal&&!deferIndex)try{indexCard(record)}catch{/* repaired by the runner */}
}

function recoverReplacement(cid:string){
 const marker=join(authorDir(cid),'.replacement');
 if(!existsSync(marker))return;
 const [previous,next]=JSON.parse(readFileSync(marker,'utf8'));
 if(!STATUS_ID.test(previous)||!STATUS_ID.test(next))throw Error('invalid_replacement');
 if(existsSync(statusPath(cid,next))){
  const replacement=readStatus(statusPath(cid,next)),old=readStatus(statusPath(cid,previous));
  if(!replacement.personal||replacement.supersedes!==previous||(old.personal&&old.personal.scope!==replacement.personal.scope))throw Error('invalid_replacement');
  if(old.state==='active'&&!old.answer){
   const at=replacement.created_at;
   writeStatus(withEvents({...old,state:'closed',closed:{reason:'superseded',at,superseded_by:next},updated_at:at},resolveEvents(old)));
  }
 }
 rmSync(marker,{force:true});
}
export function recoverPersonalCards(cid:string){
 const author=canonicalCid(cid);
 withSynchronousFileLock(authorLock(author),()=>{
  recoverReplacement(author);
  for(const path of authorStatusFiles(author))indexCard(readStatus(path));
 });
}
export interface EditInput {status_id:string;request_key:string;expected_revision:number;title:string;body:string}
export function editLinked(b:ChatBinding,input:EditInput,now=new Date()){
 return fenced(b,()=>withSynchronousFileLock(authorLock(b.cid),()=>{
  if(!STATUS_ID.test(input.status_id)||!REQUEST_KEY.test(input.request_key))invalid('invalid id or key');
  const path=statusPath(b.cid,input.status_id);
  if(!existsSync(path))throw new StatusError('not_found','unknown status');
  const current=readStatus(path),p=current.personal;
  if(!p||p.scope!==b.scope||!['update','alert'].includes(current.kind))throw new StatusError('forbidden','not an editable card');
  const hash=digest(input),prior=priorEdit(current,input.request_key);
  const receipt=(revision:number)=>({message_id:p.id,seq:p.seq,status_id:current.status_id,revision});
  if(prior){
   if(prior.digest!==hash)throw new StatusError('idempotency_conflict','request_key conflict');
   return receipt(prior.revision);
  }
  if(current.state!=='active'||input.expected_revision!==current.revision)throw new StatusError('conflict','current revision '+current.revision);
  const {title,body}=validatePublish({kind:current.kind,title:input.title,body:input.body});
  const changed=title!==current.title||body!==current.body;
  if(changed&&p.editedAt!==undefined&&now.getTime()-p.editedAt<5000)throw new StatusError('limit_exceeded','rate_limited: retry after 5 seconds');
  const revision=current.revision+Number(changed);
  const edits=[{key:input.request_key,digest:hash,revision}];
  writeStatus({...current,title,body,revision,updated_at:changed?now.toISOString():current.updated_at,
    ...(current.seen_revision===current.revision?{seen_revision:revision,seen_notified:revision}:{}),
    personal:{...p,edits,...(changed?{editedAt:now.getTime()}:{})}});
  return receipt(revision);
 }));
}
/** The author's status files: published statuses and permission requests. */
function authorStatusFiles(cid: string): string[] {
  try {
    return readdirSync(authorDir(cid)).filter(name => name.endsWith('.json') && (STATUS_ID.test(name.slice(0, -5)) || PERMISSION_FILE.test(name.slice(0, -5))))
      .map(name => join(authorDir(cid), name));
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}
function authors(): string[] {
  try { return readdirSync(statusesDir()).filter(name => CID.test(name)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}
function newStatusId(cid: string, requestKey?: string): string {
  // A request key maps to one ID per author, so a retried publish finds its first result.
  if (requestKey) return `st_k${createHash('sha256').update(`${cid}\0${requestKey}`).digest('hex').slice(0, 32)}`;
  return `st_${Date.now().toString(36)}${randomBytes(10).toString('hex')}`;
}
const content = (record: Pick<StatusRecord, 'kind' | 'secret_path' | 'title' | 'body' | 'attachments' | 'interaction' | 'about' | 'supersedes' | 'task_id'>) =>
  canonicalJson([record.kind, record.secret_path ?? null, record.title, record.body, record.attachments, record.interaction ?? null, record.supersedes ?? null, record.task_id ?? null,
    ...(record.about ? [record.about] : [])]);

/** What this author already published with this request key. */
export const requestedStatus = (cid: string, requestKey: string): StatusRecord | undefined =>
  findStatus(newStatusId(canonicalAddress(cid), requestKey));

export interface PublishResult { status: StatusRecord; replayed: boolean; superseded?: StatusRecord;
  /** Nothing was published: the Owner already has this same news waiting, unseen, as `status`. */
  duplicate?: true }

/**
 * The same update or alert (kind, title, body and files, ignoring spacing) that is still waiting unseen for the Owner:
 * from this author in the same mission (or outside any), or from another author in the same mission. Once the Owner has seen it, or it was closed, equal text
 * can be a new event and is published. Telegram delivery has no seen state, so nothing is held back there. Questions
 * and secrets are never merged: each one's answer belongs to its own author.
 */
function waitingDuplicate(record: StatusRecord, scope?: string): StatusRecord | undefined {
  if (record.kind !== 'update' && record.kind !== 'alert') return undefined;
  const news = (status: StatusRecord) => canonicalJson([status.kind, ...[status.title, status.body].map(text => text.replace(/\s+/g, ' ').trim()), status.attachments]);
  const own = record.author.identity_cid, text = news(record);
  return (record.task_id ? listAllStatuses() : listAuthorStatuses(own)).find(status => status.state === 'active' && !statusSeen(status)
    && status.personal?.scope === scope && status.task_id === record.task_id && news(status) === text);
}

/** Publish a native status for the authenticated author; a question may supersede (close) the author's older question. */
export function publishStatus(bindingInput: StatusAuthorBinding, raw: unknown, now = new Date()): PublishResult {
  const input = validatePublish(raw);
  const binding = validBinding(bindingInput);
  const cid = binding.identityCid;
  const personal = input.kind==='secret'?undefined:binding.personal;
  if(personal && (!input.request_key||binding.role!==personal.runtime.role||personal.cid!==cid||binding.taskId))invalid('personal publications require a request_key and the matching agent binding');
  const publish=():PublishResult=>withSynchronousFileLock(authorLock(cid), () => {
    recoverReplacement(cid);
    const id = newStatusId(cid, input.request_key);
    const at = now.toISOString();
    // A question asked again stays about the same thing.
    const replaced = input.supersedes && existsSync(statusPath(cid, input.supersedes)) ? readStatus(statusPath(cid, input.supersedes)) : undefined;
    const about = input.kind === 'question' ? binding.about ?? replaced?.about : undefined;
    const record: StatusRecord = {
      version: 1, status_id: id, source: 'fleet', kind: input.kind,
      author: { identity_cid: cid, role: binding.role, ...(binding.displayName ? { display_name: binding.displayName } : {}) },
      ...(binding.taskId ? { task_id: binding.taskId } : {}),
      revision: 1, title: input.title, body: input.body, attachments: input.attachments,
      ...(input.secret_path ? { secret_path: input.secret_path } : {}),
      ...(input.interaction ? { interaction: input.interaction } : {}),
      ...(about ? { about } : {}),
      state: 'active',
      ...(input.supersedes ? { supersedes: input.supersedes } : {}),
      ...(input.request_key ? { request_key: input.request_key } : {}),
      created_at: at, updated_at: at,
    };
    const stores = Object.fromEntries(input.attachments.flatMap(a => binding.attachmentStores?.[a.id] ? [[a.id, binding.attachmentStores[a.id]]] : []));
    if (Object.keys(stores).length) record.attachment_stores = stores;

    /** The still-open question this publication closes, or none when it was already closed. */
    const supersede = (replacement: string, replay = false): StatusRecord | undefined => {
      if (!input.supersedes) return undefined;
      const path = statusPath(cid, input.supersedes);
      if (!existsSync(path)) {
        if (findStatus(input.supersedes)) throw new StatusError('forbidden', 'an agent can supersede only its own question');
        throw new StatusError('not_found', `status ${input.supersedes} not found`);
      }
      const old = readStatus(path);
      // A question outside any conversation (Fleet asked it in the agent's name) can be replaced from the agent's own chat.
      if(old.personal && old.personal.scope!==personal?.scope)throw new StatusError('forbidden','different conversation');
      if (old.kind !== 'question') throw new StatusError('conflict', 'only a question can be superseded');
      // Decided under the lock that also accepts answers: a question settled meanwhile is not asked again.
      if (!replay && old.answer) throw new StatusError('conflict', `already_answered: ${old.status_id} is no longer active; read the Owner's answer with fleet_status_get`);
      if (!replay && old.state !== 'active') throw new StatusError('conflict', `question not active: ${old.status_id} was closed (${old.closed?.superseded_by ? `replaced by ${old.closed.superseded_by}` : old.closed?.reason ?? 'no reason'}); publish without supersedes if it is still needed`);
      // An answered question keeps its answer; only a still-open question is closed by its replacement.
      return old.state === 'active' && !old.answer
        ? withEvents({ ...old, state: 'closed', closed: { reason: 'superseded', at, superseded_by: replacement }, updated_at: at }, resolveEvents(old)) : undefined;
    };
    if (existsSync(statusPath(cid, id))) {
      const existing = readStatus(statusPath(cid, id));
      if(existing.personal){
        if(existing.personal.scope!==personal?.scope)throw new StatusError('forbidden','different conversation');
        if(existing.personal.original!==cardDigest(record))throw new StatusError('idempotency_conflict','request_key conflict');
        indexCard(existing);
        return {status:existing,replayed:true};
      }
      if (content(existing) !== content(record)) throw new StatusError('idempotency_conflict', 'request_key was already used for a different status');
      // A crash between the two writes left the older question open: the retried publish completes the supersede,
      // once. Later replays find it closed and report no new close.
      const completed = supersede(existing.status_id, true);
      if (completed) writeStatus(completed);
      return { status: existing, replayed: true, ...(completed ? { superseded: completed } : {}) };
    }
    const digested = createHash('sha256').update(content(record)).digest('hex');
    if (input.request_key && existsSync(repeatPath(cid, id))) {
      const repeat = readRepeat(repeatPath(cid, id));
      if (repeat.scope !== personal?.scope) throw new StatusError('forbidden', 'different conversation');
      if (repeat.content !== digested) throw new StatusError('idempotency_conflict', 'request_key was already used for a different status');
      const first = findStatus(repeat.status_id);
      if (first) return { status: first, replayed: true, duplicate: true };
    }
    const waiting = waitingDuplicate(record, personal?.scope);
    if (waiting) {
      if (input.request_key) {
        const repeat: Repeat = { status_id: waiting.status_id, content: digested,
          ...(personal ? { scope: personal.scope } : {}), ...(binding.taskId ? { task_id: binding.taskId } : {}) };
        mkdirSync(authorDir(cid), { recursive: true, mode: 0o700 });
        replaceFileAtomically(repeatPath(cid, id), JSON.stringify(repeat), 0o600, {}, { durable: true });
      }
      return { status: waiting, replayed: true, duplicate: true };
    }
    const superseded = supersede(id);
    // The new question is stored first: a crash between the two writes leaves both open, never a closed question
    // whose replacement does not exist. A retried publish (same request_key) then completes the supersede.
    const channel = statusChannel();
    if(personal){
      record.personal=prepareCard(personal,record);
      if(superseded)replaceFileAtomically(join(authorDir(cid),'.replacement'),JSON.stringify([superseded.status_id,id]),0o600,{}, {durable:true});
    }
    if (channel && !personal) record.telegram_only = true;
    else record.notification_events = [sendEvent(record)];
    writeStatus(record);
    if (channel) void sendTelegram(channel, statusMessage(record, channel));
    if (superseded) writeStatus(superseded);
    if(personal&&superseded)rmSync(join(authorDir(cid),'.replacement'),{force:true});
    return { status: record, replayed: false, ...(superseded ? { superseded } : {}) };
  });
  if (binding.taskId && (input.kind === 'update' || input.kind === 'alert')) return withSynchronousFileLock(missionLock(binding.taskId), publish);
  return personal?fenced(personal,publish):publish();
}

/** Close the author's own status with a reason. Closing another agent's status is refused and changes nothing. */
export function closeStatus(bindingInput: StatusAuthorBinding, statusId: string, reasonInput: unknown, now = new Date()): { status: StatusRecord; changed: boolean } {
  const binding = validBinding(bindingInput);
  const reason = line(reasonInput, 'reason', STATUS_CLOSE_REASON_MAX);
  if (typeof statusId !== 'string' || !STATUS_ID.test(statusId)) invalid('status_id must be a status ID');
  const cid = binding.identityCid;
  const close=()=>withSynchronousFileLock(authorLock(cid), () => {
    recoverReplacement(cid);
    const path = statusPath(cid, statusId);
    if (!existsSync(path)) {
      if (findStatus(statusId)) throw new StatusError('forbidden', 'an agent can close only its own status');
      throw new StatusError('not_found', `status ${statusId} not found`);
    }
    const current = readStatus(path);
    if(current.personal && (current.personal.scope!==binding.personal?.scope || binding.personal.cid!==cid))
      throw new StatusError('forbidden','different conversation');
    if (current.state === 'closed') return { status: current, changed: false };
    if (current.answer) throw new StatusError('conflict', 'this question was already answered and cannot be closed');
    const at = now.toISOString();
    const card=current.personal && ['update','alert'].includes(current.kind);
    const closed: StatusRecord = withEvents({ ...current, state: 'closed', closed: { reason, at }, updated_at: at,
      ...(card?{seen_notified:current.revision}:{}) },
      card?seenEvents(current,current.revision):resolveEvents(current));
    writeStatus(closed);
    return { status: closed, changed: true };
  });
  return binding.personal?fenced(binding.personal,close):close();
}

/** Open, unanswered questions about a mission: linked to it, or asked by a member of it. */
export const openMissionQuestions = (taskId: string): StatusRecord[] =>
  listAllStatuses().filter(status => status.kind === 'question' && statusAwaitsOwner(status) && (status.about?.task_id === taskId || status.task_id === taskId));

/**
 * The mission moved on without an answer on the card (the Owner accepted it in the App, it was unblocked, it ended):
 * close what nobody needs to answer any more and withdraw its notification. An answered question is never touched.
 */
export function closeMissionQuestions(taskId: string, settled: (status: StatusRecord) => boolean, reason: string, now = new Date()): number {
  let closed = 0;
  for (const { author: { identity_cid: cid }, status_id: id } of openMissionQuestions(taskId).filter(settled))
    withSynchronousFileLock(authorLock(cid), () => {
      const path = statusPath(cid, id);
      if (!existsSync(path)) return;
      const current = readStatus(path);
      if (!statusAwaitsOwner(current)) return;
      const at = now.toISOString();
      writeStatus(withEvents({ ...current, state: 'closed', closed: { reason, at, settled: true }, updated_at: at }, resolveEvents(current)));
      closed++;
    });
  return closed;
}

/** The fixed prompt the originating agent receives. */
export function answerPrompt(status: StatusRecord, answer: Pick<StatusAnswer, 'selection' | 'text' | 'viaAssistant'>): string {
  if (status.kind === 'secret') return `Secret submitted for ${status.status_id}. Saved to ${status.secret_path}.`;
  const labels = (answer.selection ?? []).map(id => status.interaction?.options?.find(option => option.id === id)?.label ?? id);
  const parts = [...labels, ...(answer.text === undefined ? [] : [labels.length ? `Other: ${answer.text}` : answer.text])];
  // Constant wording: a retried delivery must repeat the same text, whatever the personal agent is called by then.
  return `Owner answered your question ${status.status_id} "${status.title}"${answer.viaAssistant?' through their personal agent':''}: ${parts.join('; ')}`;
}

/** The command ID that delivers one answer; a repeated delivery is deduplicated by the session's admission receipt. */
export function answerCommandId(statusId: string, submissionId: string): string {
  return `status-answer-${createHash('sha256').update(`${statusId}\0${submissionId}`).digest('hex').slice(0, 40)}`;
}

function validAnswer(status: StatusRecord, input: AnswerInput): Pick<StatusAnswer, 'selection' | 'text'> {
  const interaction = status.interaction!;
  const text = input.text === undefined ? undefined : (() => {
    if (typeof input.text !== 'string' || !input.text.trim()) invalid('answer text must be non-empty');
    if (codePoints(input.text!) > STATUS_ANSWER_TEXT_MAX) throw new StatusError('limit_exceeded', `answer text exceeds ${STATUS_ANSWER_TEXT_MAX} characters`);
    return input.text!;
  })();
  if (interaction.mode === 'text') {
    if (input.selection !== undefined) invalid('a text question takes text, not a selection');
    if (text === undefined) invalid('answer text is required');
    return { text };
  }
  const selection = input.selection ?? [];
  if (!Array.isArray(selection) || selection.some(id => typeof id !== 'string')) return invalid('selection must be a list of option IDs');
  const offered = new Set(interaction.options!.map(option => option.id));
  if (new Set(selection).size !== selection.length || selection.some(id => !offered.has(id))) invalid('selection must name distinct offered options');
  if (text !== undefined && !interaction.allowOther) invalid('this question does not accept another answer');
  const chosen = selection.length + (text === undefined ? 0 : 1);
  if (interaction.mode === 'single' ? chosen !== 1 : chosen < 1) invalid(interaction.mode === 'single' ? 'choose exactly one option' : 'choose at least one option');
  return { ...(selection.length ? { selection } : {}), ...(text === undefined ? {} : { text }) };
}

/**
 * Accept the Owner's answer: the first accepted answer wins. The answer and `delivery=pending` are committed in one
 * atomic write, so the question is Answered on every surface from then on. The same submission replayed returns the
 * stored answer; a different answer after acceptance fails with the accepted one.
 */
export function recordAnswer(statusId: string, input: AnswerInput, now = new Date(), actor?: string): { status: StatusRecord; replayed: boolean } {
  if (typeof input?.submissionId !== 'string' || !SUBMISSION_ID.test(input.submissionId)) invalid('submissionId must be 8-128 letters, digits, "_" or "-"');
  if (!Number.isSafeInteger(input.expectedRevision)) invalid('expectedRevision is required');
  const found = findStatus(statusId);
  if (!found) throw new StatusError('not_found', `status ${statusId} not found`);
  const cid = found.author.identity_cid;
  return withSynchronousFileLock(authorLock(cid), () => {
    recoverReplacement(cid);
    const path = statusPath(cid, statusId);
    if (!existsSync(path)) throw new StatusError('not_found', `status ${statusId} not found`);
    const current = readStatus(path);
    const secret = current.kind === 'secret';
    if (secret) {
      if (!current.secret_path || typeof input.secret !== 'string' || !input.secret.length || input.text !== undefined || input.selection !== undefined)
        throw new StatusError('invalid_request', 'Submit a non-empty secret using the secret field.');
    } else if (input.secret !== undefined) throw new StatusError('invalid_request', 'This status does not accept a secret.');
    else if (current.kind !== 'question' || !current.interaction) throw new StatusError('invalid_request', 'only a question can be answered');
    if (current.answer) {
      if (current.answer.submission_id === input.submissionId) return { status: current, replayed: true };
      throw new AlreadyAnsweredError(current);
    }
    if (current.state === 'closed') throw new StatusError('conflict', `closed: the question was closed (${current.closed?.reason ?? 'no reason'}) and can no longer be answered`);
    if (current.revision !== input.expectedRevision) throw new StatusError('conflict', 'stale_revision: the question changed; reload it');
    const at = now.toISOString();
    const chosen = secret ? {} : {...validAnswer(current,input),...(input.viaAssistant?{viaAssistant:true as const}:{})};
    // An answer is accepted only if it can be delivered: refused while the question stays open, never truncated.
    const bytes = Buffer.byteLength(answerPrompt(current, chosen), 'utf8');
    if (bytes > ANSWER_PROMPT_MAX_BYTES)
      throw new StatusError('limit_exceeded', `answer_too_long: this answer is ${bytes} bytes as delivered to the agent; the limit is ${ANSWER_PROMPT_MAX_BYTES}. Shorten the text and send it again.`);
    const answered: StatusRecord = { ...withEvents(current, resolveEvents(current)), updated_at: at, answer: {
      ...(actor ? { delivery_actor: actor } : {}),
      submission_id: input.submissionId, ...chosen, answered_at: at, surface: input.surface ?? 'feed',
      ...(input.surface === 'session' ? {} : { feed_reply: true }),
      delivery: { state: 'pending', command_id: answerCommandId(statusId, input.submissionId), at },
    } };
    if (secret) {
      try { writeFileSync(current.secret_path!, input.secret!, { mode: 0o600, flag: 'wx', flush: true }); }
      catch { throw new StatusError('conflict', 'Could not create the secret file. Check that the directory is writable and the file does not exist.'); }
    }
    try { writeStatus(answered); }
    catch (error) {
      if (secret) throw new StatusError('conflict', 'File saved, but the receipt could not be confirmed. Check the file before trying again.');
      throw error;
    }
    return { status: answered, replayed: false };
  });
}

/** Record the outcome of one delivery attempt of the accepted answer. */
export function setAnswerDelivery(statusId: string, submissionId: string, delivery: AnswerDelivery): StatusRecord {
  const found = findStatus(statusId);
  if (!found) throw new StatusError('not_found', `status ${statusId} not found`);
  const cid = found.author.identity_cid;
  return withSynchronousFileLock(authorLock(cid), () => {
    const current = readStatus(statusPath(cid, statusId));
    if (current.answer?.submission_id !== submissionId) throw new StatusError('conflict', 'the answer changed');
    // Delivered is terminal: a stale outcome of an overlapping attempt never replaces the recorded receipt.
    if (current.answer.delivery.state === 'delivered') return current;
    // A delivery outcome is a visible change on every surface.
    const updated: StatusRecord = { ...current, answer: { ...current.answer, delivery },
      updated_at: delivery.at > current.updated_at ? delivery.at : new Date(Math.max(Date.now(), Date.parse(current.updated_at) + 1)).toISOString() };
    writeStatus(updated);
    return updated;
  });
}

/**
 * Seen state (Owner requirement 12): an informational status is seen once its current revision was displayed. An
 * open question is seen only when the Owner has answered it; displaying it never counts. A question that ended
 * without the Owner's answer because its author closed it is informational from then on; one that was replaced, or that
 * the mission settled, is done.
 */
export function statusSeen(status: StatusRecord): boolean {
  // Routing changes the notification channel. Historical Telegram items use
  // the same rule as new ones, without rewriting private status records.
  if (status.telegram_only) return !statusAwaitsOwner(status);
  // Replaced by a newer question, or settled by the mission itself: nothing is left for the Owner here.
  if (status.state === 'closed' && (status.closed?.superseded_by || status.closed?.settled)) return true;
  // A personal card has one display marker. A viewed question still requires an answer.
  if (status.personal) return !!status.answer || !!status.seen_revision;
  if ((status.kind === 'question' || status.kind === 'secret') && status.state === 'active') return !!status.answer;
  // A permission is pending until the harness resolves it; the Owner's own decision is seeing it.
  if (status.kind === 'permission' && status.state === 'active') return false;
  if (status.kind === 'permission' && status.permission?.resolution?.decision_source === 'manual') return true;
  // A native terminal ask shown read-only (no App options): its terminal answered or ended it; nothing is left for the
  // Owner here, and the closed card stays in the audit feed.
  if (status.kind === 'permission' && status.state === 'closed' && status.permission?.options.length === 0
    && status.permission.session_generation.startsWith('native-conversation:')) return true;
  if ((status.kind === 'question' || status.kind === 'secret') && status.answer) return true;
  return (status.seen_revision ?? 0) >= status.revision;
}
/** Waiting for the Owner: an open, unanswered question or a pending permission request. */
export const statusAwaitsOwner = (status: StatusRecord) =>
  ((status.kind === 'question' || status.kind === 'secret') && status.state === 'active' && !status.answer) || (status.kind === 'permission' && status.state === 'active');

/**
 * Record that the Owner displayed `revision` of a status. An open question is not marked (it stays unseen until
 * answered); a stale or future revision changes nothing. Returns the resulting seen state.
 */
export function markStatusSeen(statusId: string, revision: number): { status: StatusRecord; seen: boolean; changed: boolean } {
  if (!Number.isSafeInteger(revision) || revision < 1) invalid('revision must be a positive integer');
  const found = findStatus(statusId);
  if (!found) throw new StatusError('not_found', `status ${statusId} not found`);
  const cid = found.author.identity_cid;
  return withSynchronousFileLock(authorLock(cid), () => markLocked(readStatus(statusPath(cid, statusId)), revision));
}

function markLocked(current: StatusRecord, revision: number, deferIndex=false) {
  if (current.telegram_only || (!current.personal && statusAwaitsOwner(current)) || revision !== current.revision || (current.seen_revision ?? 0) >= revision)
    return { status: current, seen: statusSeen(current), changed: false };
  // Seeing an update or alert in the feed or its session reads its notification too (the service's own row for
  // this status, by its event ID), so the Notifications screen and unread totals follow. Questions and requests are
  // resolved by their answer or decision instead.
  const updated: StatusRecord = withEvents({ ...current, seen_revision: revision, seen_notified: revision }, seenEvents(current, revision));
  writeStatus(updated,deferIndex);
  return { status: updated, seen: statusSeen(updated), changed: true };
}

/** The update of the Assistant's own lesson about the Feed, published in its personal chat under the key its skill names. */
export const lessonUpdate = (status: StatusRecord) => status.kind === 'update' && !!status.personal
  && status.author.role === 'Assistant' && /^lesson:[^:]+:update$/.test(status.request_key ?? '');
// The caller commits the matching chat flags together after the durable files.
// A crash between these steps is repaired by recoverPersonalCards.
export function markPersonalCardsSeen(cid:string,scope:string,ids:string[]){
  if(!ids.length)return;
  if(ids.length>8||ids.some(id=>!STATUS_ID.test(id)))invalid('invalid personal card batch');
  withSynchronousFileLock(authorLock(cid),()=>{
    for(const id of ids){
      const path=statusPath(cid,id);
      // A deleted card no longer has a display marker to update.
      if(!existsSync(path))continue;
      const card=readStatus(path);
      if(card.status_id!==id||card.author.identity_cid!==cid||card.personal?.scope!==scope)throw Error('not_found');
      // This lesson is about finding an update in the Feed. Reading it in the chat must not take it out of there.
      if(lessonUpdate(card))continue;
      markLocked(card,card.revision,true);
    }
  });
}

/** Read the displayed revisions independently, taking the durable lock once per author. */
export function markStatusesSeen(items: { status_id: string; revision: number }[]): { changed: number } {
  if (!Array.isArray(items) || !items.length || items.length > 64 || items.some(item =>
    !item || typeof item.status_id !== 'string' || !STATUS_ID.test(item.status_id)
    || !Number.isSafeInteger(item.revision) || item.revision < 1
    || Object.keys(item).some(key => key !== 'status_id' && key !== 'revision')))
    invalid('expected 1 to 64 status IDs with positive revisions');
  const groups = new Map<string, typeof items>();
  for (const item of items) {
    const cid = findStatus(item.status_id)?.author.identity_cid;
    if (!cid) continue;
    if (!groups.has(cid)) groups.set(cid, []);
    groups.get(cid)!.push(item);
  }
  let changed = 0;
  for (const [cid, group] of groups) withSynchronousFileLock(authorLock(cid), () => {
    for (const item of group) {
      const path = statusPath(cid, item.status_id);
      if (existsSync(path) && markLocked(readStatus(path), item.revision).changed) changed++;
    }
  });
  return { changed };
}

/**
 * Statuses seen before seeing read their notification keep an unread row: resolve each one once, by its own event ID
 * (`status:<id>:<revision>`), never by conversation or time. Idempotent; returns how many statuses it linked.
 */
export function resolveSeenNotifications(): number {
  let linked = 0;
  for (const cid of authors()) {
    withSynchronousFileLock(authorLock(cid), () => {
      for (const path of authorStatusFiles(cid)) {
        let current: StatusRecord;
        try { current = readStatus(path); } catch { continue; }
        const seen = current.seen_revision ?? 0;
        if (current.telegram_only || current.kind === 'secret' || current.kind === 'question' || current.kind === 'permission' || seen <= (current.seen_notified ?? 0)) continue;
        writeStatus(withEvents({ ...current, seen_notified: seen }, seenEvents(current, seen)));
        linked++;
      }
    });
  }
  return linked;
}

/** Statuses with push work still pending, oldest first. */
export function pendingStatusNotifications(): StatusRecord[] {
  return listAllStatuses().filter(status => status.notification_events?.length);
}

/** Persist the credential fence and any permanent rejection without losing the original event. */
export function bindPersonalEvent(row:StatusRecord,key:string,blocked?:number|null){
 const cid=row.author.identity_cid;
 return withSynchronousFileLock(authorLock(cid),()=>{
  const path=statusPath(cid,row.status_id);
  if(!existsSync(path))return false;
  const current=readStatus(path),p=current.personal;
  if(!p||p.scope!==row.personal?.scope||(p.blocked&&blocked!==null)||p.recipient&&p.recipient!==key)return false;
  if(!p.recipient||blocked!==undefined)writeStatus({...current,personal:{...p,recipient:key,blocked:blocked??undefined}});
  return true;
 });
}

/** The service accepted this event: remove it (and only it) from the status. Idempotent. */
export function acknowledgeStatusNotification(statusId: string, eventId: string, op: StatusNotificationEvent['op']): void {
  const found = findStatus(statusId);
  if (!found) return;
  const cid = found.author.identity_cid;
  withSynchronousFileLock(authorLock(cid), () => acknowledgeLocked(cid, statusId, eventId, op));
}

function acknowledgeLocked(cid: string, statusId: string, eventId: string, op: StatusNotificationEvent['op']) {
  const path = statusPath(cid, statusId);
  if (!existsSync(path)) return;
  const current = readStatus(path);
  const events = current.notification_events ?? [];
  const index = events.findIndex(event => event.eventId === eventId && event.op === op);
  if (index < 0) return;
  // A send still waiting when its own resolve is accepted is withdrawn with it: sent later, nothing would end it.
  const rest = events.filter((event, i) => i !== index && !(op === 'resolve' && i < index && event.op === 'send' && event.eventId === eventId));
  const { notification_events: _events, ...base } = current;
  writeStatus(rest.length ? { ...base, notification_events: rest } : base);
}

/** Only acknowledge the exact resolves accepted for these captured rows. */
export function acknowledgeResolves(rows: StatusRecord[]): void {
  const groups = new Map<string, StatusRecord[]>();
  for (const row of rows) {
    const cid = canonicalCid(row.author.identity_cid);
    if (!knownStatusId(row.status_id)) invalid('unknown status ID');
    if (!groups.has(cid)) groups.set(cid, []);
    groups.get(cid)!.push(row);
  }
  for (const [cid, group] of groups) withSynchronousFileLock(authorLock(cid), () => {
    for (const row of group) acknowledgeLocked(cid, row.status_id, row.notification_events![0]!.eventId, 'resolve');
  });
}

/** Any status by ID, from any author; `undefined` when absent. */
export function findStatus(statusId: string): StatusRecord | undefined {
  if (!knownStatusId(statusId)) return undefined;
  const permission = PERMISSION_STATUS_ID.exec(statusId);
  for (const cid of permission ? [permission[1]!] : authors()) {
    const path = statusPath(cid, statusId);
    if (existsSync(path)) return readStatus(path);
  }
  return undefined;
}

/** Every retained status of one author, oldest first. */
export function listAuthorStatuses(identityCid: string): StatusRecord[] {
  const cid = canonicalCid(identityCid);
  return authorStatusFiles(cid).flatMap(path => {
    try { return [readStatus(path)]; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  }).sort((a, b) => a.created_at.localeCompare(b.created_at) || a.status_id.localeCompare(b.status_id));
}

/** Every retained status, oldest first. */
export function listAllStatuses(): StatusRecord[] {
  return authors().flatMap(listAuthorStatuses)
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.status_id.localeCompare(b.status_id));
}

/** Mission deletion removes only the statuses associated with that mission, also questions others asked about it; the authors' other statuses stay. */
export function deleteTaskStatuses(taskId: string): number {
  let removed = 0;
  for (const cid of authors()) {
    withSynchronousFileLock(authorLock(cid), () => {
      for (const path of authorStatusFiles(cid)) {
        let record: StatusRecord;
        try { record = readStatus(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
        if (record.task_id !== taskId && record.about?.task_id !== taskId) continue;
        // The card's own traces first: an interrupted deletion then finds the record again.
        dropCard(record);
        rmSync(path, { force: true }); removed++;
      }
      for (const name of readdirSync(authorDir(cid)).filter(name => name.startsWith('.repeat-')))
        if (readRepeat(join(authorDir(cid), name)).task_id === taskId) rmSync(join(authorDir(cid), name), { force: true });
    });
  }
  return removed;
}

/** The Owner deleting an agent's data removes all of its statuses. */
export function deleteAuthorStatuses(identityCid: string): void {
  const cid = canonicalCid(identityCid);
  withSynchronousFileLock(authorLock(cid), () => rmSync(authorDir(cid), { recursive: true, force: true }));
}

// ── Harness permission requests ─────────────────────────────────────────────
// Written only by the requesting role's runner, from its own conversation's permission records. The status mirrors the
// native request (identity, title, options) and its native resolution; it never decides anything itself.

/**
 * The status ID's generation part. A managed runner's generation is used as it is (its IDs are unchanged); a longer one
 * (a native conversation's `native-conversation:<cid>[:<generation>]`) is represented by a compact digest. The ID is
 * opaque: the status keeps the full generation in `permission.session_generation`, which answers are checked against.
 */
const generationToken = (generation: string) => /^[A-Za-z0-9-]{1,64}$/.test(generation) ? generation
  : 'g-' + createHash('sha256').update(generation).digest('hex').slice(0, 40);
export const permissionStatusId = (cid: string, generation: string, permissionId: string) => `permission:${cid}:${generationToken(generation)}:${permissionId}`;

/** A request became pending: one status and one push (until resolved). Idempotent; the first record wins. */
export function recordPermissionRequest(binding: StatusAuthorBinding, input: PermissionRequestInput, options: { suppressTelegram?: boolean } = {}): StatusRecord {
  const cid = canonicalCid(binding.identityCid);
  const id = permissionStatusId(cid, input.sessionGeneration, input.permissionId);
  if (!PERMISSION_STATUS_ID.test(id)) invalid('invalid permission identity');
  return withSynchronousFileLock(authorLock(cid), () => {
    const path = statusPath(cid, id);
    if (existsSync(path)) return readStatus(path);
    // The harness's own title, exactly as supplied (a Codex title can be the whole command); only push previews clip.
    const title = input.title?.trim() ? input.title : 'Permission request';
    const record: StatusRecord = {
      version: 1, status_id: id, source: 'fleet', kind: 'permission',
      author: { identity_cid: cid, role: binding.role, ...(binding.displayName ? { display_name: binding.displayName } : {}) },
      ...(binding.taskId ? { task_id: binding.taskId } : {}),
      revision: 1, title, body: '', attachments: [], state: 'active',
      permission: {
        session_generation: input.sessionGeneration, permission_id: input.permissionId,
        ...(input.toolCallId ? { tool_call_id: input.toolCallId } : {}),
        options: input.options.map(option => ({ option_id: option.optionId, name: option.name, kind: option.kind,
          ...(typeof option.scope === 'string' && option.scope ? { scope: option.scope.slice(0, 300) } : {}), ...(option.input === true ? { input: true as const } : {}) })),
        ...(input.more === true ? { more: true as const } : {}),
        requested_at: input.requestedAt,
      },
      notification_events: [{ op: 'send', eventId: id, delivery: 'until-resolved' }],
      created_at: input.requestedAt, updated_at: input.requestedAt,
    };
    const channel = statusChannel();
    const routed = channel && input.requestedAt >= channel.since;
    if (routed) { record.telegram_only = true; delete record.notification_events; }
    writeStatus(record);
    if (channel && routed && !options.suppressTelegram) void sendTelegram(channel, statusMessage(record, channel));
    return record;
  });
}

/** The harness resolved the request: the status ends with that outcome and its notification is resolved. Idempotent. */
/** The reason recorded when a request's session generation ended without any native resolution being found. */
export const SESSION_ENDED_REASON = 'the session ended while this request was pending';
const syntheticEnding = (status: StatusRecord) => status.permission?.resolution?.decision_source === 'automatic'
  && status.permission.resolution.reason === SESSION_ENDED_REASON;

/**
 * Record the request's end. The first native resolution wins; a native resolution found later also replaces a
 * synthetic "session ended" (the history it came from was incomplete), without another push or resolve.
 */
export function recordPermissionResolution(identityCid: string, input: PermissionResolutionInput): StatusRecord | undefined {
  const cid = canonicalCid(identityCid);
  const id = permissionStatusId(cid, input.sessionGeneration, input.permissionId);
  if (!PERMISSION_STATUS_ID.test(id)) return undefined;
  return withSynchronousFileLock(authorLock(cid), () => {
    const path = statusPath(cid, id);
    if (!existsSync(path)) return undefined;
    const current = readStatus(path);
    const resolution = { decision: input.decision, decision_source: input.decisionSource,
      ...(input.optionId ? { option_id: input.optionId } : {}), ...(input.reason ? { reason: input.reason } : {}), at: input.at };
    if (current.state === 'closed') {
      const native = !(input.decisionSource === 'automatic' && input.reason === SESSION_ENDED_REASON);
      if (!native || !syntheticEnding(current)) return current;
      const corrected: StatusRecord = { ...current, closed: { reason: input.reason ?? input.decision, at: input.at },
        updated_at: new Date().toISOString(), permission: { ...current.permission!, resolution } };
      writeStatus(corrected);
      return corrected;
    }
    const closed: StatusRecord = {
      ...current, state: 'closed', closed: { reason: input.reason ?? input.decision, at: input.at }, updated_at: input.at,
      permission: { ...current.permission!, resolution },
      ...(current.telegram_only ? {} : { notification_events: [...(current.notification_events ?? []), { op: 'resolve' as const, eventId: id }] }),
    };
    writeStatus(closed);
    return closed;
  });
}

