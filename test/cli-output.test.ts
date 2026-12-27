import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { RoleControlServer } from '../src/session/control.js';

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
