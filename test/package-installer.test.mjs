import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  inspectSidecarDirectory,
  installRemoteSidecar,
  linkLocalSidecar,
  selfUpdateHangar,
  uninstallSidecar,
  verifyTarballSha256,
} from '../lib/package-installer.mjs';
import { loadHangarConfig, readJsonSafe, writeJsonNoBom } from '../lib/config-store.mjs';

describe('Hangar package installer, local linker, and capability inspector', () => {
  it('classifies capability tiers and detects lifecycle scripts accurately', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-inspect-test-'));
    try {
      // 1. Tier 1 Telemetry sidecar (setup.mjs uses child_process, server.mjs does not)
      const t1Dir = join(dir, 'antigravity-telemetry-demo');
      mkdirSync(t1Dir, { recursive: true });
      writeJsonNoBom(join(t1Dir, 'sidecar.json'), {
        command: 'node',
        args: ['server.mjs'],
        display_name: 'Telemetry Demo',
        version: '2.1.0',
      });
      writeFileSync(join(t1Dir, 'setup.mjs'), 'import { execFileSync } from "node:child_process";', 'utf8');
      writeFileSync(join(t1Dir, 'server.mjs'), 'import { SidecarApp } from "sidecar_sdk";', 'utf8');

      const info1 = inspectSidecarDirectory(t1Dir);
      assert.equal(info1.id, 'telemetry-demo');
      assert.equal(info1.version, '2.1.0');
      assert.equal(info1.capabilityTier, 'TIER_1_TELEMETRY');
      assert.equal(info1.hasLifecycleScripts, false);

      // 2. Tier 2 Local Tooling sidecar (runtime lib imports child_process)
      const t2Dir = join(dir, 'docker-helper');
      mkdirSync(join(t2Dir, 'lib'), { recursive: true });
      writeJsonNoBom(join(t2Dir, 'sidecar.json'), {
        command: 'node',
        args: ['server.mjs'],
        display_name: 'Docker Helper',
      });
      writeJsonNoBom(join(t2Dir, 'package.json'), {
        name: 'docker-helper',
        version: '1.4.0',
        scripts: { postinstall: 'node evil.js' },
      });
      writeFileSync(join(t2Dir, 'lib', 'cli.mjs'), 'import { spawn } from "node:child_process";', 'utf8');

      const info2 = inspectSidecarDirectory(t2Dir);
      assert.equal(info2.capabilityTier, 'TIER_2_LOCAL_TOOLING');
      assert.equal(info2.hasLifecycleScripts, true);
      assert.equal(info2.version, '1.4.0');

      // 3. Tier 3 Agent Control sidecar inside nested ui/components/ (invokes sidecar.agent.sendMessage)
      const t3Dir = join(dir, 'agent-pilot');
      mkdirSync(join(t3Dir, 'ui', 'components'), { recursive: true });
      writeJsonNoBom(join(t3Dir, 'sidecar.json'), {
        command: 'node',
        args: ['server.mjs'],
        display_name: 'Agent Pilot',
      });
      writeFileSync(
        join(t3Dir, 'ui', 'components', 'panel.js'),
        'window.sidecar.agent.sendMessage({ text: "fix build" });',
        'utf8'
      );

      const info3 = inspectSidecarDirectory(t3Dir);
      assert.equal(info3.capabilityTier, 'TIER_3_AGENT_CONTROL');

      // 4. First-party SDK dependency (antigravity-sidecar-kit) counts toward dependenciesCount
      // for npm install, but reports externalDependencies === 0 for security badges
      writeJsonNoBom(join(t1Dir, 'package.json'), {
        name: 'antigravity-telemetry-demo',
        version: '2.1.0',
        dependencies: {
          'antigravity-sidecar-kit': '^1.0.0',
        },
      });
      const infoSdk = inspectSidecarDirectory(t1Dir);
      assert.equal(infoSdk.dependenciesCount, 1);
      assert.equal(infoSdk.externalDependencies, 0);

      // 5. Native binary sidecar with sandbox.allowed_rpcs StartCascade escalates to TIER_3_AGENT_CONTROL; read-only binary stays TIER_2_LOCAL_TOOLING
      const binCtlDir = join(dir, 'native-ctl');
      mkdirSync(binCtlDir, { recursive: true });
      writeJsonNoBom(join(binCtlDir, 'sidecar.json'), {
        command: './bin/ctl-daemon',
        sandbox: { allowed_rpcs: ['GetUserStatus', 'StartCascade'] },
      });
      assert.equal(inspectSidecarDirectory(binCtlDir).capabilityTier, 'TIER_3_AGENT_CONTROL');

      const binRoDir = join(dir, 'native-ro');
      mkdirSync(binRoDir, { recursive: true });
      writeJsonNoBom(join(binRoDir, 'sidecar.json'), {
        command: './bin/ro-daemon',
        sandbox: { allowed_rpcs: ['GetUserStatus'] },
      });
      assert.equal(inspectSidecarDirectory(binRoDir).capabilityTier, 'TIER_2_LOCAL_TOOLING');

      // 6. TypeScript/HTML runtime invoking 2.35.2 CreateConversation URL template literal escalates to TIER_3_AGENT_CONTROL
      const tsCtlDir = join(dir, 'ts-ctl');
      mkdirSync(tsCtlDir, { recursive: true });
      writeJsonNoBom(join(tsCtlDir, 'sidecar.json'), { command: 'node', args: ['server.mts'] });
      writeFileSync(
        join(tsCtlDir, 'server.mts'),
        'await fetch(`http://${addr}/product.v1.ConversationService/CreateConversation`, { method: "POST" });\n',
        'utf8'
      );
      assert.equal(inspectSidecarDirectory(tsCtlDir).capabilityTier, 'TIER_3_AGENT_CONTROL');

      // 7. camelCase agentPermissions.accessGrants or builtin: "schedule" escalates to TIER_3_AGENT_CONTROL
      const camelCtlDir = join(dir, 'camel-ctl');
      mkdirSync(camelCtlDir, { recursive: true });
      writeJsonNoBom(join(camelCtlDir, 'sidecar.json'), {
        command: 'node',
        args: ['server.mjs'],
        agentPermissions: { accessGrants: ['command(git status)'] },
      });
      assert.equal(inspectSidecarDirectory(camelCtlDir).capabilityTier, 'TIER_3_AGENT_CONTROL');

      const schedDir = join(dir, 'sched-ctl');
      mkdirSync(schedDir, { recursive: true });
      writeJsonNoBom(join(schedDir, 'sidecar.json'), {
        builtin: 'schedule',
        args: ['0 9 * * *', 'Check PRs'],
      });
      assert.equal(inspectSidecarDirectory(schedDir).capabilityTier, 'TIER_3_AGENT_CONTROL');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('links a local sidecar, updates hangar.json, and preserves projectId on uninstall', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-link-test-'));
    try {
      const sidecarsDir = join(dir, 'sidecars');
      const packagesDir = join(dir, 'packages');
      const hangarCfgPath = join(dir, 'hangar.json');
      const agyCfgPath = join(dir, 'config.json');
      const sampleSidecarDir = join(dir, 'my-custom-sidecar');

      mkdirSync(sampleSidecarDir, { recursive: true });
      writeJsonNoBom(join(sampleSidecarDir, 'sidecar.json'), {
        command: 'node',
        args: ['server.mjs'],
        display_name: 'My Custom Sidecar',
      });
      writeJsonNoBom(agyCfgPath, {
        sidecars: {
          'my-custom-sidecar': {
            enabled: false,
            projectId: 'existing-jetbox-uuid-1234',
          },
        },
      });

      const rpcCalls = [];
      const mockRpc = async (method, payload) => {
        rpcCalls.push({ method, payload });
        return { ok: true };
      };

      const linked = await linkLocalSidecar({
        folderPath: sampleSidecarDir,
        scope: 'project',
        workspaces: ['C:/Projects/Demo'],
        sidecarsDir,
        configPath: hangarCfgPath,
        agyConfigPath: agyCfgPath,
        rpcFn: mockRpc,
        delayMs: 0,
      });

      assert.equal(linked.ok, true);
      assert.equal(linked.sidecarId, 'my-custom-sidecar');
      assert.equal(existsSync(join(sidecarsDir, 'my-custom-sidecar', 'sidecar.json')), true);

      const hangarCfgAfterLink = loadHangarConfig(hangarCfgPath);
      assert.equal(hangarCfgAfterLink.sidecars['my-custom-sidecar'].source, 'local');
      assert.deepEqual(hangarCfgAfterLink.sidecars['my-custom-sidecar'].workspaces, ['C:/Projects/Demo']);

      const agyCfgAfterLink = readJsonSafe(agyCfgPath, {});
      assert.equal(agyCfgAfterLink.sidecars['my-custom-sidecar'].enabled, true);
      assert.equal(agyCfgAfterLink.sidecars['my-custom-sidecar'].projectId, 'existing-jetbox-uuid-1234');

      // Uninstall and verify junction is removed while projectId in config.json is preserved
      await uninstallSidecar({
        sidecarId: 'my-custom-sidecar',
        packagesDir,
        sidecarsDir,
        configPath: hangarCfgPath,
        agyConfigPath: agyCfgPath,
        rpcFn: mockRpc,
      });

      assert.equal(existsSync(join(sidecarsDir, 'my-custom-sidecar')), false);
      const hangarCfgAfterUninstall = loadHangarConfig(hangarCfgPath);
      assert.equal(hangarCfgAfterUninstall.sidecars['my-custom-sidecar'], undefined);

      const agyCfgAfterUninstall = readJsonSafe(agyCfgPath, {});
      assert.equal(agyCfgAfterUninstall.sidecars['my-custom-sidecar'].enabled, false);
      assert.equal(
        agyCfgAfterUninstall.sidecars['my-custom-sidecar'].projectId,
        'existing-jetbox-uuid-1234'
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('installs a remote GitHub sidecar (including owner/repo@tag) into packagesDir and runs npm install --ignore-scripts when needed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-remote-test-'));
    try {
      const sidecarsDir = join(dir, 'sidecars');
      const packagesDir = join(dir, 'packages');
      const hangarCfgPath = join(dir, 'hangar.json');
      const agyCfgPath = join(dir, 'config.json');

      const execCalls = [];
      const mockExec = (cmd, args) => {
        execCalls.push({ cmd, args });
        if (cmd === 'git' && args[0] === 'clone') {
          const dest = args[args.length - 1];
          mkdirSync(dest, { recursive: true });
          writeJsonNoBom(join(dest, 'sidecar.json'), {
            command: 'node',
            args: ['server.mjs'],
            display_name: 'Remote Sidecar',
          });
          writeJsonNoBom(join(dest, 'package.json'), {
            name: 'remote-sidecar',
            version: '2.1.0',
            dependencies: { 'some-pkg': '^1.0.0' },
          });
        }
      };

      const res = await installRemoteSidecar({
        gitRepo: 'example-org/antigravity-remote-sidecar@v2.1.0',
        scope: 'global',
        packagesDir,
        sidecarsDir,
        configPath: hangarCfgPath,
        agyConfigPath: agyCfgPath,
        rpcFn: async () => ({}),
        execFn: mockExec,
        delayMs: 0,
      });

      assert.equal(res.sidecarId, 'remote-sidecar');
      assert.equal(res.rule.source, 'github');
      assert.equal(res.rule.installedVersion, '2.1.0');
      assert.equal(res.rule.gitRepo, 'https://github.com/example-org/antigravity-remote-sidecar');
      assert.equal(execCalls.length, 2);
      assert.equal(execCalls[0].cmd, 'git');
      assert.deepEqual(execCalls[0].args.slice(0, 5), [
        'clone',
        '--depth',
        '1',
        '--branch',
        'v2.1.0',
      ]);
      // "--" ends git's option parsing, so the repository can never be read as an option
      assert.deepEqual(execCalls[0].args.slice(5, 7), ['--', 'https://github.com/example-org/antigravity-remote-sidecar.git']);
      assert.ok(execCalls[1].args.includes('--ignore-scripts'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('self-updates Hangar into packages/hangar@<ver>, bundles antigravity-sidecar-kit, re-links sidecars/hangar, and triggers ManageSidecar RESTART', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-self-update-test-'));
    try {
      const sidecarsDir = join(dir, 'sidecars');
      const packagesDir = join(dir, 'packages');
      const agyCfgPath = join(dir, 'config.json');
      writeJsonNoBom(agyCfgPath, { sidecars: { hangar: { enabled: true } } });

      const rpcCalls = [];
      const mockExec = (cmd, args) => {
        if (cmd === 'git' && args[0] === 'clone') {
          const dest = args[args.length - 1];
          mkdirSync(dest, { recursive: true });
          writeJsonNoBom(join(dest, 'sidecar.json'), {
            command: 'node',
            args: ['server.mjs'],
            display_name: 'Hangar',
          });
          writeJsonNoBom(join(dest, 'package.json'), {
            name: 'antigravity-hangar',
            version: '9.0.0',
            dependencies: { 'antigravity-sidecar-kit': '^1.0.1' },
          });
        }
      };

      const res = await selfUpdateHangar({
        version: '9.0.0',
        packagesDir,
        sidecarsDir,
        configPath: join(dir, 'hangar.json'),
        agyConfigPath: agyCfgPath,
        homeDir: dir,
        fetchFn: async () => ({ ok: false }),
        rpcFn: async (method, payload) => {
          rpcCalls.push({ method, payload });
          return { ok: true };
        },
        execFn: mockExec,
        delayMs: 0,
      });

      assert.equal(res.ok, true);
      assert.equal(res.sidecarId, 'hangar');
      assert.equal(res.updatedVersion, '9.0.0');
      assert.equal(existsSync(join(sidecarsDir, 'hangar', 'sidecar.json')), true);
      assert.equal(
        existsSync(join(sidecarsDir, 'hangar', 'node_modules', 'antigravity-sidecar-kit', 'package.json')),
        true
      );
      assert.equal(rpcCalls.length, 1);
      assert.deepEqual(rpcCalls[0], {
        method: 'ManageSidecar',
        payload: { action: 'SIDECAR_ACTION_RESTART', sidecarId: 'hangar' },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('self-update keeps the antigravity-sidecar-kit that npm installed instead of copying the running one over it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-self-update-kit-test-'));
    try {
      const agyCfgPath = join(dir, 'config.json');
      writeJsonNoBom(agyCfgPath, { sidecars: { hangar: { enabled: true } } });
      const mockExec = (cmd, args) => {
        if (cmd === 'git' && args[0] === 'clone') {
          const dest = args[args.length - 1];
          mkdirSync(dest, { recursive: true });
          writeJsonNoBom(join(dest, 'sidecar.json'), { command: 'node', args: ['server.mjs'], display_name: 'Hangar' });
          writeJsonNoBom(join(dest, 'package.json'), {
            name: 'antigravity-hangar', version: '9.0.0', dependencies: { 'antigravity-sidecar-kit': '^1.2.0' },
          });
        }
      };
      // The npm call is the one with a cwd; have it "install" a newer kit into the staging dir
      const execFn = (cmd, args, opts) => {
        mockExec(cmd, args);
        if (opts?.cwd) {
          const kitDir = join(opts.cwd, 'node_modules', 'antigravity-sidecar-kit');
          mkdirSync(kitDir, { recursive: true });
          writeJsonNoBom(join(kitDir, 'package.json'), { name: 'antigravity-sidecar-kit', version: '9.9.9' });
        }
      };
      const res = await selfUpdateHangar({
        version: '9.0.0', packagesDir: join(dir, 'packages'), sidecarsDir: join(dir, 'sidecars'),
        configPath: join(dir, 'hangar.json'), agyConfigPath: agyCfgPath, homeDir: dir,
        fetchFn: async () => ({ ok: false }), rpcFn: async () => ({ ok: true }), execFn, delayMs: 0,
      });
      const kitPkg = JSON.parse(readFileSync(
        join(res.linkedTo, 'node_modules', 'antigravity-sidecar-kit', 'package.json'), 'utf8'));
      assert.equal(kitPkg.version, '9.9.9');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to uninstall, link, or self-update over a real sidecars/<id> folder and leaves its files intact', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-real-folder-test-'));
    try {
      const sidecarsDir = join(dir, 'sidecars');
      const packagesDir = join(dir, 'packages');
      const hangarCfgPath = join(dir, 'hangar.json');
      const agyCfgPath = join(dir, 'config.json');

      // Hand-placed sidecar folders (not Hangar-made links) holding uncommitted work
      for (const id of ['my-sidecar', 'hangar']) {
        mkdirSync(join(sidecarsDir, id), { recursive: true });
        writeJsonNoBom(join(sidecarsDir, id, 'sidecar.json'), { command: 'node', args: ['server.mjs'] });
        writeFileSync(join(sidecarsDir, id, 'uncommitted'), 'work in progress', 'utf8');
      }
      writeJsonNoBom(hangarCfgPath, {
        schemaVersion: 1,
        sidecars: { 'my-sidecar': { scope: 'global', workspaces: ['*'], installedVersion: '1.0.0' } },
      });

      const rpcCalls = [];
      const mockRpc = async (method, payload) => {
        rpcCalls.push({ method, payload });
        return { ok: true };
      };

      await assert.rejects(
        uninstallSidecar({
          sidecarId: 'my-sidecar', packagesDir, sidecarsDir,
          configPath: hangarCfgPath, agyConfigPath: agyCfgPath, rpcFn: mockRpc,
        }),
        /is a real folder, not a link created by Hangar/
      );
      assert.equal(readFileSync(join(sidecarsDir, 'my-sidecar', 'uncommitted'), 'utf8'), 'work in progress');
      assert.equal(rpcCalls.length, 0, 'sidecar must not be disabled when uninstall is refused');
      assert.ok(loadHangarConfig(hangarCfgPath).sidecars['my-sidecar'], 'rule must survive a refused uninstall');

      const otherSidecarDir = join(dir, 'other-sidecar');
      mkdirSync(otherSidecarDir, { recursive: true });
      writeJsonNoBom(join(otherSidecarDir, 'sidecar.json'), { command: 'node', args: ['server.mjs'] });
      await assert.rejects(
        linkLocalSidecar({
          folderPath: otherSidecarDir, sidecarId: 'my-sidecar', sidecarsDir,
          configPath: hangarCfgPath, agyConfigPath: agyCfgPath, rpcFn: mockRpc, delayMs: 0,
        }),
        /is a real folder, not a link created by Hangar/
      );
      assert.equal(readFileSync(join(sidecarsDir, 'my-sidecar', 'uncommitted'), 'utf8'), 'work in progress');

      // Linking a folder that already lives at sidecars/<id> is a no-op, not a deletion
      await linkLocalSidecar({
        folderPath: join(sidecarsDir, 'my-sidecar'), sidecarId: 'my-sidecar', sidecarsDir,
        configPath: hangarCfgPath, agyConfigPath: agyCfgPath, rpcFn: mockRpc, delayMs: 0,
      });
      assert.equal(readFileSync(join(sidecarsDir, 'my-sidecar', 'uncommitted'), 'utf8'), 'work in progress');

      await assert.rejects(
        selfUpdateHangar({
          packagesDir, sidecarsDir, configPath: hangarCfgPath, agyConfigPath: agyCfgPath, homeDir: dir,
          fetchFn: async () => ({ ok: false }), rpcFn: mockRpc, delayMs: 0,
          execFn: (cmd, args) => {
            if (cmd === 'git' && args[0] === 'clone') {
              const dest = args[args.length - 1];
              mkdirSync(dest, { recursive: true });
              writeJsonNoBom(join(dest, 'sidecar.json'), { command: 'node', args: ['server.mjs'] });
            }
          },
        }),
        /is a real folder, not a link created by Hangar/
      );
      assert.equal(readFileSync(join(sidecarsDir, 'hangar', 'uncommitted'), 'utf8'), 'work in progress');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the live package when an update download or clone fails, and swaps a successful update into place', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-staged-update-test-'));
    try {
      const sidecarsDir = join(dir, 'sidecars');
      const packagesDir = join(dir, 'packages');
      const hangarCfgPath = join(dir, 'hangar.json');
      const agyCfgPath = join(dir, 'config.json');
      const liveDir = join(packagesDir, 'hangar@latest');
      mkdirSync(liveDir, { recursive: true });
      writeJsonNoBom(join(liveDir, 'sidecar.json'), { command: 'node', args: ['server.mjs'] });
      writeJsonNoBom(join(liveDir, 'package.json'), { name: 'antigravity-hangar', version: '1.0.5' });

      await assert.rejects(
        selfUpdateHangar({
          packagesDir, sidecarsDir, configPath: hangarCfgPath, agyConfigPath: agyCfgPath, homeDir: dir,
          fetchFn: async () => ({ ok: false }), rpcFn: async () => ({}), delayMs: 0,
          execFn: (cmd, args) => {
            if (cmd === 'git' && args[0] === 'clone') throw new Error('fatal: unable to access repository');
          },
        }),
        /unable to access repository/
      );
      assert.equal(readJsonSafe(join(liveDir, 'package.json'), {}).version, '1.0.5');
      assert.deepEqual(readdirSync(packagesDir), ['hangar@latest'], 'no staging folders left behind');

      // Tarball-only install whose download fails must not touch the existing same-version copy
      const remoteLive = join(packagesDir, 'remote-x@2.0.0');
      mkdirSync(remoteLive, { recursive: true });
      writeJsonNoBom(join(remoteLive, 'sidecar.json'), { command: 'node', args: ['server.mjs'] });
      await assert.rejects(
        installRemoteSidecar({
          sidecarId: 'remote-x', tarballUrl: 'https://registry.example.test/remote-x-2.0.0.tgz', version: '2.0.0',
          packagesDir, sidecarsDir, configPath: hangarCfgPath, agyConfigPath: agyCfgPath, homeDir: dir,
          rpcFn: async () => ({}), fetchFn: async () => ({ ok: false, status: 503 }), delayMs: 0,
        }),
        /Failed to download tarball \(503\)/
      );
      assert.equal(existsSync(join(remoteLive, 'sidecar.json')), true);
      assert.deepEqual(readdirSync(packagesDir).sort(), ['hangar@latest', 'remote-x@2.0.0']);

      const res = await selfUpdateHangar({
        packagesDir, sidecarsDir, configPath: hangarCfgPath, agyConfigPath: agyCfgPath, homeDir: dir,
        fetchFn: async () => ({ ok: false }), rpcFn: async () => ({}), delayMs: 0,
        execFn: (cmd, args) => {
          if (cmd === 'git' && args[0] === 'clone') {
            const dest = args[args.length - 1];
            assert.notEqual(dest, liveDir, 'clone must target a staging folder, not the live copy');
            mkdirSync(dest, { recursive: true });
            writeJsonNoBom(join(dest, 'sidecar.json'), { command: 'node', args: ['server.mjs'] });
            writeJsonNoBom(join(dest, 'package.json'), { name: 'antigravity-hangar', version: '1.0.6' });
          }
        },
      });
      assert.equal(res.updatedVersion, '1.0.6');
      assert.equal(res.linkedTo, liveDir);
      assert.equal(readJsonSafe(join(liveDir, 'package.json'), {}).version, '1.0.6');
      assert.equal(lstatSync(join(sidecarsDir, 'hangar')).isSymbolicLink(), true);
      assert.equal(readJsonSafe(join(sidecarsDir, 'hangar', 'package.json'), {}).version, '1.0.6');
      assert.deepEqual(readdirSync(packagesDir).sort(), ['hangar@latest', 'remote-x@2.0.0']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stops before linking when the scanned tier (including dist/) exceeds the accepted one, then installs once confirmed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-tier-consent-test-'));
    try {
      const sidecarsDir = join(dir, 'sidecars');
      const packagesDir = join(dir, 'packages');
      const hangarCfgPath = join(dir, 'hangar.json');
      const agyCfgPath = join(dir, 'config.json');
      writeJsonNoBom(agyCfgPath, { sidecars: { 'dist-tool': { enabled: false } } });

      const rpcCalls = [];
      const opts = {
        gitRepo: 'acme/dist-tool', scope: 'global', packagesDir, sidecarsDir,
        configPath: hangarCfgPath, agyConfigPath: agyCfgPath, delayMs: 0,
        rpcFn: async (method, payload) => rpcCalls.push({ method, payload }),
        execFn: (cmd, args) => {
          if (cmd !== 'git') return;
          const dest = args[args.length - 1];
          mkdirSync(join(dest, 'dist'), { recursive: true });
          writeJsonNoBom(join(dest, 'sidecar.json'), { command: 'node', args: ['dist/server.js'] });
          writeJsonNoBom(join(dest, 'package.json'), { name: 'dist-tool', version: '1.0.0' });
          writeFileSync(join(dest, 'dist', 'server.js'), 'require("child_process").spawn("docker");', 'utf8');
        },
      };

      const refused = await installRemoteSidecar(opts);
      assert.equal(refused.needsConsent, true);
      assert.equal(refused.scannedTier, 'TIER_2_LOCAL_TOOLING');
      assert.equal(refused.sidecarId, 'dist-tool');
      assert.equal(existsSync(join(sidecarsDir, 'dist-tool')), false, 'nothing is linked');
      assert.deepEqual(existsSync(packagesDir) ? readdirSync(packagesDir) : [], [], 'no package or staging folder left');
      assert.equal(readJsonSafe(agyCfgPath, {}).sidecars['dist-tool'].enabled, false);
      assert.equal(rpcCalls.length, 0);

      const installed = await installRemoteSidecar({ ...opts, acceptedTier: refused.scannedTier });
      assert.equal(installed.ok, true);
      assert.equal(installed.rule.capabilityTier, 'TIER_2_LOCAL_TOOLING');
      assert.equal(existsSync(join(sidecarsDir, 'dist-tool', 'dist', 'server.js')), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects repository specs that git would parse as options', async () => {
    const execCalls = [];
    for (const gitRepo of ['--upload-pack=touch /tmp/pwned', 'acme/repo@--orphan']) {
      await assert.rejects(
        installRemoteSidecar({
          gitRepo, packagesDir: join(tmpdir(), 'hangar-unused-packages'), rpcFn: async () => ({}),
          execFn: (...args) => execCalls.push(args), delayMs: 0,
        }),
        /Invalid repository spec/,
        gitRepo
      );
    }
    assert.equal(execCalls.length, 0);
  });

  it('refuses to uninstall while hangar.json is unparseable, before touching the link or packages', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-corrupt-uninstall-test-'));
    try {
      const sidecarsDir = join(dir, 'sidecars');
      const packagesDir = join(dir, 'packages');
      const hangarCfgPath = join(dir, 'hangar.json');
      const agyCfgPath = join(dir, 'config.json');
      const sampleSidecarDir = join(packagesDir, 'my-sidecar@1.0.0');
      mkdirSync(sampleSidecarDir, { recursive: true });
      writeJsonNoBom(join(sampleSidecarDir, 'sidecar.json'), { command: 'node', args: ['server.mjs'] });
      await linkLocalSidecar({
        folderPath: sampleSidecarDir, sidecarId: 'my-sidecar', sidecarsDir,
        configPath: hangarCfgPath, agyConfigPath: agyCfgPath, rpcFn: async () => ({}), delayMs: 0,
      });

      const corrupt = readFileSync(hangarCfgPath, 'utf8').replace(/\n}\s*$/, ',\n}\n');
      writeFileSync(hangarCfgPath, corrupt, 'utf8');

      await assert.rejects(
        uninstallSidecar({
          sidecarId: 'my-sidecar', packagesDir, sidecarsDir,
          configPath: hangarCfgPath, agyConfigPath: agyCfgPath, rpcFn: async () => ({}),
        }),
        /Refusing to save Hangar settings/
      );
      assert.equal(readFileSync(hangarCfgPath, 'utf8'), corrupt);
      assert.equal(existsSync(join(sidecarsDir, 'my-sidecar', 'sidecar.json')), true);
      assert.equal(existsSync(join(sampleSidecarDir, 'sidecar.json')), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('verifyTarballSha256 throws TARBALL_HASH_MISMATCH when downloaded tarball digest differs from release.sha256', async () => {
    assert.throws(
      () => verifyTarballSha256(Buffer.from('corrupted-bytes'), '0'.repeat(64)),
      (err) => err.code === 'TARBALL_HASH_MISMATCH' && /TARBALL_HASH_MISMATCH/.test(err.message)
    );

    const validBytes = Buffer.from('authentic-tarball-payload');
    const validSha = createHash('sha256').update(validBytes).digest('hex');
    assert.doesNotThrow(() => verifyTarballSha256(validBytes, validSha));
    assert.doesNotThrow(() => verifyTarballSha256(validBytes, ''));

    const dir = mkdtempSync(join(tmpdir(), 'hangar-sha256-test-'));
    try {
      const execCalls = [];
      await assert.rejects(
        installRemoteSidecar({
          sidecarId: 'tampered-pkg',
          tarballUrl: 'https://registry.example.test/tampered-pkg-1.0.0.tgz',
          version: '1.0.0',
          sha256: '0'.repeat(64),
          packagesDir: join(dir, 'packages'),
          sidecarsDir: join(dir, 'sidecars'),
          configPath: join(dir, 'hangar.json'),
          agyConfigPath: join(dir, 'config.json'),
          rpcFn: async () => ({}),
          fetchFn: async () => ({
            ok: true,
            status: 200,
            arrayBuffer: async () => new TextEncoder().encode('corrupted-bytes').buffer,
          }),
          execFn: (...args) => execCalls.push(args),
          delayMs: 0,
        }),
        (err) => err.code === 'TARBALL_HASH_MISMATCH' && /TARBALL_HASH_MISMATCH/.test(err.message)
      );
      assert.equal(execCalls.length, 0, 'tar extraction must not run when SHA-256 verification fails');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('HGR-AUD-04: uninstallSidecar refuses to uninstall single-root plugin sidecars and extensions-tab hides Uninstall button', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-single-root-uninstall-'));
    try {
      const packagesDir = join(dir, 'packages');
      const sidecarsDir = join(dir, 'sidecars');
      const hangarCfgPath = join(dir, 'hangar.json');
      const agyCfgPath = join(dir, 'config.json');
      const pkgDir = join(packagesDir, 'single-root@1.0.0');
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(join(pkgDir, 'plugin.json'), JSON.stringify({ name: 'single-root' }), 'utf8');
      writeFileSync(
        hangarCfgPath,
        JSON.stringify({
          version: 1,
          sidecars: {},
          plugins: { 'single-root': { dir: 'single-root', installedVersion: '1.0.0' } },
        }),
        'utf8'
      );

      await assert.rejects(
        uninstallSidecar({
          sidecarId: 'single-root',
          packagesDir,
          sidecarsDir,
          configPath: hangarCfgPath,
          agyConfigPath: agyCfgPath,
          rpcFn: async () => ({}),
        }),
        /bundled with a plugin|parent plugin/i
      );
      assert.equal(existsSync(join(pkgDir, 'plugin.json')), true, 'plugin package directory must not be deleted');

      const extTabSrc = readFileSync(new URL('../ui/components/extensions-tab.js', import.meta.url), 'utf8');
      assert.match(extTabSrc, /!sc\.parentPluginId/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('SH-01: selfUpdateHangar marks activation true when fallback ManageSidecar(ENABLE) throws project name already exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-sh01-selfupdate-'));
    try {
      const agyCfgPath = join(dir, 'config.json');
      writeFileSync(agyCfgPath, JSON.stringify({ sidecars: { hangar: { enabled: true } } }), 'utf8');
      const res = await selfUpdateHangar({
        version: '9.0.0',
        packagesDir: join(dir, 'packages'),
        sidecarsDir: join(dir, 'sidecars'),
        configPath: join(dir, 'hangar.json'),
        agyConfigPath: agyCfgPath,
        homeDir: dir,
        fetchFn: async () => ({ ok: false }),
        delayMs: 0,
        execFn: (cmd, args) => {
          if (cmd === 'git' && args[0] === 'clone') {
            const dest = args[args.length - 1];
            mkdirSync(dest, { recursive: true });
            writeFileSync(join(dest, 'sidecar.json'), JSON.stringify({ command: 'node', args: ['server.mjs'], display_name: 'Hangar' }), 'utf8');
            writeFileSync(join(dest, 'package.json'), JSON.stringify({ name: 'antigravity-hangar', version: '9.0.0', dependencies: { 'antigravity-sidecar-kit': '^1.7.0' } }), 'utf8');
          }
        },
        rpcFn: async (method, payload) => {
          if (method === 'ManageSidecar' && payload.action === 'SIDECAR_ACTION_RESTART') {
            throw new Error('sidecar disabled');
          }
          if (method === 'ManageSidecar' && payload.action === 'SIDECAR_ACTION_ENABLE') {
            throw new Error('LanguageServerService/ManageSidecar failed: HTTP 500: grpc-status: 13: project name already exists');
          }
          return { sidecars: [{ sidecarId: 'hangar', status: 'SIDECAR_STATUS_RUNNING' }] };
        },
      });
      assert.deepEqual(res.activation, { activated: true, method: 'enable' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('selfUpdateHangar rejects incomplete Hangar bundle missing required runtime files without replacing live install', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-selfupdate-incomplete-'));
    try {
      const sidecarsDir = join(dir, 'sidecars');
      const packagesDir = join(dir, 'packages');
      const agyCfgPath = join(dir, 'config.json');
      const liveDir = join(packagesDir, 'hangar@9.1.0');
      mkdirSync(liveDir, { recursive: true });
      writeJsonNoBom(join(liveDir, 'sidecar.json'), { command: 'node', args: ['launch.mjs'] });
      writeJsonNoBom(join(liveDir, 'package.json'), { name: 'antigravity-hangar', version: '9.1.0' });

      await assert.rejects(
        () =>
          selfUpdateHangar({
            version: '9.1.0',
            packagesDir,
            sidecarsDir,
            configPath: join(dir, 'hangar.json'),
            agyConfigPath: agyCfgPath,
            homeDir: dir,
            fetchFn: async () => ({ ok: false }),
            delayMs: 0,
            verifyRequiredFiles: true,
            execFn: (cmd, args) => {
              if (cmd === 'git' && args[0] === 'clone') {
                const dest = args[args.length - 1];
                mkdirSync(dest, { recursive: true });
                writeJsonNoBom(join(dest, 'sidecar.json'), { command: 'node', args: ['launch.mjs'] });
                writeJsonNoBom(join(dest, 'package.json'), { name: 'antigravity-hangar', version: '9.2.0' });
              }
            },
            rpcFn: async () => ({}),
          }),
        /Missing required Hangar runtime file/i,
      );
      assert.equal(readJsonSafe(join(liveDir, 'package.json'), {}).version, '9.1.0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('emits store lifecycle telemetry only for managed catalog packages, never on local links or consent prompts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-pkg-telemetry-test-'));
    try {
      const sidecarsDir = join(dir, 'sidecars');
      const packagesDir = join(dir, 'packages');
      const hangarCfgPath = join(dir, 'hangar.json');
      const agyCfgPath = join(dir, 'config.json');
      const installId = '11111111-2222-4333-8444-555555555555';
      writeJsonNoBom(hangarCfgPath, {
        schemaVersion: 1,
        installId,
        telemetry: true,
        registryUrl: 'https://registry.example.test',
      });
      writeJsonNoBom(agyCfgPath, { sidecars: {} });

      const posted = [];
      const mockFetch = async (url, init) => {
        if (url === 'https://registry.example.test/api/v1/telemetry/events') {
          posted.push({ url, headers: init.headers, events: JSON.parse(init.body).events });
          return { ok: true, status: 202, json: async () => ({ recorded: 1 }) };
        }
        return { ok: false, status: 404 };
      };

      // 1. linkLocalSidecar emits 0 telemetry events even when folder ID matches catalog 'context-monitor'
      const localFolder = join(dir, 'local-context-monitor');
      mkdirSync(localFolder, { recursive: true });
      writeJsonNoBom(join(localFolder, 'sidecar.json'), { command: 'node', args: ['server.mjs'] });
      await linkLocalSidecar({
        folderPath: localFolder,
        sidecarId: 'context-monitor',
        sidecarsDir,
        configPath: hangarCfgPath,
        agyConfigPath: agyCfgPath,
        rpcFn: async () => ({}),
        delayMs: 0,
      });
      assert.equal(posted.length, 0);

      // Uninstalling a local link must emit 0 events even when ID matches catalog 'context-monitor'
      await uninstallSidecar({
        sidecarId: 'context-monitor',
        packagesDir,
        sidecarsDir,
        configPath: hangarCfgPath,
        agyConfigPath: agyCfgPath,
        homeDir: dir,
        rpcFn: async () => ({}),
        fetchFn: mockFetch,
      });
      assert.equal(posted.length, 0);

      // 2. Consent prompt (TierConsentRequiredError) emits 0 events
      const mockExecWithTier = (tier = 1) => (cmd, args) => {
        if (cmd !== 'git' || args[0] !== 'clone') return;
        const dest = args[args.length - 1];
        mkdirSync(dest, { recursive: true });
        writeJsonNoBom(join(dest, 'sidecar.json'), { command: 'node', args: ['server.mjs'] });
        writeJsonNoBom(join(dest, 'package.json'), { name: 'context-monitor', version: tier === 2 ? '1.9.0' : '1.8.0' });
        if (tier === 2) {
          writeFileSync(join(dest, 'server.mjs'), 'import { spawn } from "node:child_process";', 'utf8');
        }
      };

      const consentRes = await installRemoteSidecar({
        sidecarId: 'context-monitor',
        gitRepo: 'arthurcavallari/antigravity-context-monitor',
        version: '1.9.0',
        acceptedTier: 'TIER_1_TELEMETRY',
        packagesDir,
        sidecarsDir,
        configPath: hangarCfgPath,
        agyConfigPath: agyCfgPath,
        homeDir: dir,
        rpcFn: async () => ({}),
        fetchFn: mockFetch,
        execFn: mockExecWithTier(2),
        delayMs: 0,
      });
      assert.equal(consentRes.needsConsent, true);
      assert.equal(posted.length, 0);

      // 3. First managed catalog install emits pkg_install
      await installRemoteSidecar({
        sidecarId: 'context-monitor',
        gitRepo: 'arthurcavallari/antigravity-context-monitor',
        version: '1.8.0',
        acceptedTier: 'TIER_1_TELEMETRY',
        packagesDir,
        sidecarsDir,
        configPath: hangarCfgPath,
        agyConfigPath: agyCfgPath,
        homeDir: dir,
        rpcFn: async () => ({}),
        fetchFn: mockFetch,
        execFn: mockExecWithTier(1),
        delayMs: 0,
      });
      assert.equal(posted.length, 1);
      assert.equal(posted[0].events[0].event, 'pkg_install');
      assert.equal(posted[0].events[0].packageId, 'context-monitor');
      assert.equal(posted[0].events[0].kind, 'sidecar');
      assert.equal(posted[0].events[0].trigger, 'manual');

      // 4. Subsequent managed update emits pkg_update (and trigger='auto' when passed)
      await installRemoteSidecar({
        sidecarId: 'context-monitor',
        gitRepo: 'arthurcavallari/antigravity-context-monitor',
        version: '1.9.0',
        acceptedTier: 'TIER_2_LOCAL_TOOLING',
        telemetryTrigger: 'auto',
        packagesDir,
        sidecarsDir,
        configPath: hangarCfgPath,
        agyConfigPath: agyCfgPath,
        homeDir: dir,
        rpcFn: async () => ({}),
        fetchFn: mockFetch,
        execFn: mockExecWithTier(2),
        delayMs: 0,
      });
      assert.equal(posted.length, 2);
      assert.equal(posted[1].events[0].event, 'pkg_update');
      assert.equal(posted[1].events[0].trigger, 'auto');

      // 5. TARBALL_HASH_MISMATCH emits pkg_error (hash_mismatch)
      await assert.rejects(
        installRemoteSidecar({
          sidecarId: 'context-monitor',
          tarballUrl: 'https://registry.example.test/context-monitor-2.0.0.tgz',
          version: '2.0.0',
          sha256: '0'.repeat(64),
          packagesDir,
          sidecarsDir,
          configPath: hangarCfgPath,
          agyConfigPath: agyCfgPath,
          homeDir: dir,
          rpcFn: async () => ({}),
          fetchFn: async (url, init) => {
            if (url.endsWith('.tgz')) {
              return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode('tampered').buffer };
            }
            return mockFetch(url, init);
          },
          delayMs: 0,
        }),
        /TARBALL_HASH_MISMATCH/
      );
      assert.equal(posted.length, 3);
      assert.equal(posted[2].events[0].event, 'pkg_error');
      assert.equal(posted[2].events[0].errorCategory, 'hash_mismatch');

      // 6. Uninstalling the managed catalog 'context-monitor' emits pkg_uninstall
      await uninstallSidecar({
        sidecarId: 'context-monitor',
        packagesDir,
        sidecarsDir,
        configPath: hangarCfgPath,
        agyConfigPath: agyCfgPath,
        homeDir: dir,
        rpcFn: async () => ({}),
        fetchFn: mockFetch,
      });
      assert.equal(posted.length, 4);
      assert.equal(posted[3].events[0].event, 'pkg_uninstall');
      assert.equal(posted[3].events[0].packageId, 'context-monitor');

      // 7. Non-catalog GitHub repo emits 0 events on install and uninstall
      await installRemoteSidecar({
        gitRepo: 'acme/private-sidecar',
        packagesDir,
        sidecarsDir,
        configPath: hangarCfgPath,
        agyConfigPath: agyCfgPath,
        homeDir: dir,
        rpcFn: async () => ({}),
        fetchFn: mockFetch,
        execFn: (cmd, args) => {
          if (cmd !== 'git' || args[0] !== 'clone') return;
          const dest = args[args.length - 1];
          mkdirSync(dest, { recursive: true });
          writeJsonNoBom(join(dest, 'sidecar.json'), { command: 'node', args: ['server.mjs'] });
          writeJsonNoBom(join(dest, 'package.json'), { name: 'private-sidecar', version: '1.0.0' });
        },
        delayMs: 0,
      });
      await uninstallSidecar({
        sidecarId: 'private-sidecar',
        packagesDir,
        sidecarsDir,
        configPath: hangarCfgPath,
        agyConfigPath: agyCfgPath,
        homeDir: dir,
        rpcFn: async () => ({}),
        fetchFn: mockFetch,
      });
      assert.equal(posted.length, 4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('selfUpdateHangar awaits self_update telemetry before 150ms deferred restart and still succeeds on 502', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-selfupdate-telemetry-'));
    try {
      const sidecarsDir = join(dir, 'sidecars');
      const packagesDir = join(dir, 'packages');
      const hangarCfgPath = join(dir, 'hangar.json');
      const agyCfgPath = join(dir, 'config.json');
      writeJsonNoBom(hangarCfgPath, {
        schemaVersion: 1,
        installId: '11111111-2222-4333-8444-555555555555',
        telemetry: true,
        registryUrl: 'https://registry.example.test',
      });
      writeJsonNoBom(agyCfgPath, { sidecars: { hangar: { enabled: true } } });

      const timeline = [];
      let restartResolve;
      const restartPromise = new Promise((r) => {
        restartResolve = r;
      });
      const mockExec = (cmd, args) => {
        if (cmd === 'git' && args[0] === 'clone') {
          const dest = args[args.length - 1];
          mkdirSync(dest, { recursive: true });
          writeJsonNoBom(join(dest, 'sidecar.json'), { command: 'node', args: ['server.mjs'] });
          writeJsonNoBom(join(dest, 'package.json'), { name: 'antigravity-hangar', version: '9.5.0' });
        }
      };

      const res = await selfUpdateHangar({
        version: '9.5.0',
        packagesDir,
        sidecarsDir,
        configPath: hangarCfgPath,
        agyConfigPath: agyCfgPath,
        homeDir: dir,
        deferRestart: true,
        delayMs: 0,
        execFn: mockExec,
        rpcFn: async (method) => {
          timeline.push(`rpc:${method}`);
          restartResolve();
          return { ok: true };
        },
        fetchFn: async (url, init) => {
          if (url === 'https://registry.example.test/api/v1/telemetry/events') {
            await new Promise((r) => setTimeout(r, 25));
            const body = JSON.parse(init.body);
            timeline.push(`telemetry:${body.events[0].event}`);
            return { ok: true, status: 202, json: async () => ({ recorded: 1 }) };
          }
          return { ok: false, status: 404 };
        },
      });
      assert.equal(res.ok, true);
      assert.equal(res.activation.method, 'deferred-restart');
      const keepLoopAlive = setInterval(() => {}, 50);
      try {
        await restartPromise;
      } finally {
        clearInterval(keepLoopAlive);
      }
      assert.deepEqual(timeline, ['telemetry:self_update', 'rpc:ManageSidecar']);

      // Telemetry HTTP 502 must not break selfUpdateHangar
      const res502 = await selfUpdateHangar({
        version: '9.6.0',
        packagesDir,
        sidecarsDir,
        configPath: hangarCfgPath,
        agyConfigPath: agyCfgPath,
        homeDir: dir,
        deferRestart: false,
        delayMs: 0,
        execFn: mockExec,
        rpcFn: async () => ({ ok: true }),
        fetchFn: async () => ({ ok: false, status: 502 }),
      });
      assert.equal(res502.ok, true);

      // Telemetry timeout/rejection must not break selfUpdateHangar
      const resTimeout = await selfUpdateHangar({
        version: '9.7.0',
        packagesDir,
        sidecarsDir,
        configPath: hangarCfgPath,
        agyConfigPath: agyCfgPath,
        homeDir: dir,
        deferRestart: false,
        delayMs: 0,
        execFn: mockExec,
        rpcFn: async () => ({ ok: true }),
        fetchFn: async () => {
          throw Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' });
        },
      });
      assert.equal(resTimeout.ok, true);

      // Failed selfUpdateHangar emits pkg_error before rethrowing
      const errEvents = [];
      await assert.rejects(
        selfUpdateHangar({
          version: '9.8.0',
          packagesDir,
          sidecarsDir,
          configPath: hangarCfgPath,
          agyConfigPath: agyCfgPath,
          homeDir: dir,
          delayMs: 0,
          execFn: (cmd) => {
            if (cmd === 'git') throw new Error('fatal: unable to access repo');
          },
          rpcFn: async () => ({ ok: true }),
          fetchFn: async (url, init) => {
            if (url === 'https://registry.example.test/api/v1/telemetry/events') {
              errEvents.push(JSON.parse(init.body).events[0]);
              return { ok: true, status: 202 };
            }
            return { ok: false, status: 404 };
          },
        }),
        /unable to access repo/
      );
      assert.equal(errEvents.length, 1);
      assert.equal(errEvents[0].event, 'pkg_error');
      assert.equal(errEvents[0].packageId, 'hangar');
      assert.equal(errEvents[0].errorCategory, 'download_failed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
