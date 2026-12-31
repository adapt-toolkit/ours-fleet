import { agentId } from './fixtures/agent-id.mjs';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { RoleControlServer } from '../src/session/control.js';

import { promisify } from 'node:util';
import { writeV2Fixture } from './v2-fixture.js';
import { loadConfig } from '../src/config.js';
import { applyRole } from '../src/ops.js';
import { agentDir } from '../src/paths.js';
import { localFleetAuditor, managedFleetProxyEnv } from '../src/runner.js';
import { executeWatchdogRun, executeNotifierRun } from '../src/watchdog/run.js';

it('keeps managed peek and logs on the audited lifetime and leaves the controller untouched', async () => {
  const home = mkdtempSync(join(tmpdir(), 'output-'));
  const name = 'Builder';
  const dir = join(home, '.ours-fleet', 'tmp', name);
  const permanent = join(home, '.ours-fleet', 'agents', name);
  for (const root of [dir, permanent]) mkdirSync(root, {recursive:true});
  writeFileSync(join(dir,'supervisor.log'),'temp token=DO_NOT_PRINT\n');
  writeFileSync(join(permanent,'supervisor.log'),'permanent token=DO_NOT_PRINT\n');
  const attachment = vi.fn();
  const control = new RoleControlServer(dir, {
    eventsSince: () => [{seq:1,kind:'agent_text',text:'own turn'}],
    snapshot: () => ({backend:'acp',alive:true,readiness:'idle'}),
    setControllerAttached: attachment,
  } as never, () => {});
  control.setFleetAuditor({
    begin: async () => ({caller:name, correlationId:'a468372e-76de-4e68-a049-11d916d72930', classification:{
      decision:'allow', command:'peek', route:'supervisor-proxy/read-only',
    }}) as never,
    finish: async () => ({} as never), present: async () => {},
  });
  const run = (args:string[], managed=true, path=process.env.PATH) =>
    new Promise<{ok:boolean;stdout:string;stderr:string}>(done => {
      execFile(process.execPath,[resolve('dist/cli.js'), ...args],{
        env:{ HOME:home, OURS_FLEET_HOME:home, PATH:path,
          ...(managed ? { OURS_FLEET_PROXY_STATE_DIR:dir, OURS_FLEET_PROXY_CALLER:name } : {}) },
        timeout:10_000,
      }, (error,stdout,stderr) => done({ok:!error, stdout, stderr}));
    });
  try {
    await control.start();
    for (const command of ['peek','logs']) {
      const forbidden = await run([command,'Other']);
      expect(forbidden).toMatchObject({ok:false,stdout:''});
      expect(forbidden.stderr).toContain('only their own private output');
    }
    const peek = await run(['peek',name]);
    expect(peek,peek.stderr).toMatchObject({ok:true,stdout:'own turn'});
    expect(attachment).not.toHaveBeenCalled();
    const logs = await run(['logs',name]);
    expect(logs,logs.stderr).toMatchObject({ok:true,stdout:'temp token=[REDACTED]\n'});
    const admin = await run(['logs',name],false);
    expect(admin,admin.stderr).toMatchObject({ok:true,stdout:'permanent token=[REDACTED]\n'});
    writeFileSync(join(home,'tail'),'#!/bin/sh\necho token=PRIVATE\necho password=PRIVATE >&2\nexit 2\n',{mode:0o755});
    const follow = await run(['logs',name,'--follow'],true,home);
    expect(follow).toMatchObject({ok:false,stdout:'token=[REDACTED]\n'});
    expect(follow.stderr).toContain('password=[REDACTED]');
    expect(follow.stderr).not.toContain('PRIVATE');
  } finally {
    await control.close();
    rmSync(home,{recursive:true,force:true});
  }
}, 30_000);

it('admits only configured oversight targets through the audited CLI, including an inspection but not a notifier', async () => {
  const home = mkdtempSync(join(tmpdir(), 'wards-'));
  vi.stubEnv('OURS_FLEET_HOME', home);
  const manifest = join(home, 'custom.yaml');
  const services: RoleControlServer[] = [];
  try {
    writeV2Fixture(manifest, {
      roles: {
        Lead: { identity: 'Leader', oversee: [{ agent: 'Ward', interval: '1m' }, { agent: 'Assistant', interval: '5m' }] },
        Ward: {}, Other: {}, Assistant: {},
      },
      watchdogs: { daily: { identity: 'Observer', coordinator: 'Lead', watch: ['Ward', 'Assistant'] } },
    });
    const cfg = loadConfig(manifest);
    const wd = cfg.watchdogs[0]!;
    let revoke: (()=>void) | undefined;
    const start = async (name:string, temporary=false) => {
      const dir = agentDir(name, temporary);
      mkdirSync(dir, {recursive:true});
      const session = {
        eventsSince: () => {
          revoke?.();
          return [{seq:1,kind:'agent_text',text:name + (temporary ? ' temporary' : ' persistent')}];
        },
        snapshot: () => ({backend:'acp',alive:true,readiness:'idle'}),
      } as never;
      const server = new RoleControlServer(dir, session, () => {});
      server.setFleetAuditor(localFleetAuditor(dir, name, () => {}, session));
      await server.start();
      services.push(server);
      writeFileSync(join(dir,'supervisor.log'),name + (temporary ? ' temporary' : ' persistent') + ' token=secret\n');
      return server;
    };
    const run = async (caller: string, temp:boolean, command:string, target:string, ...args:string[]) => {
      const env = managedFleetProxyEnv({name:caller} as never, agentDir(caller,temp));
      try {
        return await promisify(execFile)(process.execPath,[resolve('dist/cli.js'),command,target,...args],
          {env:{HOME:home, OURS_FLEET_HOME:home,PATH:process.env.PATH,...env},timeout:10_000});
      } catch (error) { return error as {stdout:string;stderr:string}; }
    };
    const lead = cfg.roles.find(r=>r.name==='Lead')!;
    const dir = applyRole(lead,{configPath:manifest});
    expect(readFileSync(join(dir,'briefing.md'),'utf8')).toContain('ours-fleet peek Ward');
    await start('Lead');
    await start('Lead',true);
    await start('Ward');
    await start('Ward',true);
    await start('Other');
    await start('Assistant');
    writeFileSync(join(agentDir('Assistant'),'.personal-chat.json'),JSON.stringify({
      scope:'ap_00000000-0000-0000-0000-000000000001',cid:agentId('Assistant') + '@'+'a'.repeat(64),since:1,
    }));
    const inspect = async (caller:string, temp:boolean) => {
      const peek = await run(caller,temp,'peek','Ward');
      expect(peek.stdout,peek.stderr).toBe('Ward persistent');
      const logs = await run(caller,temp,'logs','Ward');
      expect(logs.stdout,logs.stderr).toBe('Ward persistent token=[REDACTED]\n');
      for (const target of ['Assistant','Other']) {
        for (const cmd of ['peek','logs']) {
          const denied=await run(caller,temp,cmd,target);
          expect(denied.stdout).toBe('');
          expect(denied.stderr).toMatch(/private output/);
        }
      }
    };
    await inspect('Lead',false);
    expect((await run('Lead',true,'peek','Ward')).stderr).toMatch(/private output/);
    let notifier=false;
    const completed:boolean[]=[];
    const failures:unknown[]=[];
    const deps = {
      cfg, log:()=>{}, binPath:'/bin/false',
      sleep:async()=>new Promise<void>(r=>setTimeout(r,10)),
      launchChild:(_bin:string, identity:string, runDir:string) => ({
        kill:()=>{},
        exited:(async()=>{
          const control = await start(identity,true);
          try {
            // Editable briefing files cannot grant a new target.
            writeFileSync(join(runDir,'watch.json'),JSON.stringify({watchdog:'daily',roles:[{name:'Other',stateDir:agentDir('Other')}]}));
            if (notifier) expect((await run(identity,true,'peek','Ward')).stderr).toMatch(/private output/);
            else await inspect(identity,true);
            completed.push(notifier);
          } catch(error) {failures.push(error);} finally {await control.close();services.pop();}
        })(),
      }),
    };
    await executeWatchdogRun(wd,deps);
    notifier=true;
    await executeNotifierRun(wd,'message',deps);
    expect(services).toHaveLength(6);
    expect(failures).toEqual([]);
    expect(completed).toEqual([false,true]);
    // The target enters personal mode while its console snapshot is in flight.
    revoke = () => {
      const members = join(home,'.ours-fleet','supervisor','members');
      mkdirSync(members,{recursive:true});
      writeFileSync(join(members,'permanent-Ward.json'), JSON.stringify({
        version:1,key:'permanent-Ward',name:'Ward',kind:'permanent',dir:agentDir('Ward'),
        desired:'running',incarnation:'00000000-0000-0000-0000-000000000002',
        personalScope:'ap_00000000-0000-0000-0000-000000000003',
      }));
    };
    const revoked = await run('Lead',false,'peek','Ward');
    expect(revoked.stdout).toBe('');
    expect(revoked.stderr).toMatch(/private output/);
    expect((await run('Lead',false,'logs','Ward')).stderr).toMatch(/private output/);
  } finally {
    for(const service of services) await service.close();
    vi.unstubAllEnvs();
    rmSync(home,{recursive:true,force:true});
  }
}, 60_000);
