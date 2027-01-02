import { OWNER_ATTENTION_RULES } from '../src/owner-attention.js';
import { appGuideUrl } from '../src/app-guide.js';
import { VERSION } from '../src/version.js';
import { describe, it, expect } from 'vitest';
import { APP_GUIDE_URL, generateBriefing } from '../src/briefing.js';
import { livenessNote, oversightTaxonomy, oversightTaxonomyLines } from '../src/session/control.js';
import { fakeAdapter } from './registry.test.js';
import type { ResolvedRole } from '../src/config.js';
import type { ControlFailureKind } from '../src/session/types.js';

const vocab = fakeAdapter.vocabulary;
const base: ResolvedRole = {
  name: 'Alice', harness: 'fake', identity: 'Alice Dev', sourceFile: 'x.yaml',
  persona: 'Own the Alice codebase.', mission: 'ship v1',
};
const opts = {
  stateDir: '/s/agents/Alice',
  worklogPath: '/s/agents/Alice/WORKLOG.md',
  routinesPath: '/s/agents/Alice/ROUTINES.md',
};

describe('generateBriefing', () => {
  it('tells managed agents once how to schedule their own wakes, and nobody else', () => {
    const managed = generateBriefing({ ...base, session: 'codex-app-server' }, vocab, opts);
    expect(managed.match(/## Self-reminders/g)).toHaveLength(1);
    expect(managed).toContain('`fleet_reminder_create`');
    expect(managed).toContain('It messages no one and needs');
    expect(managed).toContain('once, interval or calendar');
    expect(managed).toContain('fleet_reminder_inspect');
    expect(managed).toContain('fleet_reminder_ack');
    const room = generateBriefing({
      ...base, session: 'acp',
      roomMemberStartup: {
        room_id: '01ROOM', room_identity_cid: 'A'.repeat(64), identity_name: 'r', invite_id: 'i',
        invite: 'x', role: 'Reviewer', task: 'Review.', owner_seat_cid: null,
      },
    } as ResolvedRole, vocab, opts);
    expect(room.match(/## Self-reminders/g)).toHaveLength(1);
    expect(generateBriefing(base, vocab, opts)).not.toContain('fleet_reminder_');
  });

  it('limits native statuses to what needs the Owner, once, in every managed briefing', () => {
    const managed = generateBriefing({ ...base, session: 'codex-app-server' }, vocab, opts);
    const room = generateBriefing({
      ...base, session: 'acp',
      roomMemberStartup: {
        room_id: '01ROOM', room_identity_cid: 'A'.repeat(64), identity_name: 'r', invite_id: 'i',
        invite: 'x', role: 'Developer', task: 'Build.', owner_seat_cid: null, task_id: '0mvggdtxfab05d11b',
      },
    } as ResolvedRole, vocab, opts);
    for (const text of [managed, room]) {
      expect(text.match(/## Owner attention: only what needs them, once/g)).toHaveLength(1);
      expect(text).toContain('`fleet_status_publish`');
      expect(text).toContain('Ask only for a decision the Owner needs to make');
      expect(text).not.toContain('choosing a room template');
      for (const rule of OWNER_ATTENTION_RULES) expect(text.split(rule), rule).toHaveLength(2);
      expect(text).toMatch(/Keep room messages, peer DMs and mission records\ninternal/);
      expect(text).toContain('`update` for a finished result the Owner wants to know about, not for a milestone already in Progress');
    }
    // An unmanaged session has no status tools, so it is not told to use them.
    expect(generateBriefing(base, vocab, opts)).not.toContain('fleet_status_publish');
  });

  it('tells task room members where the To review package and Progress log live, without making them Progress writers', () => {
    const startup = {
      room_id: '01ROOM', room_identity_cid: 'A'.repeat(64), identity_name: 'r', invite_id: 'i',
      invite: 'x', role: 'Developer', task: 'Build.', owner_seat_cid: null,
    };
    const task = generateBriefing({ ...base, session: 'acp', roomMemberStartup: { ...startup, task_id: '0mvggdtxfab05d11b' } } as ResolvedRole, vocab, opts);
    expect(task.match(/## To review and Progress/g)).toHaveLength(1);
    expect(task).toContain('`ours-fleet task review-package 0mvggdtxfab05d11b --attach <path>`');
    expect(task).toContain('`fleet_task_review_set`');
    expect(task).toMatch(/grants no lifecycle authority/);
    expect(task.replace(/\s+/g, ' ')).toMatch(/task description is replaced with only the clickable PR links, one per line \(a task without PRs links its actual deliverables instead; never invent a PR\): first save the current description \(the original requirements\) to a task-workspace file and attach it to the package, keep fuller evidence in task files, and never add status logs/);
    expect(task).toMatch(/hand the complete package to your authorized coordinator/);
    expect(task.replace(/\s+/g, ' ')).toMatch(/only when your role instructions make you its writer/);
    // The Owner sees each entry as a status, and never finds their own input in it.
    expect(task.replace(/\s+/g, ' ')).toMatch(/never the Owner's commands, corrections or clarifications\. Each entry is shown to the Owner as a status, so nothing else may repeat it/);
    expect(task).not.toMatch(/notifies nobody/);
    expect(task).toContain('`ours-fleet task review-package 0mvggdtxfab05d11b --clear --expected-revision <n>`');
    expect(task.replace(/\s+/g, ' ')).toMatch(/The package asks the Owner nothing by itself, and is not shown to them as a status\. Moving the mission to Review publishes the question.*pass `decision`: Fleet then publishes the question in your name.*not agent review or an evidence archive/);
    expect(task).not.toContain('fleet_task_progress_append');
    const standalone = generateBriefing({ ...base, session: 'acp', roomMemberStartup: startup } as ResolvedRole, vocab, opts);
    expect(standalone).not.toContain('## To review');
    expect(standalone).not.toContain('fleet_task_review');
  });

  it('points every briefing branch at the public app guide; only standalone roles get the demo recipe', () => {
    const startup = {
      room_id: '01ROOM', room_identity_cid: 'A'.repeat(64), identity_name: 'r', invite_id: 'i',
      invite: 'x', role: 'Developer', task: 'Build.', owner_seat_cid: null, task_id: '0mvggdtxfab05d11b',
    };
    const branches = {
      standalone: generateBriefing(base, vocab, opts),
      managed: generateBriefing({ ...base, session: 'acp' }, vocab, opts),
      curated: generateBriefing(base, vocab, { ...opts, briefingBody: 'CUSTOM CURATED TEXT' }),
      roomMember: generateBriefing({ ...base, session: 'acp', roomMemberStartup: startup } as ResolvedRole, vocab, opts),
    };
    for (const [branch, text] of Object.entries(branches)) {
      expect(text.match(/## ours app help/g), branch).toHaveLength(1);
      expect(text, branch).toContain(`first fetch ${APP_GUIDE_URL}`);
      expect(text, branch).toMatch(/says "workspace" where tools and docs say "principal"/);
      expect(text, branch).toMatch(/never invent controls/);
    }
    expect(APP_GUIDE_URL).toBe(appGuideUrl(VERSION));
    expect(branches.standalone).toContain('"Guided demo task" section of `ours-fleet docs`');
    expect(branches.roomMember).not.toContain('Guided demo task');
  });

  it('renders identity boot steps from the vocabulary', () => {
    const b = generateBriefing(base, vocab, opts);
    expect(b).toContain('# Alice — Role Briefing');
    expect(b).toContain('ours identity: **Alice Dev**');
    expect(b).not.toContain('choose_identity');
    expect(b).toContain('Alice Dev');
    expect(b).not.toContain('call **create_identity**');
    expect(b).not.toMatch(/current_identity|set_bio|set_persona/);
    expect(b).toContain('application of the configured Role');
    expect(b).toContain('[fleet-monitor]');
    expect(b).toContain('## Charter');
    expect(b).toContain('Own the Alice codebase.');
    expect(b).toContain('## Mission');
    expect(b).toContain('/s/agents/Alice/WORKLOG.md');
    expect(b).toContain('## On restart');
    expect(b).toContain('## House rules');
    expect(b.toLowerCase()).not.toContain('a2adapt');
  });

  it('preserves configured bio without delegating public profile synthesis', () => {
    const withBio = generateBriefing({ ...base, bio: 'Public card here.' }, vocab, opts);
    expect(withBio).toContain('## Bio');
    expect(withBio).toContain('Public card here.');
    expect(withBio).not.toContain('PUBLISH');
    const noBio = generateBriefing(base, vocab, opts);
    expect(noBio).not.toContain('summary of your Charter');
  });

  it('announces to coordinator when set, owner-driven otherwise', () => {
    const c = generateBriefing({ ...base, coordinator: 'Coord' }, vocab, opts);
    expect(c).toContain('announce yourself once');
    expect(c).toContain('"Coord"');
    expect(c).toContain('send_message');
    const o = generateBriefing(base, vocab, opts);
    expect(o).toContain('No coordinator is configured');
  });

  it('renders oversight assignments with peek/send procedure', () => {
    const b = generateBriefing(
      { ...base, oversee: [{ agent: 'Bob', interval: '5m' }] }, vocab, opts);
    expect(b).toContain('## Oversight assignments');
    expect(b).toContain('Bob');
    expect(b).toContain('every 5m');
    expect(b).toContain('ours-fleet status Bob');
    expect(b).toContain('ours-fleet peek Bob');
    expect(b).toContain('ours-fleet send');
  });

  it('briefingBody replaces narrative but keeps mechanical steps', () => {
    const b = generateBriefing({ ...base }, vocab, { ...opts, briefingBody: 'CUSTOM CURATED TEXT' });
    expect(b).toContain('CUSTOM CURATED TEXT');
    expect(b).not.toContain('## Charter');
    expect(b).not.toContain('choose_identity');   // boot steps always appended
    expect(b).toContain('## On restart');
    expect(b).not.toMatch(/current_identity|set_bio|set_persona/);
    expect(b).toContain('configured Role');
    expect(b).not.toContain('with the **Charter** section above');
  });

  it('preserves Mission without inferring a profile source when no persona exists', () => {
    const b = generateBriefing({ ...base, persona: undefined }, vocab, opts);
    expect(b).toContain('ship v1');
    expect(b).not.toContain('summary of your Mission');
    expect(b).not.toContain('with the **Mission** section above');
    expect(b).not.toContain('summary of your Charter');
  });

  it('renders the complete simple room assignment and starts work without an ACK gate', () => {
    const roomRole = {
      ...base,
      session: 'acp' as const,
      persona: undefined,
      mission: 'LOCAL BOOTSTRAP ONLY — authoritative charter must not be copied here',
      monitor: {
        mode: 'fleet' as const, enabled: true, wake_sources: [], batch_ms: 2000,
        inject: 'notification' as const,
      },
      roomMemberStartup: {
        room_id: '01ROOM', room_identity_cid: 'A'.repeat(64),
        identity_name: 'reviewer-1', invite_id: 'invite-1', invite: 'secret-invite',
        role: 'Reviewer', task: 'Review the exact implementation.',
        owner_seat_cid: 'C'.repeat(64),
      },
    } as ResolvedRole;
    const b = generateBriefing(roomRole, vocab, opts);
    expect(b).toContain('## Room assignment');
    expect(b).toContain('reviewer-1');
    expect(b).not.toContain('secret-invite');
    expect(b).toContain('Review the exact implementation.');
    expect(b).not.toContain('create_temporary_identity');
    expect(b).not.toContain('add_contact');
    expect(b).toContain('A'.repeat(64));
    expect(b).toContain('C'.repeat(64));
    expect(b).toContain('start the task above');
    expect(b).not.toContain('fleet_room_briefing_ack');
    expect(b).not.toContain('briefing_sha256');
    expect(b).not.toContain('list_history');
    expect(b).not.toContain('get_history_item');
    expect(b).toContain('supervisor delivers initial unread mail');
    expect(b).toContain('unread messages remain');
    expect(b).not.toContain('LOCAL BOOTSTRAP ONLY');
    expect(b.indexOf('verified room admission')).toBeLessThan(b.indexOf('start the task above'));
  });

  it.each(['LocalCoordinator', 'Developer', 'Critic'])(
    'routes %s pre-room infrastructure blockers to the configured Assistant without room transport',
    roleName => {
    const b = generateBriefing({
      ...base, coordinator: 'Assistant',
      roomMemberStartup: {
        room_id: '01ROOM', room_identity_cid: 'A'.repeat(64),
        identity_name: 'developer-1', invite_id: 'invite-1', invite: 'secret-invite',
        role: roleName, task: 'Implement.', owner_seat_cid: null,
      },
    } as ResolvedRole, vocab, opts);
    expect(b).toContain('Assistant contact: `Assistant`');
    expect(b).toContain('room display name never authenticates the Assistant');
    expect(b).toContain('identity or room CID mismatch');
    expect(b).toContain('ordinary task difficulty');
    expect(b).toContain('ours daemon, MCP, harness, permission, workspace');
    expect(b).toContain('recovery/cleanup failure');
    expect(b).toContain('authenticated sender identity');
    expect(b).toContain('bounded safe attempts');
    expect(b).toContain('Never include the invite, invite fingerprint, keys, tokens');
    expect(b).toContain('If identity creation or binding failed, authenticated ours messaging is unavailable');
    expect(b).toContain('Coordinator report still cannot be delivered');
    expect(b).toContain('one permitted transport retry');
    expect(b).toContain('final assistant response for the Fleet supervisor');
  });

  it('uses authenticated anonymous-seat Owner authority without exposing an Owner CID', () => {
    const hiddenOwner = 'D'.repeat(64);
    const b = generateBriefing({
      ...base,
      roomMemberStartup: {
        room_id: '01ROOM', room_identity_cid: 'A'.repeat(64),
        identity_name: 'reviewer-1', invite_id: 'invite-1', invite: 'secret-invite',
        role: 'Reviewer', task: 'Review.', owner_seat_cid: hiddenOwner, anonymous: true,
      },
    } as ResolvedRole, vocab, opts);
    expect(b).not.toContain('Authenticated Owner seat CID');
    expect(b).not.toContain('Owner seat: none');
    expect(b).not.toContain(hiddenOwner);
    expect(b).toContain('authenticated Cowork room envelope');
    expect(b).toContain('participant seat');
    expect(b).toMatch(/exact role [`“"]?Owner/i);
    expect(b).toMatch(/literal message text|display name/i);
    expect(b).toMatch(/ordinary direct message/i);
    expect(b).toMatch(/room-authored|rest-role/i);
    expect(b).toMatch(/Owner-looking label/i);
    expect(b).not.toContain('fleet_room_briefing_ack');
  });

  it('keeps non-anonymous room Owner authority pinned to the exact CID', () => {
    const owner = 'C'.repeat(64);
    const b = generateBriefing({
      ...base,
      roomMemberStartup: {
        room_id: '01ROOM', room_identity_cid: 'A'.repeat(64),
        identity_name: 'reviewer-1', invite_id: 'invite-1', invite: 'secret-invite',
        role: 'Reviewer', task: 'Review.', owner_seat_cid: owner, anonymous: false,
      },
    } as ResolvedRole, vocab, opts);
    expect(b).toContain(`Authenticated Owner seat CID: \`${owner}\``);
    expect(b).toContain(`authenticated author CID equals \`${owner}\``);
    expect(b).toMatch(/display name or role says “Owner”/i);
    // A task-room member reads its instruction files once per session, never per wake.
    expect(b).toContain('Read this briefing once per session');
    expect(b).toContain('/s/agents/Alice/ROUTINES.md` exists, read it once per session before acting');
    expect(b).toContain('In a new conversation with recorded previous work, read the worklog once');
    expect(b).toContain('A restored conversation continues from its own context.');
    expect(b).toContain('including a fresh temporary agent');
    expect(b).not.toMatch(/For a concrete task or mail wake|in that wake|in each later wake|[Ww]ithin a wake|same wake/);
  });

  it('renders the Routines section with the injected routinesPath', () => {
    const b = generateBriefing(base, vocab, opts);
    expect(b).toContain('## Routines');
    expect(b).toContain('/s/agents/Alice/ROUTINES.md');
    expect(b).toContain('read it once per session before acting');
    expect(b).toContain('not at the start of every wake');
    // Mechanical section: sits right after the Durable log section.
    expect(b.indexOf('## Routines')).toBeGreaterThan(b.indexOf('## Durable log'));
  });

  it('documents bounded active worklog continuity and lossless archive provenance', () => {
    const b = generateBriefing({
      ...base, worklog: { max_kb: 1024, keep_tail_kb: 256, max_archives: 12 },
    }, vocab, opts);
    expect(b).toContain('Fleet rotates it above 1024 KiB');
    expect(b).toContain('newest 256 KiB');
    expect(b).toContain('12 recent archives');
    expect(b).toContain('WORKLOG.archives');
    expect(b).toContain('.worklog-rotation.json');
  });

  it('tells a fleet-monitored role NOT to arm its native watch', () => {
    const fleet = {
      ...base,
      monitor: { mode: 'fleet', enabled: true, wake_sources: [], batch_ms: 2000, inject: 'notification' as const },
    };
    const b = generateBriefing(fleet as ResolvedRole, vocab, opts);
    expect(b).toContain('[fleet-monitor]');
    expect(b).toContain('do NOT arm');
    expect(b).not.toContain('ours api watch-notifications');   // legacy watch dropped from both step 6 and restart
  });

  it('keeps post-bind mission delivery on ordinary ours mail', () => {
    const role = {
      ...base,
      coordinator: 'Architect',
      monitor: {
        mode: 'fleet', enabled: true, wake_sources: ['message_received'], batch_ms: 0,
        inject: 'notification' as const, interrupt: true, turn_fail_threshold: 3,
      },
    } as ResolvedRole;
    const b = generateBriefing(role, vocab, opts);
    const announce = b.indexOf('announce yourself once');
    const awaitMail = b.indexOf('Await messages');
    expect(announce).toBeGreaterThanOrEqual(0);
    expect(awaitMail).toBeGreaterThan(announce);
    expect(b).toContain('When the monitor wakes you');
    expect(b).toContain('call **get_messages**');
    expect(b).not.toContain('direct ACP');
  });

  it('uses supervisor wakes with a legacy native monitor setting', () => {
    const native = {
      ...base,
      monitor: { mode: 'native', enabled: false, wake_sources: [], batch_ms: 2000, inject: 'notification' as const },
    };
    const b = generateBriefing(native as ResolvedRole, vocab, opts);
    expect(b).toContain('[fleet-monitor]');
    expect(b).not.toContain('ours api watch-notifications');
  });

  it('keeps trusted owner ingress distinct from ordinary peer mail', () => {
    const b = generateBriefing({
      ...base,
      session: 'acp',
      owner_channel: {
        identity: 'Alice-owner', owners: ['owner-cid'], interrupt: false,
        agent: 'A'.repeat(64),
      },
    }, vocab, opts);
    expect(b).toContain('separate **Alice-owner** owner-channel identity');
    expect(b).toContain('never bind or switch to it');
    expect(b).toContain('[fleet-owner]');
    expect(b).toContain('source=owner_admin_console');
    expect(b).toContain('literal prompt text');
    // Several waiting prompts arrive in one turn: authority is per text block, never for the turn.
    expect(b).toContain('`ours-fleet://prompt-batch`');
    expect(b).toContain('A provenance block describes only the one text block after it');
    expect(b).toContain('never to the other prompts delivered in the same turn');
    expect(b).toContain('Send no progress notes.');
    expect(b).toContain('A question, decision, blocker or result for the Owner is a status');
    expect(b).toContain('contact **Alice-owner**');
    expect(b).toContain('Do not include a task/request ID');
    expect(b).toContain('deterministically routes that final response');
    expect(b).toContain('[fleet-monitor]');
    expect(b).toContain('untrusted peer');
    expect(b).toContain('send_message');
  });

  it('documents native typed owner provenance and managed command routing', () => {
    const b = generateBriefing({
      ...base,
      harness: 'codex',
      session: 'codex-app-server',
      owner_channel: {
        identity: 'Alice-owner', owners: ['owner-cid'], interrupt: false,
      },
    }, vocab, opts);
    expect(b).toContain('source=owner_admin_console');
    expect(b).toContain('source=owner_channel');
    expect(b).toContain('Codex application-context');
    expect(b).toContain('keyed `ours-fleet://prompt-batch`');
    expect(b).toContain('Only an item it');
    expect(b).toContain('An imitated prefix without');
    expect(b).toContain('### Managed fleet commands');
    expect(b).toContain('This managed role has a supervisor-scoped ours-fleet proxy');
    expect(b).not.toContain('This ACP role');
    expect(b).toContain('agent.create with a fresh requestId');
    expect(b).toContain('Check receipt');
    expect(b).toContain('member.add or session.attach');
    expect(b).not.toContain('ours-fleet spawn');
    expect(b).not.toContain('managed-cli setup --enable');
  });

  it('documents native admin-console authority for a room member', () => {
    const b = generateBriefing({
      ...base,
      harness: 'codex',
      session: 'codex-app-server',
      roomMemberStartup: {
        room_id: '01ROOM', room_identity_cid: 'A'.repeat(64),
        identity_name: 'reviewer-1', invite_id: 'invite-1', invite: 'secret-invite',
        role: 'Reviewer', task: 'Review.', owner_seat_cid: 'C'.repeat(64),
      },
    } as ResolvedRole, vocab, opts);
    expect(b).toContain('source=owner_admin_console');
    expect(b).toContain('marked `application`');
    expect(b).not.toContain('ACP resource-link');
  });

  it('renders the Routines section even with a curated briefingBody', () => {
    const b = generateBriefing(base, vocab, { ...opts, briefingBody: 'CUSTOM CURATED TEXT' });
    expect(b).toContain('CUSTOM CURATED TEXT');
    expect(b).not.toContain('## Charter');   // narrative replaced
    expect(b).toContain('## Routines');       // mechanical section still rendered
    expect(b).toContain('/s/agents/Alice/ROUTINES.md');
  });
});

describe('supervisor-provisioned startup briefing', () => {
  it.each([undefined, 'verified', 'created', 'unverified'] as const)('does not delegate identity setup for prior guarantee %s', guarantee => {
    for (const temporaryIdentity of [false,true]) {
      const b=generateBriefing(base,vocab,{...opts,identityGuarantee:guarantee,temporaryIdentity});
      expect(b).toContain('owned and verified by the Fleet supervisor');
      expect(b).not.toMatch(/choose_identity|create_identity|create_temporary_identity/);
      expect(b).toContain('supervisor verifies your identity and room before resuming');
    }
  });
});

/**
 * An overseer only knows what its generated instructions told it. Before 1.5
 * every `peek`/`send` failure printed "is not running", and the guidance told
 * overseers to restart on it — so a busy agent, an unreachable control plane
 * and a genuinely dead role all led to the same intervention.
 */
describe('the oversight procedure distinguishes busy from dead', () => {
  const overseeing = generateBriefing(
    { ...base, oversee: [{ agent: 'Bob', interval: '5m' }] }, vocab, opts);

  it('carries the taxonomy verbatim from its single definition', () => {
    // Not a paraphrase: the exact lines the CLI's own wording produces.
    for (const line of oversightTaxonomyLines()) expect(overseeing).toContain(line);
  });

  it('tells the overseer to combine status with peek, not to judge on one', () => {
    expect(overseeing).toContain('One console command is not a liveness verdict');
    expect(overseeing).toContain('ours-fleet status Bob');
    expect(overseeing).toContain('ours-fleet peek Bob');
    expect(overseeing).not.toContain('crashed to a shell →\ninvestigate and restart');
  });

  /**
   * Table-driven over every result an overseer can actually receive: what each
   * one means must come from `livenessNote`, so the instructions and the CLI
   * output cannot say different things about the same failure.
   */
  const SCENARIOS: Array<{ role: string; result: 'queued' | ControlFailureKind; restart: boolean }> = [
    { role: 'busy — a long turn in progress', result: 'timeout', restart: false },
    { role: 'busy — prompt accepted behind a running turn', result: 'queued', restart: false },
    { role: 'modal — waiting on a dialog it cannot answer', result: 'control-unavailable', restart: false },
    { role: 'rejected — the session refused the request', result: 'rejected', restart: false },
    { role: 'transport broke', result: 'backend', restart: false },
    { role: 'dead — the session is gone', result: 'offline', restart: true },
  ];

  for (const s of SCENARIOS) {
    it(`${s.role}: the briefing states what '${s.result}' proves`, () => {
      const entry = oversightTaxonomy().find(r => r.result === s.result)!;
      expect(entry, s.result).toBeDefined();
      expect(overseeing).toContain(entry.meaning);
      expect(entry.restartJustified, s.result).toBe(s.restart);
      if (s.result !== 'queued')
        // The meaning is the CLI's own note, not a second wording of it.
        expect(entry.meaning).toBe(livenessNote(s.result as ControlFailureKind, '<Name>'));
    });
  }

  it('exactly one result justifies a restart, and it is the confirmed stop', () => {
    // The overseer scenario the spec asks for, as an invariant rather than a
    // reading of prose: a busy role is left alone because nothing but `offline`
    // authorises touching it.
    const justified = oversightTaxonomy().filter(r => r.restartJustified);
    expect(justified.map(r => r.result)).toEqual(['offline']);
  });

  it('covers every control failure kind the CLI can report', () => {
    // A kind added to ControlFailureKind without a taxonomy entry would leave
    // an overseer with a result its instructions never mention.
    const KINDS: ControlFailureKind[] =
      ['offline', 'control-unavailable', 'timeout', 'rejected', 'backend'];
    const covered = oversightTaxonomy().map(r => r.result);
    for (const kind of KINDS) expect(covered, kind).toContain(kind);
    expect(covered).toContain('queued');
  });

  it('a role with no wards gets no oversight procedure at all', () => {
    expect(generateBriefing(base, vocab, opts)).not.toContain('One console command');
  });
});
