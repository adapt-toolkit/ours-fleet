import { agentId } from './fixtures/agent-id.mjs';
import {it,expect,vi,afterEach} from 'vitest';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {writeV2Fixture} from './v2-fixture.js';
import {agentDir} from '../src/paths.js';
import {canonicalAddress} from '../src/config.js';
import {OwnerAuthorizationState} from '../src/owner-channel/state.js';
import {ownerRestartGuard} from '../src/owner-channel/restart-guard.js';
let root:string;
afterEach(()=>{vi.unstubAllEnvs();if(root)rmSync(root,{recursive:true,force:true})});
it('rechecks the initiating sender against the active authorization source after detach',()=>{
  root=mkdtempSync(join(tmpdir(),'owner-restart-'));
  vi.stubEnv('OURS_FLEET_HOME',root);
  const config=join(root,'fleet.yaml');
  const owner=agentId('Owner') + '@'+'a'.repeat(64), backup=agentId('Backup') + '@'+'b'.repeat(64), agent=agentId('Local') + '@'+'c'.repeat(64);
  const digest=createHash('sha256').update(canonicalAddress(owner)).digest('hex');
  const d=agentDir('A');
  mkdirSync(d,{recursive:true});
  const file=join(d,'.owner-channel-owners.json');
  function configure(owners:string[],managed?:string) {
    writeV2Fixture(config,{roles:{A:{session:'acp',owner_channel:{identity:'A-owner',owners,agent:managed}}}} as never);
  }
  configure([owner,backup]);
  const guard=ownerRestartGuard('A',config,digest);
  expect(guard).not.toThrow();
  new OwnerAuthorizationState(file,[owner,backup]).revoke(owner);
  expect(guard).toThrow(/authorization changed/);
  writeFileSync(file,'malformed');
  expect(guard).toThrow(/authorization changed/);
  configure([owner,backup],agent);
  expect(guard).not.toThrow();
  configure([backup],agent);
  expect(guard).toThrow(/authorization changed/);
});
