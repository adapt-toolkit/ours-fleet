/**
 * Packing runs the prepack build, which cleans this checkout's dist/. Keep this
 * subprocess-heavy install probe in the serial package gate so the ordinary
 * suite can safely use the dist built by its global setup.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';


describe('packed root package', () => {
  it('fresh-installs the gated codex-acp and reports coupled allow full access', () => {
    const root = mkdtempSync(join(tmpdir(), 'ours-fleet-packed-'));
    const packDir = join(root, 'pack');
    const consumerDir = join(root, 'consumer');
    const consumerWithoutOptionalDir = join(root, 'consumer-without-optional');
    try {
      mkdirSync(packDir);
      mkdirSync(consumerDir);
      mkdirSync(consumerWithoutOptionalDir);
      const packOutput = execFileSync('npm', [
        'pack', '--json', '--pack-destination', packDir,
      ], {
        encoding: 'utf8',
        env: { ...process.env, npm_config_foreground_scripts: 'true' },
      });
      // Foreground lifecycle scripts can prefix npm's JSON (with ANSI color in CI).
      const packJson = packOutput.slice(packOutput.lastIndexOf('\n[') + 1);
      const packed = JSON.parse(packJson)[0] as { filename: string };
      const tarball = join(packDir, packed.filename);

      writeFileSync(join(consumerDir, 'package.json'), JSON.stringify({
        private: true,
        dependencies: { '@ours.network/fleet': `file:${tarball}` },
      }));
      execFileSync('npm', [
        'install', '--ignore-scripts', '--no-audit', '--no-fund', '--include=optional',
      ], {
        cwd: consumerDir,
        encoding: 'utf8',
        env: { ...process.env, npm_config_update_notifier: 'false' },
        timeout: 180_000,
      });

      const fleetRoot = join(consumerDir, 'node_modules', '@ours.network', 'fleet');
      const manifest = JSON.parse(readFileSync(join(fleetRoot, 'package.json'), 'utf8'));
      expect(manifest.dependencies['smol-toml']).toBeTruthy();
      const buildInfo = JSON.parse(readFileSync(join(fleetRoot, 'dist', 'build-info.json'), 'utf8'));
      expect(buildInfo.capabilities).toContain('principal-identities-v1');
      expect(existsSync(join(fleetRoot, 'dist', 'supervisor', 'manager.js'))).toBe(true);
      expect(existsSync(join(fleetRoot, 'docs', 'fleet-migration.md'))).toBe(true);
      const webProbe = `
        import { join } from 'node:path';
        import { pathToFileURL } from 'node:url';
        const root = join(process.cwd(),'node_modules/@ours.network/fleet/dist');
        await import(pathToFileURL(join(root,'agent-ours/codex-reply-policy.js')));
        const {buildWebServer}=await import(pathToFileURL(join(root,'web/server.js')));
        const {WebAuth}=await import(pathToFileURL(join(root,'web/auth.js')));
        const boundary={origin:'http://127.0.0.1:49271',host:'127.0.0.1:49271'};
        const auth=new WebAuth(boundary.origin,boundary.host,Date.now,undefined,{version:1,mode:'none'});
        const server=await buildWebServer({},boundary,{auth});
        try {
          for(const url of ['/','/index.html','/fleet','/fleet?workspace-frame=1','/chats','/sw.js','/fleet.webmanifest']){
            const response=await server.app.inject({url,headers:{host:boundary.host}});
            if(response.statusCode!==404 || !String(response.headers['content-type']).includes('application/json'))throw Error('Packed Fleet answered a page address: '+url+' '+response.statusCode);
          }
          const api=await server.app.inject({url:'/api/v1/auth/mode',headers:{host:boundary.host}});
          if(api.statusCode!==200)throw Error('Packed Fleet auth API unavailable');
        }finally{await server.close();}
      `;
      execFileSync(process.execPath,['--input-type=module','--eval',webProbe],{cwd:consumerDir,encoding:'utf8'});
      // The package carries an HTTP service only: no bundled page, script bundle or static-file server.
      expect(existsSync(join(fleetRoot, 'dist', 'web-app'))).toBe(false);
      const shipped = readdirSync(fleetRoot, { recursive: true, encoding: 'utf8' }).filter(file => !file.split(sep).includes('node_modules'));
      expect(shipped.filter(file => /\.(html?|webmanifest)$/.test(file) || /(^|[\\/])sw\.js$/.test(file))).toEqual([]);
      expect(Object.keys(JSON.parse(readFileSync(join(fleetRoot, 'package.json'), 'utf8')).dependencies)).not.toContain('@fastify/static');
      const probe = `
        import { existsSync, mkdirSync, readFileSync } from 'node:fs';
        import { join, resolve } from 'node:path';
        import { pathToFileURL } from 'node:url';
        const modules = join(process.cwd(), 'node_modules');
        const fleetRoot = join(modules, '@ours.network', 'fleet');
        const codexRoot = join(modules, '@agentclientprotocol', 'codex-acp');
        const codex = JSON.parse(readFileSync(join(codexRoot, 'package.json'), 'utf8'));
        const { makeCodexAdapter } = await import(
          pathToFileURL(join(fleetRoot, 'dist', 'harness', 'codex.js')).href
        );
        const { bootstrapPresets } = await import(
          pathToFileURL(join(fleetRoot, 'dist', 'preset-bootstrap.js')).href
        );
        const seeded = bootstrapPresets(join(process.cwd(), 'seeded', 'alternate.yaml'));
        let transportOptions;
        const adapter = makeCodexAdapter(
          async cmd => ({ code: cmd === 'sh' ? 1 : 0, stdout: '', stderr: '' }),
          async options => { transportOptions = options; return {}; },
        );
        const role = {
          name: 'PackedConsumer',
          harness: 'codex',
          identity: 'PackedConsumer',
          sourceFile: 'fixture',
          session: 'acp',
          permissions: { approval: 'allow', filesystem: 'workspace', unattended: 'deny' },
        };
        const stateDir = join(process.cwd(), 'state');
        mkdirSync(stateDir);
        const prep = await adapter.prepareSession(role, { stateDir, runCwd: process.cwd() });
        const launch = adapter.agentSession.prepareLaunch(role, prep);
        await adapter.agentSession.start({
          role, prep, launch, cwd: process.cwd(), stateDir, mode: 'fresh',
          permissions: role.permissions,
          permissionMode: { fleetMode: 'allow', nativeMode: 'agent-full-access' },
          log() {},
        });
        const claim = adapter.effectivePermissions(role);
        const { probeCodexRuntime, codexVersionAtLeast } = await import(
          pathToFileURL(join(fleetRoot, 'dist', 'harness', 'codex-runtime.js')).href
        );
        const runtime = await probeCodexRuntime({ argv: [], bundled: true,
          manifestPath: join(codexRoot, 'package.json') }, { ...process.env, CODEX_PATH: '' });
        if (!codexVersionAtLeast(runtime.version, '0.153.3')) throw new Error('stale fresh-install runtime');

        process.stdout.write(JSON.stringify({
          version: codex.version,
          runtime,
          claim,
          permissionMetadataSource: transportOptions.permissionMetadataSource,
          prepared: {
            codeXPathExists: existsSync(prep.env.CODEX_PATH),
            approval: prep.env.OURS_FLEET_CODEX_APPROVAL,
            sandbox: prep.env.OURS_FLEET_CODEX_SANDBOX,
            initialAgentMode: launch.env.INITIAL_AGENT_MODE,
          },
          presets: {
            revision: seeded.revision,
            created: seeded.created.length,
            team: existsSync(join(process.cwd(), 'seeded', 'alternate', 'room_templates', 'team.yaml')),
            localCoordinator: existsSync(join(process.cwd(), 'seeded', 'alternate', 'roles', 'LocalCoordinator.yaml')),
          },
        }));
      `;
      const result = JSON.parse(execFileSync(process.execPath, [
        '--input-type=module', '--eval', probe,
      ], { cwd: consumerDir, encoding: 'utf8' }));

      expect(result.runtime.source).toBe('bundled');
      expect(result.runtime.executable).toContain('vendor');
      expect(result.permissionMetadataSource).toBe('codex-acp');
      expect(result.claim).toMatchObject({
        supported: true,
        exact: false,
        native: {
          mode: 'agent-full-access', approval: 'never', sandbox: 'danger-full-access',
        },
      });
      expect(result.claim.warnings.join('\n'))
        .toContain("mode 'agent-full-access' couples approval and filesystem");
      expect(result.prepared).toEqual({
        codeXPathExists: true,
        approval: 'never',
        sandbox: 'danger-full-access',
        initialAgentMode: 'agent-full-access',
      });
      expect(result.presets).toMatchObject({ team: true, localCoordinator: true });

      writeFileSync(join(consumerWithoutOptionalDir, 'package.json'), JSON.stringify({
        private: true,
        dependencies: { '@ours.network/fleet': `file:${tarball}` },
      }));
      execFileSync('npm', [
        'install', '--ignore-scripts', '--no-audit', '--no-fund', '--omit=optional',
      ], {
        cwd: consumerWithoutOptionalDir,
        encoding: 'utf8',
        env: { ...process.env, npm_config_update_notifier: 'false' },
        timeout: 180_000,
      });

      const fallbackProbe = `
        import { existsSync } from 'node:fs';
        import { join, resolve } from 'node:path';
        import { pathToFileURL } from 'node:url';
        const modules = join(process.cwd(), 'node_modules');
        const fleetRoot = join(modules, '@ours.network', 'fleet');
        const codexRoot = join(modules, '@agentclientprotocol', 'codex-acp');
        await import(pathToFileURL(join(fleetRoot,'dist','agent-ours','codex-reply-policy.js')));
        const { makeCodexAdapter } = await import(
          pathToFileURL(join(fleetRoot, 'dist', 'harness', 'codex.js')).href
        );
        let transportOptions;
        const adapter = makeCodexAdapter(
          async () => ({ code: 1, stdout: '', stderr: '' }),
          async options => { transportOptions = options; return {}; },
        );
        const role = {
          name: 'PackedFallback',
          harness: 'codex',
          identity: 'PackedFallback',
          sourceFile: 'fixture',
          session: 'acp',
          permissions: { approval: 'allow', filesystem: 'workspace', unattended: 'wait' },
        };
        const prep = { env: {} };
        const launch = adapter.agentSession.prepareLaunch(role, prep);
        await adapter.agentSession.start({
          role, prep, launch, cwd: process.cwd(), stateDir: process.cwd(), mode: 'fresh',
          permissions: role.permissions,
          permissionMode: { fleetMode: 'allow', nativeMode: 'agent-full-access' },
          log() {},
        });
        process.stdout.write(JSON.stringify({
          bundledPresent: existsSync(codexRoot),
          argv: launch.argv,
          permissionMetadataSource: transportOptions.permissionMetadataSource,
        }));
      `;
      const fallback = JSON.parse(execFileSync(process.execPath, [
        '--input-type=module', '--eval', fallbackProbe,
      ], { cwd: consumerWithoutOptionalDir, encoding: 'utf8' }));
      expect(fallback).toEqual({
        bundledPresent: false,
        argv: ['codex-acp'],
      });
      expect(existsSync(join(
        consumerWithoutOptionalDir, 'node_modules', '@agentclientprotocol', 'codex-acp',
      ))).toBe(false);

      // Resolve through the installed package's public entry, independently of
      // this checkout and with both dependency installation postures.
      const hermesProbe = `
        import { existsSync } from 'node:fs';
        import { join, resolve } from 'node:path';
        import { makeHermesAdapter, hermesAdapter, getAdapter } from '@ours.network/fleet';
        const adapter = makeHermesAdapter();
        process.stdout.write(JSON.stringify({
          id: adapter.id,
          registered: getAdapter('hermes') === hermesAdapter,
          supportsResume: adapter.supportsResume,
          selectedBrain: adapter.agentSession.resolveBrain({ model: 'pack-fixture-model' }),
          example: existsSync(join(process.cwd(), 'node_modules', '@ours.network', 'fleet',
            'examples', 'fleet', 'brains', 'hermes.yaml')),
        }));
      `;
      for (const installed of [consumerDir, consumerWithoutOptionalDir]) {
        const hermes = JSON.parse(execFileSync(process.execPath, [
          '--input-type=module', '--eval', hermesProbe,
        ], { cwd: installed, encoding: 'utf8' }));
        expect(hermes).toEqual({
          id: 'hermes', registered: true, supportsResume: false,
          selectedBrain: { model: 'pack-fixture-model' }, example: true,
        });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);
});
