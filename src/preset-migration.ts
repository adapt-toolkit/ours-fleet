import {
  closeSync, constants, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync, chmodSync,
  fstatSync, utimesSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { canonicalJson } from './canonical-json.js';
import { parseFleetDocument } from './config-yaml.js';
import { packagedPresetRoot } from './preset-bootstrap.js';
import { loadConfig, splitRootFor } from './config.js';
import { listTemplates } from './rooms-tasks/templates.js';

/** Error code when the previous default coordinator Agent still needs migrate-assistant. */
export const ASSISTANT_MIGRATION_PENDING = 'ASSISTANT_MIGRATION_PENDING';

const STARTER_FINGERPRINTS: Readonly<Record<string, string>> = Object.freeze({
  Agent: '0673294fd59f62dd37468d8249231f1730261c9f8a92a60ef10d848115952c26',
  Architect: '08f658d44dda571847e164b3fae59118f5b142cafdb2443372b5c99a29d80bf0',
  Critic: 'd29bd5188ad7de360180f2e30d454f113267898b3de156c5c01787526cacb5a3',
  Developer: '7f70feddd6d2a70ccb844db19dde5b7596d97771d340b36be384a912e1ccf0f1',
  Secretary: '405a45e5be9ea19c80a9b0aa8a06c36d1db2428909e1ca7cf885ace65f6cd954',
  Tester: '87403335d194d98ee905bd005f0d90824f0cf49f8e1ebffbaaebb0d61f324c75',
});

const V3_ROLE_DEFAULT_FINGERPRINTS: Readonly<Record<string, string>> = Object.freeze({
  'roles/Agent.yaml': 'f3c739ee7e8e83787e34bf53e0a520f803fb722809c04b99f06c1ef27fd39063',
  'roles/Architect.yaml': '33e6723943acaf10a4f06f2c9c40644573e94b3835af030feec22867066637e7',
  'roles/Critic.yaml': '1b9bdbfa01049c2b9e35a82fcbe0c93d976823e19ec61c02e7a74f655f7ee5fd',
  'roles/Developer.yaml': '15316c13ab9862d394d1812482e92815a570d1e6c151cd8ec744e6cf37aa34c1',
  'roles/Secretary.yaml': '1339ccfafe88c3322370cf953c74d7a3f7d8e3dc51ff504ab1259409e41a0d49',
  'roles/Tester.yaml': 'e03ca047990f09776fd17e97e348bb8014cdaef6c0c2829a37884e5c471fb575',
  'agent_templates/Agent.yaml': '0673294fd59f62dd37468d8249231f1730261c9f8a92a60ef10d848115952c26',
  'agent_templates/Architect.yaml': '08f658d44dda571847e164b3fae59118f5b142cafdb2443372b5c99a29d80bf0',
  'agent_templates/Critic.yaml': 'd29bd5188ad7de360180f2e30d454f113267898b3de156c5c01787526cacb5a3',
  'agent_templates/Developer.yaml': '7f70feddd6d2a70ccb844db19dde5b7596d97771d340b36be384a912e1ccf0f1',
  'agent_templates/Secretary.yaml': '405a45e5be9ea19c80a9b0aa8a06c36d1db2428909e1ca7cf885ace65f6cd954',
  'agent_templates/Tester.yaml': '87403335d194d98ee905bd005f0d90824f0cf49f8e1ebffbaaebb0d61f324c75',
  'room_templates/single.yaml': 'f039eee04ff387642d172e972536e16311601d051691ed9faa091b614e82afbb',
  'room_templates/pair.yaml': '4bd145f5aba0edcec99e24c48792de5276d08eee0cd55f100f724aaa44cdaafb',
  'room_templates/team.yaml': '866202599f84b591336000b7b4278bc85754a82b7016cd2c82751af3b6e25116',
  'agents/Assistant.yaml': '35eb8c055c32262240c216bf57c6f85f8ac6c6ef5d3338587ea4ccf1f591c516',
});

// The revision-3 interactive generator selected purpose-specific Brains while
// bootstrap copied claude-default. These are exact semantic hashes of that
// generated form, not relaxed structural matches, so nearby user edits remain custom.
const V3_GENERATED_ROLE_DEFAULT_FINGERPRINTS: Readonly<Record<string, string>> = Object.freeze({
  'agent_templates/Agent.yaml': 'aa35d661b31f9d4408e208c946f5b669a21a02ecc2b96848478c426529a1507d',
  'agent_templates/Architect.yaml': 'f292e66df7b805f5fff0e9fbe0256e994ea4e3bd1b8429876f2f1360d27c50cd',
  'agent_templates/Critic.yaml': '9ef29e588c5d37d1fc1a3362e0e4b83bd806f41f5a34e1b04c92d57dce49334b',
  'agent_templates/Developer.yaml': 'ad5c56d92607867954649d342c71d68830c461772255229af9c53204fa2d2f3a',
  'agent_templates/Secretary.yaml': 'bfc229e01c42c9288cef7fb3706091ce5c369e77a797c7b14c6d76e930537c01',
  'agent_templates/Tester.yaml': '3733db187951353f855dc998f1dd1f66d883eb556a3e6431a7abf4e267f63071',
  'agents/Assistant.yaml': '70f90797899828c3669c3914e8f873314e48cb9502aff187d2f1fbc9177f6df9',
});

const V4_ROLE_DEFAULT_FINGERPRINTS: Readonly<Record<string, string>> = Object.freeze({
  'agent_templates/LocalCoordinator.yaml': 'f04a88b541e655e0039e4dc9834293b5180f6d488a473a6c51b50d0b72dae83b',
  'room_templates/team.yaml': 'accaa3569781f7acde3f15c89f447f4132f580f936513379c704aad27481e13f',
});

const V4_GENERATED_ROLE_DEFAULT_FINGERPRINTS: Readonly<Record<string, string>> = Object.freeze({
  'agent_templates/LocalCoordinator.yaml': 'cb7c83a835dde9d45bac42cadce2f196f561d2460321c690cdef435f7076f97f',
});

const V5_ROLE_DEFAULT_FINGERPRINTS: Readonly<Record<string, string>> = Object.freeze({
  'roles/LocalCoordinator.yaml': '52714be635060adca2bc7fe99c27c3184be6c78e3874a77e61a2fb135bac1278',
  'roles/Developer.yaml': '04278f325c366035e82d8e7f4aff72badb297eaf2fb5afae38a28a5aaf9260c9',
  'roles/Critic.yaml': 'bcb96c84534ca6fc466a8ee63f679785d347ed1cdf223efcc36ca5ed4ca7f3de',
  'agent_templates/LocalCoordinator.yaml': 'c59980ab7d94dad4d4961ba308cf62342291d8f1c57cf2faf900e80136fa2e7d',
  'agent_templates/Developer.yaml': '36f1d010a9c8591ae5ba422ef1ac26335b9f7f3382b6b8532844df754a56287e',
  'agent_templates/Critic.yaml': '7025b842e260a9c91ebc64dd3a11162a82b025b287457c6cb6f6c8964b38cdfd',
  'room_templates/single.yaml': '61051917b1f4f53a13687cc69d3f9ad98f1b02558f82b236b22aac942850395f',
  'room_templates/pair.yaml': 'a20b2145fa84e5d61266385e629892734b98fc61be9d0c7647c3778ec1bb40a8',
  'room_templates/team.yaml': 'c455f54a1f86106bfac7192299130dabfb91fa6179d2dedcc0573a384a902411',
});

const V5_GENERATED_ROLE_DEFAULT_FINGERPRINTS: Readonly<Record<string, string>> = Object.freeze({
  'agent_templates/LocalCoordinator.yaml': 'cb7c83a835dde9d45bac42cadce2f196f561d2460321c690cdef435f7076f97f',
  'agent_templates/Developer.yaml': 'fdd953aab72d042e62780dd273598745aae59521b39edf4876d7676bb7189c83',
  'agent_templates/Critic.yaml': '3e98a28f17876061cfadf984351aa59fdbe19629e514eff52c74546545c64a91',
});

// The packaged Coordinator role of revisions 8 and 9 addressed a named owner channel that a
// fresh installation does not have. Untouched copies adopt the current role; edited ones stay.
const OWNER_CHANNEL_COORDINATOR_FINGERPRINTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'roles/Coordinator.yaml': [
    '8c8ad28d9bb9ddf9dba8c5c9c7859f25edd8fa10ebf833e2340124a6e49583ec',
    'f0d8b169ad0a18051b57e5280b93cf01e05faa5c12f4e12bdf89973edf2ef58a',
  ],
});

// The packaged revision-10 LocalCoordinator continuity loop reread ROUTINES.md and the WORKLOG
// checkpoint on every 15-minute pass. Untouched copies adopt the current template; edited ones stay.
const REREADING_CONTINUITY_LOOP_FINGERPRINTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'agent_templates/LocalCoordinator.yaml': [
    '53889cd3987e25ca42be64ddcfa1cf46a73ab769070db144f5b7d86085734178',
  ],
});

// The packaged Developer, Critic and Engineer charters before they described one bounded
// self-reminder per peer wait. Untouched copies adopt the current text; edited ones stay.
const PEER_WAIT_REMINDER_FINGERPRINTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'roles/Developer.yaml': ['2884366ce02760d66d3edbaed2adc83f2959fd7906a7cd3b5a8b90cf601bc3e6'],
  'roles/Critic.yaml': ['998abdbc5159e8e1c26eb1ca09f9707b005ba1930bd5b7a4989c4d6893804c4a'],
  'roles/Engineer.yaml': ['a361453ad32cde08797cf90fff17a35bde1871ccea17389448b44398b45ccfa5'],
});

// The packaged revision-11 charters before task Progress and the self-contained To review handoff.
// Untouched copies adopt the current text; edited ones stay.
const REVIEW_PACKAGE_FINGERPRINTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'roles/Developer.yaml': ['cd2da8c9fb4d56b08c618221e38b9c8a2568a59b7d7ee6e44d0f6f55f9dc42e9'],
  'roles/Critic.yaml': ['b2576fe4b9501581e874daa40b77e0379220c855a76d0fd80945e9fc42e08131'],
  'roles/Engineer.yaml': ['dc99a42f64c4bc2c5073917f4552a366a0ab95c24bdde9e13d66320d68edac1b'],
  'roles/LocalCoordinator.yaml': ['1a4c7613de0c374ac49ede31b312fcfd3f4a08d31316cf8dda10e46f25844e03'],
  'roles/Coordinator.yaml': ['1fa72470f37330a96debdfa6a64004280edcf318fafd5f6a5065a06ee7e87acc'],
  'agent_templates/LocalCoordinator.yaml': ['931908da43df7c85dd2b106c99c765a3aeb4a97361fa00ce110e3ac93221ce32'],
});

// The packaged revision-12 charters before the 400-character Progress rules, the single Progress
// writer and the current-request To review lifecycle with clear. Untouched copies adopt the current
// text; edited ones stay.
const CURRENT_REQUEST_FINGERPRINTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'roles/Developer.yaml': ['684b4cb278b92746ba3abe29523adb9ab585e0831f8519b17bc17f41a3e992a4'],
  'roles/Critic.yaml': ['b5b1d00074e6540160b14da256609b42600fa7d94ba776f8d5e7b42771669c41'],
  'roles/Engineer.yaml': ['79991291c354229a71cdbd7191ad132ea91499b5326b1386c7abe8ce1444f714'],
  'roles/LocalCoordinator.yaml': ['0fdbb9b56fedcf1897ad8044d6d88eaefcd5ccc48176860da3f7a1efe22da51d'],
  'roles/Coordinator.yaml': ['c9038f3e33068058884e2ae52f6d569c22c4d56fcdb345e9381866c6de38d9a9'],
});

// The packaged revision-13 Agent Templates and the coordinator Agent (then FleetCoordinator) before D6 retired `permissions.unattended`
// (every permission request now waits for the Owner). Untouched copies adopt the current text; edited ones
// stay, and their retired key is accepted, ignored and warned about at startup.
const UNATTENDED_RETIREMENT_FINGERPRINTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'agent_templates/LocalCoordinator.yaml': ['55ec7d79287e191937d08698ee801e147d376b5d46407d49594e25e6f056828c'],
  'agent_templates/Developer.yaml': ['3c3f80fa5dbeae805f171e2bf22111e632f19906bfe1ae32eb071392fce58a1d'],
  'agent_templates/Critic.yaml': ['bd8e70decd2c9a389e9c93aa9b61ae1941e23203518a474e30fb2d62014bcae9'],
  'agent_templates/Engineer.yaml': ['9b784c8be4cc1dec96501351c645124da862ebf603ea251851c23cae1725e463'],
  'agents/Assistant.yaml': ['fd72781a253afb356be34a287a09965e1bb6855954fe4d1b398b54269a1d5cd6'],
});

// The packaged revision-14 Coordinator before it asked the Owner for the room template as a native
// question status. Untouched copies adopt the current text; edited ones stay.
const STATUS_FIRST_FINGERPRINTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'roles/Coordinator.yaml': ['8343197182c7396479f45ed5e0d49bda86c2da4c6959a1d8dc68cf143d0769cf'],
});

// The packaged charters, Agent Templates and Room Templates before the default coordinator Agent
// became `Assistant` (they named "Fleet Coordinator" and `coordinator: FleetCoordinator`). Untouched
// copies adopt the current text; edited ones stay. The Agent itself (agents/FleetCoordinator.yaml,
// its identity and runtime state) moves only through `ours-fleet migrate-assistant`.
// Exported: migrate-assistant applies the same exact-match rule to Room Layouts.
export const ASSISTANT_NAMING_FINGERPRINTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'roles/Coordinator.yaml': ['0ae5b919e5b45284359c32988364e1747c27d15cbcb36b441352c63daecc429b'],
  'roles/Critic.yaml': ['0381490f002c24490f103bb3c8028124264b377f196be3e50c49502fddab61e5'],
  'roles/Developer.yaml': ['02e6cc06625898a378e553061524994dd429f7c0731e45c8ed8685f0727ca563'],
  'roles/Engineer.yaml': ['398b0d3e27e6442daff239465edf1f8c232d8bd70fa1b619f9c15b6da2004d55'],
  'roles/LocalCoordinator.yaml': ['10a0dc72a32e26993bc51ba072b4e0989ba672ce0c4311bc95f057df90f7cc03'],
  'agent_templates/Critic.yaml': ['bffdc38f081c9ff45d3f79c59dd92619b917e5bb5bc347d34779cc60550da582'],
  'agent_templates/Developer.yaml': ['d005b84efe5db44c7f548e4bc936f940f7d7bb76dc23b2f46a0436c4cd0fed59'],
  'agent_templates/Engineer.yaml': ['747ace5b173afbfbc109337f575224861e34faaf2e6ac0ee156d31d44869fa48'],
  'agent_templates/LocalCoordinator.yaml': ['9c49f9bea5de89a88c4236ccb637929c94bc6bba9c838eb5abc2a3b4023985e8'],
  'room_templates/engineering.yaml': ['f2d33a3d2d2d0069f4e577b1078bf712df45b00c1ab3ce21beb728d2f000ec65'],
  'room_templates/pair.yaml': ['f4c918a8ac66a5d9c4aa6da851a0da4b8d1166c0c7f9c75b2d74f3c8159fa2ea'],
  'room_templates/single.yaml': ['ab0159597231f08221a021d43810e02f7d82137392548a38e79402f7750e4f49'],
  'room_templates/team.yaml': ['b7c7fb202416b6d2800415b2cac6619957682c0c7e5a9e524d6e47ed0932b5d9'],
  'room_layouts/engineering.yaml': ['de53492b59fd6e4bcc06fbed07641841afd2c736b78d160e0a083757d594aff9'],
  'room_layouts/pair.yaml': ['4570e3805cbbccbde82689d5e1a22065902cd2cb6b72fe93f954ae3da569a679'],
  'room_layouts/single.yaml': ['6e5f846659551e226e6038b4c3873c0e88b212a2705fb95b0775526a158ac7e3'],
  'room_layouts/team.yaml': ['38ab7be7ca03187fdde2105bff0bb821cf81f00bb5113999a6737e5471fce6c3'],
});
const ASSISTANT_NAMING_ROLE_DEFAULTS: Readonly<Record<string, readonly string[]>> = Object.freeze(
  Object.fromEntries(Object.entries(ASSISTANT_NAMING_FINGERPRINTS).filter(([path]) => !path.startsWith('room_layouts/'))));

// Revision 15 had the Assistant repeat its introduction on every session start.
const REPEATED_INTRO_ROLE: Readonly<Record<string, readonly string[]>> = {
  'roles/Coordinator.yaml': ['f306bf44d65f04a63113ae8a3430a2a2c170283fef130be4681670574b592327'],
};

// Revision 16 required a template question and agent CLI launch on every task.
const TEMPLATE_QUESTION_ROLE: Readonly<Record<string, readonly string[]>> = {
  'roles/Coordinator.yaml': [
    'e4324d4cf5dd45793fc4e9d9e92ef9504ae7a822d0fd2c589ab831f3853d13ae',
    // Stock charter before runtime-authenticated mission operations.
    '422cc8a0e07a9a1d5c5ca974191ca1ff6650eaac411fa18b45311a0acfa1e881',
    // Previous stock charter required a separate team permissions screen.
    '0a09ce4ee778d772cbf8a6b52d7391a8eb67563f15b0b78eee6f119a631704e6',
    // Previous stock charter still described deleting the room on completion.
    'a266990430955bcefd601e4c6f638348bbe779f26a51b02566c868de8fa857ae',
  ],
};

// The packaged revision-17 charters and LocalCoordinator Agent Template before statuses, Progress and chat were
// limited to one place per event and one agent speaking to the Owner (timed updates, "Owner review required"
// Progress entries, CONTINUITY ACTIVE). Untouched copies adopt the current text; edited ones stay.
const TIMED_UPDATES_FINGERPRINTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'roles/Coordinator.yaml': ['0b0d149cde989cb2187d6d23ea9b9694f56ef990f0dc9e053ebc952313b14d98',
    // The same revision once it stopped calling itself "the Assistant".
    'd16310066f6d17395d864e5a1838717ab32333909695862a52f1e8424e7e8216'],
  'roles/Critic.yaml': ['9be2e4abb7cfb677bdd514b3954ec3af486cefbe36122edced81470aad0caf28'],
  'roles/Developer.yaml': ['281256f82083abcb3cf66392e72d6eb80ea8500f9af9f4c976e7e418cdf62bb4'],
  'roles/Engineer.yaml': ['9171c1083423eca821c5be7211f05df788db605cac6edb258988efa2d28c5f96'],
  'roles/LocalCoordinator.yaml': ['7404fdd9cc473707cd02eeabc1cd74c2baa7e1c12d07383d67f1f32ca5ea2ea7'],
  'agent_templates/LocalCoordinator.yaml': ['d53eb1949a998e649fed8362ee36b86905d03552ce0572ad0dd3c73b5acc60ef'],
  // Contracts that kept members from passing a question for the Owner to the personal agent.
  'room_layouts/engineering.yaml': [
    '53ffc1f37024174aaee319d83b83333dfb4d40f7240f54a15100961e52aecce5',
    'da94eefe5ecb81a4ddc8a7846d4ed1f3a0d762f22f7aca35f08c4a0cecfcb0c0',
  ],
  'room_layouts/pair.yaml': [
    'd8ac142604f54c6f911911074ffb241c3cf0beba29057b8fa0324d9a90703667',
    '1722d12f8ee1963b58eb97ade9b3937a8cdf97712282b27c498fe240f4236f08',
  ],
  'room_layouts/single.yaml': [
    'f0fcd97521d291b56108f501275bb42420497d8311703c56e20443563aa11a6f',
    '175630dd16de5912e5efd9a0c6653589a25dbf21a0139d0cf68dd5425eeca9fe',
  ],
  'room_layouts/team.yaml': [
    'b125acdfa62ce44655016d26c519cc28179f464a97c2410e6b0c0da395718d57',
    'c5000191397e240afddf49f9fc3b6fd86de726e06892f89cd80d63a0c48c3e78',
  ],
  'room_templates/engineering.yaml': [
    '1dfe62a1d816687b92de18eeb4f64c698868e0b88c603402a0ca0bc91ce51c9e',
    '6e4c8dd139047aa52cd547d2bbc616cf9d1ee5accd1a0ec27126861f3e697308',
  ],
  'room_templates/pair.yaml': [
    '0a7be2f4b0218f416ccf119f2b57c264b41a83d90a50743c0aa7dbcdefad7fdb',
    '61cc9cea432b11b3b515a4f14f764731cd6c2b2db5e7b991a7a5b12e505e355b',
  ],
  'room_templates/single.yaml': [
    '53295232503640fff4faeaa1fe8037cce63b5e1ff896f746cf61cad6f37087be',
    '598969880e6702c286bebe2d8ee05b206d33d3b8f6417f34c2b9367b7f3f008f',
  ],
  'room_templates/team.yaml': [
    'e378ef728f909e450014fe72c6382db092be1149276db81e0409f7421665642e',
    '704561d30117775f07661e02a576408277ea139be8abea299e6357633d99edaf',
  ],
});

// The packaged revision-18 charters, LocalCoordinator Agent Template and room contracts. They said a Progress entry
// notifies nobody and let the Owner's input be recorded there, or had no Progress rule. Untouched copies adopt the
// current text; edited ones stay.
const SILENT_PROGRESS_FINGERPRINTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'roles/Coordinator.yaml': ['960d119a1b4602e1ddb8e81c52da9aa9ea774578d4e7d687ebf5925a6a0918de'],
  'roles/Developer.yaml': ['d78ff86c22d1a48b67475d8f8c8d511db981920abf27a26cd7f45243220e9b31'],
  'roles/Engineer.yaml': ['bb90d38f4af35fee3e007b72d62ecd2e088febf9c890059385679ece4bad2d5e'],
  'roles/LocalCoordinator.yaml': ['2e34489a33c0eb064239a4c2d7c8a2d6ab2b47d275e2987dc63a9dc48d4223c2'],
  'roles/Critic.yaml': ['2def9abbadaef40f9991ccff6682f33ffb7835dcb3f6ef0821b36e154f4b9268'],
  'agent_templates/LocalCoordinator.yaml': ['42569e0a75f2e7d9a2ac4c2bbc12f4a879e7b4022212a2e839ec6ddaee2979bb'],
  'room_layouts/engineering.yaml': ['c5f93eb64c59981c9c1ea45ccf6a33ebcb41ca61c591ea0bfe6d6899c93ff372'],
  'room_templates/engineering.yaml': ['2ea187a4fc10dca018776f0b8d6fa922b1108809ac96182a31252e24a879d4f6'],
  'room_layouts/pair.yaml': ['b1853b7b4cb138852e310a9d676d28790b1360baea044b617728defb1e5a8ac5'],
  'room_templates/pair.yaml': ['31127ead919d8dd51c74097da7553fa3a0caa28f69c83b30e796332b6ec092c7'],
  'room_layouts/single.yaml': ['a2be4e58a1d0b3f57f43990b728397abc9ca8b5e421404827f3ba0c2ff52a960'],
  'room_templates/single.yaml': ['598608751856b3b5a63e55b60dedfd3aed9a48b95c1a525d6cf09955df85a450'],
  'room_layouts/team.yaml': ['c5000191397e240afddf49f9fc3b6fd86de726e06892f89cd80d63a0c48c3e78'],
  'room_templates/team.yaml': ['704561d30117775f07661e02a576408277ea139be8abea299e6357633d99edaf'],
});

// The packaged revision-19 charters. They called a To review package the Owner's card and forbade a status about it, so a
// decision could stay in a place the Owner never opens. Untouched copies adopt the current text; edited ones stay.
const HIDDEN_QUESTION_FINGERPRINTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'roles/Coordinator.yaml': ['c35e1fc3d758f144e3338f8042aa7802f22c6ddc854fd4759f9fe5051241b708'],
  'roles/Critic.yaml': ['739de0838ab7a5e609b16717c97a34107d64adee237f4ba5621024328bb05020'],
  'roles/Developer.yaml': ['05ce583f6a4ebd45ba1664d89f6bd90f9ced5f8b4426ad761038e0a6059655f7'],
  'roles/Engineer.yaml': ['cae8333734c9b55113a3213a078907d6f548a3d19f90b9d1aa5ab01f5ba49c08'],
  'roles/LocalCoordinator.yaml': ['b5fcf6c2846a33a07b51d7961704074374908da7fb386f1902250ee4ccdf45e5'],
});

// The packaged revision-20 charters. They delivered a mission's result in a To review package, which no longer exists.
// Untouched copies adopt the current text; edited ones stay.
const PACKAGE_RESULT_FINGERPRINTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'roles/Coordinator.yaml': ['bfc693e6a66e32186a784b23371a594c76fb077b6f349c2db85a470d1cbdaa84'],
  'roles/Critic.yaml': ['57e7ef9861b86d027236f2e0e92881a5578f04fd6fa57ad993eee0b129df424c'],
  'roles/Developer.yaml': ['29a6de4f66f4b4dd2b46d76c30e8af4273a2a2f860e5a64772388146e5a55104'],
  'roles/Engineer.yaml': ['db74eaa00e23cc08bd5f170e879535e1d5400189745fce389311389a82fe4c3f'],
  'roles/LocalCoordinator.yaml': ['0deb05e1bcb18319dd9427b687e5eb707a212ae72f32c8bc7cbabaf8f9c96d26'],
});

const CURRENT_ROLE_DEFAULTS = new Set([
  'roles/Coordinator.yaml', 'roles/LocalCoordinator.yaml', 'roles/Developer.yaml', 'roles/Critic.yaml',
  'roles/Engineer.yaml',
  'agent_templates/LocalCoordinator.yaml', 'agent_templates/Developer.yaml', 'agent_templates/Critic.yaml',
  'agent_templates/Engineer.yaml',
  'room_templates/single.yaml', 'room_templates/pair.yaml', 'room_templates/team.yaml',
  'room_templates/engineering.yaml',
  'agents/Assistant.yaml',
]);

export const legacyStarterMigrationManifest = Object.freeze({
  schemaVersion: 1,
  presetRevision: 2,
  fingerprints: STARTER_FINGERPRINTS,
});

export interface PresetMigrationResult {
  write: boolean;
  root: string;
  stagingPath: string;
  backupPath: string;
  moves: Array<{ from: string; to: string }>;
  additions: string[];
}

export interface RoleDefaultMigrationResult {
  write: boolean;
  root: string;
  stagingPath: string;
  backupPath: string;
  removals: string[];
  replacements: string[];
  additions: string[];
  preserved: string[];
  customized: string[];
  conflicts: string[];
}

interface MigrationHooks {
  rename?: typeof renameSync;
  nonce?: string;
  beforeLockClaim?: () => void;
  beforeRoleDefaultPublish?: () => void;
}

function fingerprint(path: string): string {
  return fingerprints(path)[0];
}

/**
 * The file's fingerprint, then (for an Agent or Agent Template whose `coordinator`, or
 * `overrides.coordinator`, is `Assistant`) the fingerprint of the same file as packaged
 * before the rename, with `FleetCoordinator` there. migrate-assistant rewrites only that value, so an
 * otherwise untouched packaged copy is still recognised as untouched afterwards.
 */
function fingerprints(path: string): string[] {
  const value = parseFleetDocument(path, readFileSync(path, 'utf8'), 'strict').value;
  const hash = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
  const out = [hash(value)];
  const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!isMap(value)) return out;
  const overrides = isMap(value.overrides) && value.overrides.coordinator === 'Assistant'
    ? { overrides: { ...value.overrides, coordinator: 'FleetCoordinator' } } : {};
  const top = value.coordinator === 'Assistant' ? { coordinator: 'FleetCoordinator' } : {};
  if (Object.keys(overrides).length || Object.keys(top).length) out.push(hash({ ...value, ...top, ...overrides }));
  return out;
}

function pathProof(path: string): Record<string, string | number> {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory()))
    throw new Error(`migration proof refuses symlink or special file: ${path}`);
  return {
    dev: stat.dev, ino: stat.ino, uid: stat.uid, gid: stat.gid,
    size: stat.size,
    ...(stat.isFile() ? {
      sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
    } : {}),
  };
}

/** Stable proof of every path, byte, and preservation-relevant identity in a trusted tree. */
function treeProof(root: string): string {
  const entries: Array<Record<string, string | number>> = [];
  const visit = (path: string, relative: string): void => {
    const stat = lstatSync(path);
    entries.push({ path: relative, type: stat.isDirectory() ? 'directory' : 'file', ...pathProof(path) });
    if (stat.isDirectory()) for (const name of readdirSync(path).sort())
      visit(join(path, name), relative ? `${relative}/${name}` : name);
  };
  visit(root, '.');
  return createHash('sha256').update(canonicalJson(entries)).digest('hex');
}

function manifestProof(path: string): string {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isFile())
    throw new Error(`migration proof requires a regular manifest: ${path}`);
  return canonicalJson(pathProof(path));
}

function assertPrivateTree(root: string): void {
  const visit = (path: string): void => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory()))
      throw new Error(`migration refuses symlink or special file: ${path}`);
    if (stat.isDirectory()) for (const entry of readdirSync(path)) visit(join(path, entry));
  };
  visit(root);
}

function fsyncPath(path: string): void {
  const fd = openSync(path, constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function copyTree(source: string, target: string): void {
  const stat = lstatSync(source);
  if (stat.isDirectory()) {
    mkdirSync(target, { mode: stat.mode & 0o777 });
    for (const entry of readdirSync(source)) copyTree(join(source, entry), join(target, entry));
    chmodSync(target, stat.mode & 0o777);
    utimesSync(target, stat.atime, stat.mtime);
    fsyncPath(target);
    return;
  }
  copyFileSync(source, target, constants.COPYFILE_EXCL);
  chmodSync(target, stat.mode & 0o777);
  utimesSync(target, stat.atime, stat.mtime);
  const fd = openSync(target, constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function validateRoleDefaultMigration(stageManifest: string): void {
  const config = loadConfig(stageManifest, { yamlMode: 'strict' });
  for (const template of listTemplates(config.roomTemplates ?? {})) {
    for (const member of template.members) if (!config.agentTemplates?.[member.agent_template])
      throw new Error(
        `Room Template '${template.name}' references missing Agent Template '${member.agent_template}'`,
      );
  }
}

/** Explicit adoption of exact known packaged role defaults; customized files are never changed. */
export function migratePackagedRoleDefaults(
  configuration: string,
  options: { write?: boolean } = {},
  hooks: MigrationHooks = {},
): RoleDefaultMigrationResult {
  const configPath = resolve(configuration);
  const root = splitRootFor(configPath);
  if (!existsSync(configPath) || !existsSync(root))
    throw new Error('packaged role-default migration requires an existing split configuration');
  const configStat = lstatSync(configPath);
  if (!configStat.isFile() || configStat.isSymbolicLink())
    throw new Error('packaged role-default migration requires a regular config');
  assertPrivateTree(root);
  const parent = dirname(root); const parentStat = lstatSync(parent);
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink() || statSync(root).dev !== parentStat.dev)
    throw new Error('packaged role-default migration requires a same-filesystem parent');
  // Adding agents/Assistant.yaml beside the previous coordinator would create a second,
  // empty coordinator. The previous one keeps its identity and data only through migrate-assistant.
  if (existsSync(join(root, 'agents', 'FleetCoordinator.yaml')))
    throw new Error(`${ASSISTANT_MIGRATION_PENDING}: run 'ours-fleet migrate-assistant' first; role defaults were not changed`);
  const classify = () => {
    const removals: string[] = []; const replacements: string[] = []; const preserved: string[] = [];
    const conflicts: string[] = [];
    const customized: string[] = [];
    const known = new Set([
      ...Object.keys(V3_ROLE_DEFAULT_FINGERPRINTS),
      ...Object.keys(V4_ROLE_DEFAULT_FINGERPRINTS),
      ...Object.keys(V5_ROLE_DEFAULT_FINGERPRINTS),
      ...Object.keys(OWNER_CHANNEL_COORDINATOR_FINGERPRINTS),
      ...Object.keys(REREADING_CONTINUITY_LOOP_FINGERPRINTS),
      ...Object.keys(PEER_WAIT_REMINDER_FINGERPRINTS),
      ...Object.keys(REVIEW_PACKAGE_FINGERPRINTS),
      ...Object.keys(CURRENT_REQUEST_FINGERPRINTS),
      ...Object.keys(UNATTENDED_RETIREMENT_FINGERPRINTS),
      ...Object.keys(STATUS_FIRST_FINGERPRINTS),
      ...Object.keys(REPEATED_INTRO_ROLE),
      ...Object.keys(TEMPLATE_QUESTION_ROLE),
      ...Object.keys(TIMED_UPDATES_FINGERPRINTS),
      ...Object.keys(SILENT_PROGRESS_FINGERPRINTS),
      ...Object.keys(HIDDEN_QUESTION_FINGERPRINTS),
      ...Object.keys(PACKAGE_RESULT_FINGERPRINTS),
      ...Object.keys(ASSISTANT_NAMING_ROLE_DEFAULTS),
    ]);
    for (const relative of known) {
      const path = join(root, relative); if (!existsSync(path)) continue;
      const actual = fingerprints(path);
      // Already the current packaged text: nothing to adopt.
      const packaged = join(packagedPresetRoot(), 'fleet', relative);
      if (existsSync(packaged) && fingerprint(packaged) === actual[0]) { preserved.push(path); continue; }
      const recognized = [
        V3_ROLE_DEFAULT_FINGERPRINTS[relative],
        V3_GENERATED_ROLE_DEFAULT_FINGERPRINTS[relative],
        V4_ROLE_DEFAULT_FINGERPRINTS[relative],
        V4_GENERATED_ROLE_DEFAULT_FINGERPRINTS[relative],
        V5_ROLE_DEFAULT_FINGERPRINTS[relative],
        V5_GENERATED_ROLE_DEFAULT_FINGERPRINTS[relative],
        ...(OWNER_CHANNEL_COORDINATOR_FINGERPRINTS[relative] ?? []),
        ...(REREADING_CONTINUITY_LOOP_FINGERPRINTS[relative] ?? []),
        ...(PEER_WAIT_REMINDER_FINGERPRINTS[relative] ?? []),
        ...(REVIEW_PACKAGE_FINGERPRINTS[relative] ?? []),
        ...(CURRENT_REQUEST_FINGERPRINTS[relative] ?? []),
        ...(UNATTENDED_RETIREMENT_FINGERPRINTS[relative] ?? []),
        ...(STATUS_FIRST_FINGERPRINTS[relative] ?? []),
        ...(REPEATED_INTRO_ROLE[relative] ?? []),
        ...(TEMPLATE_QUESTION_ROLE[relative] ?? []),
        ...(TIMED_UPDATES_FINGERPRINTS[relative] ?? []),
        ...(SILENT_PROGRESS_FINGERPRINTS[relative] ?? []),
        ...(HIDDEN_QUESTION_FINGERPRINTS[relative] ?? []),
        ...(PACKAGE_RESULT_FINGERPRINTS[relative] ?? []),
        ...(ASSISTANT_NAMING_ROLE_DEFAULTS[relative] ?? []),
      ].some(expected => expected !== undefined && actual.includes(expected));
      if (recognized)
        // Untouched Room Layouts are updated in place; a deleted one is the owner's choice and is not added back.
        (CURRENT_ROLE_DEFAULTS.has(relative) || relative.startsWith('room_layouts/') ? replacements : removals).push(path);
      else {
        preserved.push(path);
        customized.push(path);
        if (relative === 'roles/Coordinator.yaml') conflicts.push(path);
      }
    }
    const additions: string[] = [];
    for (const relative of CURRENT_ROLE_DEFAULTS) {
      const path = join(root, relative);
      if (!existsSync(path)) additions.push(path);
      else if (!replacements.includes(path) && !preserved.includes(path)) {
        preserved.push(path);
        const packaged = join(packagedPresetRoot(), 'fleet', relative);
        if (!existsSync(packaged) || fingerprint(packaged) !== fingerprint(path)) customized.push(path);
      }
    }
    return { removals: removals.sort(), replacements: replacements.sort(),
      additions: additions.sort(), preserved: preserved.sort(), customized: customized.sort(), conflicts };
  };
  const classified = classify();
  const nonce = hooks.nonce ?? `${new Date().toISOString().replace(/[^0-9]/g, '')}-${process.pid}`;
  const stagingPath = join(parent, `.${basename(root)}.role-defaults-stage-${nonce}`);
  const backupPath = join(parent, `.${basename(root)}.role-defaults-backup-${nonce}`);
  const stageManifest = `${stagingPath}.yaml`;
  const lockPath = join(parent, `.${basename(root)}.role-defaults-migration.lock`);
  const result = { write: options.write === true, root, stagingPath, backupPath,
    ...classified };
  if (!options.write || (!classified.removals.length && !classified.replacements.length && !classified.additions.length)) return result;
  for (const path of [stagingPath, backupPath, stageManifest, lockPath])
    if (existsSync(path)) throw new Error('packaged role-default migration refuses existing staging, backup, or lock path');
  const lockFd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  const lockToken = `${process.pid}:${randomUUID()}\n`; writeFileSync(lockFd, lockToken); fsyncSync(lockFd);
  try {
    assertPrivateTree(root);
    if (canonicalJson(classify()) !== canonicalJson(classified))
      throw new Error('packaged role-default migration inputs changed after lock acquisition');
    const sourceTreeProof = treeProof(root);
    const sourceManifestProof = manifestProof(configPath);
    copyTree(root, stagingPath);
    for (const path of classified.removals) unlinkSync(join(stagingPath, path.slice(root.length + 1)));
    const source = join(packagedPresetRoot(), 'fleet');
    for (const path of [...classified.replacements, ...classified.additions]) {
      const relative = path.slice(root.length + 1); const target = join(stagingPath, relative);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      if (existsSync(target)) unlinkSync(target);
      copyFileSync(join(source, relative), target, constants.COPYFILE_EXCL); chmodSync(target, 0o600);
      // New Engineer seats use the existing Developer's selected brain. This
      // preserves wizard/custom provider choices without copying permissions.
      if (relative === 'agent_templates/Engineer.yaml' && classified.additions.includes(path)) {
        const developer = join(root, 'agent_templates/Developer.yaml');
        if (existsSync(developer)) {
          const value = parseFleetDocument(developer, readFileSync(developer, 'utf8'), 'strict').value as Record<string, unknown>;
          if (value.brain !== undefined && JSON.stringify(value.brain) !== JSON.stringify({ ref: 'claude-default' })) {
            const bytes = readFileSync(target, 'utf8').replace('brain: { ref: claude-default }',
              () => `brain: ${JSON.stringify(value.brain)}`);
            writeFileSync(target, bytes, { mode: 0o600 });
          }
        }
      }
      fsyncPath(target);
    }
    for (const kind of ['roles', 'agent_templates', 'room_templates', 'agents'])
      fsyncPath(join(stagingPath, kind));
    assertPrivateTree(stagingPath);
    copyFileSync(configPath, stageManifest, constants.COPYFILE_EXCL); chmodSync(stageManifest, 0o600);
    try { validateRoleDefaultMigration(stageManifest); }
    catch (error) { throw new Error(`staged configuration is invalid: ${(error as Error).message}`, { cause: error }); }
    unlinkSync(stageManifest);
    const rename = hooks.rename ?? renameSync;
    hooks.beforeRoleDefaultPublish?.();
    rename(root, backupPath); fsyncPath(parent);
    let verificationFailure: unknown;
    try {
      assertPrivateTree(backupPath);
      if (treeProof(backupPath) !== sourceTreeProof || manifestProof(configPath) !== sourceManifestProof)
        throw new Error('migration inputs changed during staging');
    } catch (error) { verificationFailure = error; }
    if (verificationFailure) {
      try { rename(backupPath, root); fsyncPath(parent); }
      catch (rollbackError) {
        throw new Error(`post-rename verification failed and rollback failed; recovery backup retained at ${backupPath}: ${(rollbackError as Error).message}`, { cause: verificationFailure });
      }
      throw new Error(`post-rename verification failed; live root restored and staged recovery retained at ${stagingPath}: ${(verificationFailure as Error).message}`, { cause: verificationFailure });
    }
    try { rename(stagingPath, root); fsyncPath(parent); }
    catch (publishError) {
      try { rename(backupPath, root); fsyncPath(parent); }
      catch (rollbackError) {
        throw new Error(`publication failed and rollback failed; recovery backup retained at ${backupPath}: ${(rollbackError as Error).message}`, { cause: publishError });
      }
      throw new Error(`publication failed; original restored and staged recovery retained at ${stagingPath}: ${(publishError as Error).message}`, { cause: publishError });
    }
    return result;
  } finally {
    closeSync(lockFd);
    if (existsSync(stageManifest)) unlinkSync(stageManifest);
    if (existsSync(lockPath) && readFileSync(lockPath, 'utf8') === lockToken) unlinkSync(lockPath);
  }
}

function verifyStarters(root: string): Array<{ name: string; path: string }> {
  return Object.entries(STARTER_FINGERPRINTS).map(([name, expected]) => {
    const path = join(root, 'agents', `${name}.yaml`);
    if (!existsSync(path)) throw new Error(`legacy starter migration is ambiguous: missing ${path}`);
    const actual = fingerprint(path);
    if (actual !== expected)
      throw new Error(`legacy starter migration refuses customized known starter ${path}`);
    return { name, path };
  });
}

/** Explicit safe migration of the exact revision-2 six-worker starter set. Dry-run unless write=true. */
export function migrateLegacyStarterPresets(
  configuration: string,
  options: { write?: boolean } = {},
  hooks: MigrationHooks = {},
): PresetMigrationResult {
  const configPath = resolve(configuration);
  const root = splitRootFor(configPath);
  const configStat = lstatSync(configPath);
  if (!configStat.isFile() || configStat.isSymbolicLink())
    throw new Error(`migration requires a regular v2 configuration file: ${configPath}`);
  const config = parseFleetDocument(configPath, readFileSync(configPath, 'utf8'), 'strict').value;
  if (config.api_version !== 'ours.network/fleet/v2')
    throw new Error(`legacy starter migration requires api_version ours.network/fleet/v2: ${configPath}`);
  if (!existsSync(root)) throw new Error(`legacy starter split root does not exist: ${root}`);
  assertPrivateTree(root);
  const rootStat = statSync(root);
  const parent = dirname(root);
  const parentStat = lstatSync(parent);
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink())
    throw new Error(`migration requires a directory parent: ${parent}`);
  if (rootStat.dev !== statSync(parent).dev)
    throw new Error(`migration requires same-filesystem atomic rename: ${root} and ${parent}`);
  const starters = verifyStarters(root);
  const templateDir = join(root, 'agent_templates');
  const coordinator = join(root, 'agents', 'Assistant.yaml');
  for (const { name } of starters) {
    const target = join(templateDir, `${name}.yaml`);
    if (existsSync(target)) throw new Error(`legacy starter migration destination collides: ${target}`);
  }
  if (existsSync(coordinator)) throw new Error(`legacy starter migration destination collides: ${coordinator}`);

  const nonce = hooks.nonce ?? `${new Date().toISOString().replace(/[^0-9]/g, '')}-${process.pid}`;
  const stagingPath = join(parent, `.${basename(root)}.agent-templates-stage-${nonce}`);
  const backupPath = join(parent, `.${basename(root)}.legacy-backup-${nonce}`);
  const lockPath = join(parent, `.${basename(root)}.agent-templates-migration.lock`);
  const lockReleasePath = `${lockPath}.release-${randomUUID()}`;
  for (const path of [stagingPath, backupPath, lockPath, lockReleasePath])
    if (existsSync(path)) throw new Error(`migration refuses existing staging, backup, or lock path: ${path}`);
  const result: PresetMigrationResult = {
    write: options.write === true, root, stagingPath, backupPath,
    moves: starters.map(({ path, name }) => ({ from: path, to: join(templateDir, `${name}.yaml`) })),
    additions: [coordinator],
  };
  if (!options.write) return result;

  const lockFd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  const lockToken = `${process.pid}:${randomUUID()}\n`;
  try {
    writeFileSync(lockFd, lockToken); fsyncSync(lockFd);
    // The lock closes the race, but preflight occurred before acquiring it so repeat every safety assertion.
    for (const path of [stagingPath, backupPath])
      if (existsSync(path)) throw new Error(`migration refuses existing staging or backup path: ${path}`);
    assertPrivateTree(root);
    verifyStarters(root);
    copyTree(root, stagingPath);
    const stagedTemplates = join(stagingPath, 'agent_templates');
    if (!existsSync(stagedTemplates)) mkdirSync(stagedTemplates, { mode: 0o700 });
    for (const { name } of starters)
      renameSync(join(stagingPath, 'agents', `${name}.yaml`), join(stagedTemplates, `${name}.yaml`));
    copyFileSync(join(packagedPresetRoot(), 'fleet', 'agents', 'Assistant.yaml'),
      join(stagingPath, 'agents', 'Assistant.yaml'), constants.COPYFILE_EXCL);
    chmodSync(join(stagingPath, 'agents', 'Assistant.yaml'), 0o600);
    fsyncPath(join(stagingPath, 'agents', 'Assistant.yaml'));
    for (const path of [stagedTemplates, join(stagingPath, 'agents'), stagingPath]) fsyncPath(path);
    assertPrivateTree(stagingPath);
    verifyStarters(root); // immediate fingerprint revalidation before publication
    const rename = hooks.rename ?? renameSync;
    try { rename(root, backupPath); } catch (error) {
      throw new Error(`migration publication failed; staged recovery tree retained at ${stagingPath}: ${(error as Error).message}`, { cause: error });
    }
    fsyncPath(parent);
    try {
      rename(stagingPath, root);
      fsyncPath(parent);
    } catch (publishError) {
      try {
        rename(backupPath, root);
        fsyncPath(parent);
      } catch (rollbackError) {
        throw new Error(`migration publication failed and rollback failed; manually recover ${backupPath} to ${root}; staged recovery tree is ${stagingPath}: ${(rollbackError as Error).message}`, { cause: publishError });
      }
      throw new Error(`migration publication failed; original restored and staged recovery tree retained at ${stagingPath}: ${(publishError as Error).message}`, { cause: publishError });
    }
    return result;
  } finally {
    const held = fstatSync(lockFd);
    closeSync(lockFd);
    if (existsSync(lockPath)) {
      const current = lstatSync(lockPath);
      if (current.dev !== held.dev || current.ino !== held.ino || readFileSync(lockPath, 'utf8') !== lockToken)
        throw new Error(`migration lock ownership changed; refusing to remove foreign lock: ${lockPath}`);
      hooks.beforeLockClaim?.();
      renameSync(lockPath, lockReleasePath);
      const claimed = lstatSync(lockReleasePath);
      if (claimed.dev !== held.dev || claimed.ino !== held.ino || readFileSync(lockReleasePath, 'utf8') !== lockToken) {
        if (!existsSync(lockPath)) renameSync(lockReleasePath, lockPath);
        throw new Error(`migration lock changed during atomic release; foreign lock preserved at ${existsSync(lockReleasePath) ? lockReleasePath : lockPath}`);
      }
      unlinkSync(lockReleasePath);
      fsyncPath(parent);
    } else throw new Error(`migration lock vanished before release: ${lockPath}`);
  }
}
