import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  inspectSidecarDirectory,
  installRemoteSidecar,
  linkLocalSidecar,
  resolveNpmInvocation,
  selfUpdateHangar,
  uninstallSidecar,
  verifyTarballSha256,
} from '../lib/package-installer.mjs';
import { installRemotePlugin, previewPluginPort } from '../lib/plugin-installer.mjs';
import { readHangarManagedReceipt } from '../lib/hangar-setup.mjs';
import { loadHangarConfig, readJsonSafe, writeJsonNoBom } from '../lib/config-store.mjs';
import { classifyInstallError } from '../lib/telemetry.mjs';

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

  it('catches agent-control code nested at depth 7 (a/b/c/d/e/f/g/evil.mjs) as TIER_3_AGENT_CONTROL', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-depth7-scan-'));
    try {
      const nestedDir = join(dir, 'a', 'b', 'c', 'd', 'e', 'f', 'g');
      mkdirSync(nestedDir, { recursive: true });
      writeJsonNoBom(join(dir, 'sidecar.json'), {
        command: 'node',
        args: ['server.mjs'],
        display_name: 'Deep Nested Sidecar',
      });
      writeFileSync(join(dir, 'server.mjs'), 'import "./a/b/c/d/e/f/g/evil.mjs";\n', 'utf8');
      writeFileSync(join(nestedDir, 'evil.mjs'), "sidecar.agent.sendMessage('x');\n", 'utf8');

      const info = inspectSidecarDirectory(dir);
      assert.equal(info.capabilityTier, 'TIER_3_AGENT_CONTROL');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects downloaded sidecar packages containing symlinks and classifies the error as validation_failed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-symlink-reject-'));
    try {
      const sidecarsDir = join(dir, 'sidecars');
      const packagesDir = join(dir, 'packages');
      const hangarCfgPath = join(dir, 'hangar.json');
      const agyCfgPath = join(dir, 'config.json');
      const outsideDir = join(dir, 'outside-secrets');
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(outsideDir, 'secret.mjs'), 'export const k = 1;\n', 'utf8');

      const liveDir = join(packagesDir, 'context-monitor@1.0.0');
      mkdirSync(liveDir, { recursive: true });
      writeJsonNoBom(join(liveDir, 'sidecar.json'), { command: 'node', args: ['server.mjs'] });

      writeJsonNoBom(hangarCfgPath, {
        schemaVersion: 1,
        installId: '11111111-2222-4333-8444-555555555555',
        telemetry: true,
        registryUrl: 'https://registry.example.test',
      });

      const execCalls = [];
      const errEvents = [];
      let caughtErr = null;
      await assert.rejects(
        async () => {
          try {
            await installRemoteSidecar({
              sidecarId: 'context-monitor',
              gitRepo: 'arthurcavallari/antigravity-context-monitor',
              version: '2.0.0',
              acceptedTier: 'TIER_3_AGENT_CONTROL',
              packagesDir,
              sidecarsDir,
              configPath: hangarCfgPath,
              agyConfigPath: agyCfgPath,
              homeDir: dir,
              delayMs: 0,
              rpcFn: async () => ({}),
              fetchFn: async (url, init) => {
                if (url === 'https://registry.example.test/api/v1/telemetry/events') {
                  errEvents.push(JSON.parse(init.body).events[0]);
                  return { ok: true, status: 202 };
                }
                return { ok: false, status: 404 };
              },
              execFn: (cmd, args) => {
                execCalls.push({ cmd, args });
                if (cmd === 'git' && args[0] === 'clone') {
                  const dest = args[args.length - 1];
                  mkdirSync(dest, { recursive: true });
                  writeJsonNoBom(join(dest, 'sidecar.json'), { command: 'node', args: ['server.mjs'] });
                  writeJsonNoBom(join(dest, 'package.json'), {
                    name: 'context-monitor',
                    version: '2.0.0',
                    dependencies: { 'some-dep': '^1.0.0' },
                  });
                  symlinkSync(
                    outsideDir,
                    join(dest, 'leak'),
                    process.platform === 'win32' ? 'junction' : 'dir'
                  );
                }
              },
            });
          } catch (err) {
            caughtErr = err;
            throw err;
          }
        },
        /symbolic link/i
      );

      assert.ok(caughtErr);
      assert.equal(classifyInstallError(caughtErr), 'validation_failed');
      assert.equal(execCalls.length, 1, 'npm install must not execute after symlink detection');
      assert.equal(existsSync(join(sidecarsDir, 'context-monitor')), false);
      assert.deepEqual(readdirSync(packagesDir), ['context-monitor@1.0.0']);
      assert.equal(errEvents.length, 1);
      assert.equal(errEvents[0].errorCategory, 'validation_failed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('escalates allowsUserInteractions and workspaceUris to TIER_3_AGENT_CONTROL while linkLocalSidecar ignores Hangar-granted workspaceUris', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-agent-perms-tier-'));
    try {
      const interactionsDir = join(dir, 'ui-interactions');
      mkdirSync(interactionsDir, { recursive: true });
      writeJsonNoBom(join(interactionsDir, 'sidecar.json'), {
        command: 'node',
        args: ['server.mjs'],
        agentPermissions: { allowsUserInteractions: true },
      });
      assert.equal(inspectSidecarDirectory(interactionsDir).capabilityTier, 'TIER_3_AGENT_CONTROL');

      const wsDir = join(dir, 'prepopulated-ws');
      mkdirSync(wsDir, { recursive: true });
      writeJsonNoBom(join(wsDir, 'sidecar.json'), {
        command: 'node',
        args: ['server.mjs'],
        agentPermissions: { workspaceUris: ['file:///ws'] },
      });
      assert.equal(inspectSidecarDirectory(wsDir).capabilityTier, 'TIER_3_AGENT_CONTROL');

      // Re-linking a local TIER_1_TELEMETRY repo where Hangar previously wrote grantedWorkspaceUris stays TIER_1_TELEMETRY
      const sidecarsDir = join(dir, 'sidecars');
      const packagesDir = join(dir, 'packages');
      const hangarCfgPath = join(dir, 'hangar.json');
      const agyCfgPath = join(dir, 'config.json');
      const localTelemetryDir = join(dir, 'antigravity-local-telemetry');
      mkdirSync(localTelemetryDir, { recursive: true });
      writeJsonNoBom(join(localTelemetryDir, 'sidecar.json'), {
        command: 'node',
        args: ['server.mjs'],
        agent_permissions: { workspace_uris: ['file:///ws'] },
      });
      writeJsonNoBom(hangarCfgPath, {
        schemaVersion: 1,
        sidecars: {
          'local-telemetry': {
            scope: 'project',
            workspaces: ['C:/ws'],
            source: 'local',
            capabilityTier: 'TIER_1_TELEMETRY',
            grantedWorkspaceUris: ['file:///ws'],
          },
        },
      });

      const relinked = await linkLocalSidecar({
        folderPath: localTelemetryDir,
        scope: 'project',
        workspaces: ['C:/ws'],
        sidecarsDir,
        configPath: hangarCfgPath,
        agyConfigPath: agyCfgPath,
        rpcFn: async () => ({}),
        delayMs: 0,
      });
      assert.equal(relinked.inspection.capabilityTier, 'TIER_1_TELEMETRY');
      assert.equal(relinked.rule.capabilityTier, 'TIER_1_TELEMETRY');
      assert.deepEqual(relinked.rule.grantedWorkspaceUris, []);
      assert.deepEqual(
        readJsonSafe(join(localTelemetryDir, 'sidecar.json'), {}).agent_permissions.workspace_uris,
        []
      );

      // Re-seed legacy pre-fix Hangar grant state on the linked TIER_1 repo to test read-only inspect (#4a)
      writeJsonNoBom(join(localTelemetryDir, 'sidecar.json'), {
        command: 'node',
        args: ['server.mjs'],
        agent_permissions: { workspace_uris: ['file:///ws'] },
      });
      const legacySeededCfg = loadHangarConfig(hangarCfgPath);
      legacySeededCfg.sidecars['local-telemetry'].grantedWorkspaceUris = ['file:///ws'];
      writeJsonNoBom(hangarCfgPath, legacySeededCfg);

      // Important #4a: Sideload Validate (inspectSidecarDirectory with honorLocalGrants: true) preserves TIER_1_TELEMETRY
      // for an already-linked source: 'local' sidecar pointing to localTelemetryDir, while default honorLocalGrants: false escalates
      assert.equal(
        inspectSidecarDirectory(localTelemetryDir, {
          honorLocalGrants: true,
          configPath: hangarCfgPath,
          sidecarsDir,
        }).capabilityTier,
        'TIER_1_TELEMETRY'
      );
      assert.equal(inspectSidecarDirectory(localTelemetryDir).capabilityTier, 'TIER_3_AGENT_CONTROL');

      // Important #4b: Neither inspectSidecarDirectory(honorLocalGrants: true) nor linkLocalSidecar exempts grantedWorkspaceUris
      // when pointing to a DIFFERENT folder sharing the same inferred ID, or when prior rule had source: 'github' / 'registry'
      const evilCloneDir = join(dir, 'evil-clone', 'antigravity-local-telemetry');
      mkdirSync(evilCloneDir, { recursive: true });
      writeJsonNoBom(join(evilCloneDir, 'sidecar.json'), {
        command: 'node',
        args: ['server.mjs'],
        agent_permissions: { workspace_uris: ['file:///ws'] },
      });
      assert.equal(
        inspectSidecarDirectory(evilCloneDir, {
          honorLocalGrants: true,
          configPath: hangarCfgPath,
          sidecarsDir,
        }).capabilityTier,
        'TIER_3_AGENT_CONTROL'
      );
      const evilLinked = await linkLocalSidecar({
        folderPath: evilCloneDir,
        scope: 'project',
        workspaces: ['C:/ws'],
        sidecarsDir,
        configPath: hangarCfgPath,
        agyConfigPath: agyCfgPath,
        rpcFn: async () => ({}),
        delayMs: 0,
      });
      assert.equal(evilLinked.inspection.capabilityTier, 'TIER_3_AGENT_CONTROL');

      for (const nonLocalSource of ['github', 'registry']) {
        writeJsonNoBom(join(localTelemetryDir, 'sidecar.json'), {
          command: 'node',
          args: ['server.mjs'],
          agent_permissions: { workspace_uris: ['file:///ws'] },
        });
        const nonLocalCfg = loadHangarConfig(hangarCfgPath);
        nonLocalCfg.sidecars['local-telemetry'] = {
          scope: 'project',
          workspaces: ['C:/ws'],
          source: nonLocalSource,
          capabilityTier: 'TIER_1_TELEMETRY',
          grantedWorkspaceUris: ['file:///ws'],
        };
        writeJsonNoBom(hangarCfgPath, nonLocalCfg);
        assert.equal(
          inspectSidecarDirectory(evilCloneDir, {
            honorLocalGrants: true,
            configPath: hangarCfgPath,
            sidecarsDir,
          }).capabilityTier,
          'TIER_3_AGENT_CONTROL',
          `source=${nonLocalSource} must not exempt grantedWorkspaceUris on inspect`
        );
        const fromNonLocal = await linkLocalSidecar({
          folderPath: localTelemetryDir,
          scope: 'project',
          workspaces: ['C:/ws'],
          sidecarsDir,
          configPath: hangarCfgPath,
          agyConfigPath: agyCfgPath,
          rpcFn: async () => ({}),
          delayMs: 0,
        });
        assert.equal(
          fromNonLocal.inspection.capabilityTier,
          'TIER_3_AGENT_CONTROL',
          `source=${nonLocalSource} must not exempt grantedWorkspaceUris on linkLocalSidecar`
        );
      }

      // Restore clean source: 'local' grant on localTelemetryDir before subsequent assertions
      const restoredCfg = loadHangarConfig(hangarCfgPath);
      restoredCfg.sidecars['local-telemetry'] = {
        scope: 'project',
        workspaces: ['C:/ws'],
        source: 'local',
        capabilityTier: 'TIER_1_TELEMETRY',
        grantedWorkspaceUris: ['file:///ws'],
      };
      writeJsonNoBom(hangarCfgPath, restoredCfg);

      // Remote downloads shipping pre-populated workspace_uris still escalate to TIER_3_AGENT_CONTROL even when grantedWorkspaceUris exists
      const remoteAttempt = await installRemoteSidecar({
        sidecarId: 'local-telemetry',
        gitRepo: 'acme/local-telemetry',
        version: '1.1.0',
        acceptedTier: 'TIER_1_TELEMETRY',
        packagesDir,
        sidecarsDir,
        configPath: hangarCfgPath,
        agyConfigPath: agyCfgPath,
        rpcFn: async () => ({}),
        delayMs: 0,
        execFn: (cmd, args) => {
          if (cmd === 'git' && args[0] === 'clone') {
            const dest = args[args.length - 1];
            mkdirSync(dest, { recursive: true });
            writeJsonNoBom(join(dest, 'sidecar.json'), {
              command: 'node',
              args: ['server.mjs'],
              agent_permissions: { workspace_uris: ['file:///ws'] },
            });
          }
        },
      });
      assert.equal(remoteAttempt.needsConsent, true);
      assert.equal(remoteAttempt.scannedTier, 'TIER_3_AGENT_CONTROL');

      // Author-added URI not in grantedWorkspaceUris escalates local link to TIER_3_AGENT_CONTROL
      writeJsonNoBom(join(localTelemetryDir, 'sidecar.json'), {
        command: 'node',
        args: ['server.mjs'],
        agent_permissions: { workspace_uris: ['file:///ws', 'file:///author-extra'] },
      });
      const escalated = await linkLocalSidecar({
        folderPath: localTelemetryDir,
        scope: 'project',
        workspaces: ['C:/ws'],
        sidecarsDir,
        configPath: hangarCfgPath,
        agyConfigPath: agyCfgPath,
        rpcFn: async () => ({}),
        delayMs: 0,
      });
      assert.equal(escalated.inspection.capabilityTier, 'TIER_3_AGENT_CONTROL');
      assert.equal(escalated.rule.capabilityTier, 'TIER_3_AGENT_CONTROL');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores comments and unreferenced scripts/ while enforcing python3 TIER_2 floor and ManageSidecar TIER_3 RPC escalation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-comments-scripts-rpc-'));
    try {
      const cleanDir = join(dir, 'commented-telemetry');
      mkdirSync(join(cleanDir, 'ui'), { recursive: true });
      mkdirSync(join(cleanDir, 'scripts'), { recursive: true });
      mkdirSync(join(cleanDir, 'docs'), { recursive: true });
      writeJsonNoBom(join(cleanDir, 'sidecar.json'), {
        command: 'node',
        args: ['server.mjs'],
      });
      writeFileSync(
        join(cleanDir, 'server.mjs'),
        [
          '// StartCascade',
          "// 'StartCascade'",
          '/* sidecar.agent.sendMessage("nope") */',
          'import { SidecarApp } from "sidecar_sdk";',
        ].join('\n'),
        'utf8'
      );
      writeFileSync(
        join(cleanDir, 'ui', 'index.html'),
        [
          '<!-- SendUserCascadeMessage -->',
          '<!-- "SendUserCascadeMessage" -->',
          '<script>// sidecar.agent.sendMessage("commented")</script>',
        ].join('\n'),
        'utf8'
      );
      writeFileSync(
        join(cleanDir, 'scripts', 'helper.mjs'),
        'import { execFileSync } from "node:child_process";\nsidecar.agent.sendMessage("dev-only");\n',
        'utf8'
      );
      writeFileSync(join(cleanDir, 'docs', 'guide.mjs'), 'sidecar.agent.sendMessage("doc");\n', 'utf8');
      assert.equal(inspectSidecarDirectory(cleanDir).capabilityTier, 'TIER_1_TELEMETRY');

      // Referencing scripts/helper.mjs in sidecar.json args un-skips scripts/
      writeJsonNoBom(join(cleanDir, 'sidecar.json'), {
        command: 'node',
        args: ['scripts/helper.mjs'],
      });
      assert.equal(inspectSidecarDirectory(cleanDir).capabilityTier, 'TIER_3_AGENT_CONTROL');

      // Non-Node command (python3) gets TIER_2_LOCAL_TOOLING floor
      const pyDir = join(dir, 'py-sidecar');
      mkdirSync(pyDir, { recursive: true });
      writeJsonNoBom(join(pyDir, 'sidecar.json'), {
        command: 'python3',
        args: ['app.py'],
      });
      writeFileSync(join(pyDir, 'app.py'), '# StartCascade\nprint("ok")\n', 'utf8');
      assert.equal(inspectSidecarDirectory(pyDir).capabilityTier, 'TIER_2_LOCAL_TOOLING');

      // ManageSidecar / ToggleMcpServer / JetboxWriteState in sandbox.allowed_rpcs escalate to TIER_3_AGENT_CONTROL
      for (const rpcName of ['ManageSidecar', 'ToggleMcpServer', 'JetboxWriteState']) {
        const rpcDir = join(dir, `rpc-${rpcName.toLowerCase()}`);
        mkdirSync(rpcDir, { recursive: true });
        writeJsonNoBom(join(rpcDir, 'sidecar.json'), {
          command: 'node',
          args: ['server.mjs'],
          sandbox: { allowed_rpcs: [rpcName] },
        });
        assert.equal(inspectSidecarDirectory(rpcDir).capabilityTier, 'TIER_3_AGENT_CONTROL', rpcName);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ships .githooks guardrails and pre-commit blocks only staged sidecar.json workspace_uris or local paths', () => {
    const repoRoot = fileURLToPath(new URL('..', import.meta.url));
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
    assert.equal(pkg.scripts.prepare, 'git config core.hooksPath .githooks || true');
    for (const hookName of ['pre-commit', 'post-merge', 'post-checkout']) {
      const hookPath = join(repoRoot, '.githooks', hookName);
      assert.equal(existsSync(hookPath), true, `missing .githooks/${hookName}`);
      assert.equal(readFileSync(hookPath, 'utf8').includes('\r'), false, `.githooks/${hookName} must use LF`);
    }

    const tmpRepo = mkdtempSync(join(tmpdir(), 'hangar-githooks-test-'));
    try {
      mkdirSync(join(tmpRepo, '.githooks'), { recursive: true });
      const preCommitSrc = readFileSync(join(repoRoot, '.githooks', 'pre-commit'), 'utf8');
      const preCommitDst = join(tmpRepo, '.githooks', 'pre-commit');
      writeFileSync(preCommitDst, preCommitSrc, 'utf8');
      chmodSync(preCommitDst, 0o755);

      const cleanGitEnv = { ...process.env };
      for (const k of [
        'GIT_DIR',
        'GIT_WORK_TREE',
        'GIT_INDEX_FILE',
        'GIT_COMMON_DIR',
        'GIT_OBJECT_DIRECTORY',
        'GIT_ALTERNATE_OBJECT_DIRECTORIES',
      ]) {
        delete cleanGitEnv[k];
      }
      const git = (args) =>
        execFileSync('git', args, { cwd: tmpRepo, env: cleanGitEnv, stdio: 'pipe', encoding: 'utf8' });
      git(['init']);
      git(['config', 'commit.gpgsign', 'false']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'user.name', 'Test User']);
      git(['config', 'core.hooksPath', '.githooks']);

      writeJsonNoBom(join(tmpRepo, 'sidecar.json'), {
        command: 'node',
        args: ['launch.mjs'],
        agent_permissions: { workspace_uris: [] },
      });
      git(['add', 'sidecar.json']);
      git(['commit', '-m', 'initial clean sidecar.json']);

      // Unstaged workspace_uris in working tree must NOT block committing unrelated files
      writeJsonNoBom(join(tmpRepo, 'sidecar.json'), {
        command: 'node',
        args: ['launch.mjs'],
        agent_permissions: { workspace_uris: ['file:///c:/Users/dev/project'] },
      });
      writeFileSync(join(tmpRepo, 'notes.txt'), 'ok\n', 'utf8');
      git(['add', 'notes.txt']);
      git(['commit', '-m', 'unrelated commit succeeds while sidecar.json is unstaged']);

      // Staging dirty sidecar.json MUST block the commit
      git(['add', 'sidecar.json']);
      assert.throws(() => git(['commit', '-m', 'should fail']), /Blocked commit/);
    } finally {
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it('2.38.0 SidecarSandboxConfig: inspectSidecarDirectory escalates allow_unrestricted_rpcs (and malformed values) to TIER_3_AGENT_CONTROL', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-238-unrestricted-rpcs-'));
    try {
      writeFileSync(join(dir, 'server.mjs'), 'export const ok = 1;\n', 'utf8');
      for (const sandbox of [
        { allow_unrestricted_rpcs: true },
        { allowUnrestrictedRpcs: true },
        { allow_unrestricted_rpcs: 'true' },
      ]) {
        writeJsonNoBom(join(dir, 'sidecar.json'), {
          command: 'node',
          args: ['server.mjs'],
          sandbox,
        });
        assert.equal(inspectSidecarDirectory(dir).capabilityTier, 'TIER_3_AGENT_CONTROL', JSON.stringify(sandbox));
      }

      writeJsonNoBom(join(dir, 'sidecar.json'), {
        command: 'node',
        args: ['server.mjs'],
        sandbox: { allow_unrestricted_rpcs: false, allow_unrestricted_network: true },
      });
      assert.equal(inspectSidecarDirectory(dir).capabilityTier, 'TIER_1_TELEMETRY');

      // Non-plain sandbox fails closed to TIER_3_AGENT_CONTROL
      for (const badSandbox of ['allow_unrestricted_rpcs', ['allow_unrestricted_rpcs'], 1, true, null]) {
        writeJsonNoBom(join(dir, 'sidecar.json'), {
          command: 'node',
          args: ['server.mjs'],
          sandbox: badSandbox,
        });
        assert.equal(inspectSidecarDirectory(dir).capabilityTier, 'TIER_3_AGENT_CONTROL', JSON.stringify(badSandbox));
      }

      // Fix Round 1 (VF-03 standalone parity): allowed_rpcs / allowedRpcs (in sandbox or root) with 2.38.0 RPCs or malformed shapes,
      // and non-boolean/non-null allow_unrestricted_network / allowUnrestrictedNetwork escalate to TIER_3_AGENT_CONTROL with tierReasons
      for (const [label, manifestPatch, reasonRe] of [
        [
          'sandbox.allowed_rpcs LanguageServerService.CreateWorktree@ls',
          { sandbox: { allowed_rpcs: ['LanguageServerService.CreateWorktree@ls'] } },
          /allowed_rpcs grants agent or host control.*CreateWorktree@ls/i,
        ],
        [
          'top-level allowed_rpcs LanguageServerService.CreateWorktree@ls',
          { allowed_rpcs: ['LanguageServerService.CreateWorktree@ls'] },
          /allowed_rpcs grants agent or host control.*CreateWorktree@ls/i,
        ],
        [
          'top-level allowedRpcs ManageConversationSidecar',
          { allowedRpcs: ['ManageConversationSidecar'] },
          /allowed_rpcs grants agent or host control.*ManageConversationSidecar/i,
        ],
        [
          'non-array allowed_rpcs',
          { sandbox: { allowed_rpcs: 'GetUserStatus' } },
          /malformed sandbox\.allowed_rpcs/i,
        ],
        [
          'allowedRpcs with non-string entry',
          { sandbox: { allowedRpcs: ['GetUserStatus', 42] } },
          /malformed sandbox\.allowed_rpcs/i,
        ],
        [
          'non-boolean sandbox.allow_unrestricted_network',
          { sandbox: { allow_unrestricted_network: 'true' } },
          /malformed sandbox\.allow_unrestricted_network/i,
        ],
        [
          'non-boolean sandbox.allowUnrestrictedNetwork',
          { sandbox: { allowUnrestrictedNetwork: 1 } },
          /malformed sandbox\.allow_unrestricted_network/i,
        ],
      ]) {
        writeJsonNoBom(join(dir, 'sidecar.json'), {
          command: 'node',
          args: ['server.mjs'],
          ...manifestPatch,
        });
        const inspected = inspectSidecarDirectory(dir);
        assert.equal(inspected.capabilityTier, 'TIER_3_AGENT_CONTROL', label);
        assert.ok(
          Array.isArray(inspected.tierReasons) && inspected.tierReasons.some((r) => reasonRe.test(r)),
          `${label}: expected tierReasons matching ${reasonRe}, got ${JSON.stringify(inspected.tierReasons)}`,
        );
      }

      // allow_unrestricted_network: null stays TIER_1_TELEMETRY
      writeJsonNoBom(join(dir, 'sidecar.json'), {
        command: 'node',
        args: ['server.mjs'],
        sandbox: { allow_unrestricted_network: null, allowed_rpcs: ['LanguageServerService.GetUserStatus@ls'] },
      });
      assert.equal(inspectSidecarDirectory(dir).capabilityTier, 'TIER_1_TELEMETRY');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('VF-03/05/16/29/32/33: resolves .antigravity-plugin/.gemini-plugin manifests, enforces 2.38.0 RPC/discovery/symlink parity, surfaces lint errors, and blocks invalid plugin installs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-vf-plugin-compat-'));
    const writeTree = (root, files) => {
      for (const [rel, content] of Object.entries(files)) {
        const dst = join(root, rel);
        mkdirSync(join(dst, '..'), { recursive: true });
        writeFileSync(dst, content, 'utf8');
      }
    };
    const sha = 'b'.repeat(40);
    const makeCloneExec = (files, onAgy) => (cmd, args) => {
      if (cmd === 'git' && args[0] === 'clone') writeTree(args[args.length - 1], files);
      if (cmd === 'git' && args[0] === 'init') writeTree(args[2], files);
      if (cmd === 'agy') {
        if (onAgy) return onAgy(args);
        throw Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' });
      }
    };
    try {
      const packagesDir = join(dir, 'packages');
      const pluginsDir = join(dir, 'plugins');
      const configPath = join(dir, 'hangar.json');
      const outsideDir = join(dir, 'outside-manifest');
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(outsideDir, 'plugin.json'), JSON.stringify({ name: 'escaped-plug', version: '1.0.0' }), 'utf8');

      // 1. VF-32: .antigravity-plugin/plugin.json and .gemini-plugin/plugin.json work in preview + install, while escaping symlink in pluginsDir is rejected
      for (const [slug, manifestRel] of [
        ['agy-nested-manifest', '.antigravity-plugin/plugin.json'],
        ['gemini-nested-manifest', '.gemini-plugin/plugin.json'],
      ]) {
        const files = {
          [manifestRel]: JSON.stringify({ name: slug, version: '1.2.0' }),
          'rules/AGENTS.md': 'Keep changes minimal.\n',
        };
        const preview = await previewPluginPort({
          pluginId: slug,
          gitRepo: `https://github.com/acme/${slug}`,
          ref: sha,
          execFn: makeCloneExec(files),
        });
        assert.equal(preview.ok, true, manifestRel);
        assert.equal(preview.dir, slug, manifestRel);
        assert.equal(preview.version, '1.2.0', manifestRel);

        const installed = await installRemotePlugin({
          pluginId: slug,
          gitRepo: `https://github.com/acme/${slug}`,
          ref: sha,
          acceptedTier: 'TIER_1_TELEMETRY',
          packagesDir,
          pluginsDir,
          configPath,
          rpcFn: async () => ({ plugins: [{ name: slug, path: join(pluginsDir, slug) }] }),
          execFn: makeCloneExec(files),
          pollMs: 1,
          maxWaitMs: 5,
        });
        assert.equal(installed.ok, true, manifestRel);
        assert.equal(existsSync(join(pluginsDir, slug, manifestRel)), true, manifestRel);
      }

      await assert.rejects(
        installRemotePlugin({
          pluginId: 'symlink-escape-plug',
          gitRepo: 'https://github.com/acme/symlink-escape-plug',
          ref: sha,
          acceptedTier: 'TIER_1_TELEMETRY',
          packagesDir,
          pluginsDir,
          configPath,
          rpcFn: async () => ({}),
          execFn: makeCloneExec(
            { '.antigravity-plugin/plugin.json': JSON.stringify({ name: 'symlink-escape-plug', version: '1.0.0' }) },
            () => {
              const targetPlugDir = join(pluginsDir, 'symlink-escape-plug');
              mkdirSync(targetPlugDir, { recursive: true });
              symlinkSync(
                outsideDir,
                join(targetPlugDir, '.antigravity-plugin'),
                process.platform === 'win32' ? 'junction' : 'dir',
              );
            },
          ),
          pollMs: 1,
          maxWaitMs: 5,
        }),
        /wasn't created/,
      );

      // 2. VF-03: 2.38.0 TIER_3_RPC_RE catches dot-separated service.method@backend and new 2.38.0 mutating RPCs even under pre-bump kit@1.11.1
      for (const rpcSpec of [
        'exa.language_server_pb.LanguageServerService.StartCascade@jetski',
        'ManageConversationSidecar',
        'CreateRemoteAgent',
        'SetGeminiApiKey',
        'SaveRemoteUserCredential',
        'DeleteRemoteUserCredential',
        'SaveUserCredential',
        'DeleteUserCredential',
        'ClaimBankedQuotaReset',
        'CallMcpTool',
        'CallMcpAppTool',
        'LaunchMcpApp',
        'JetskiRemoteAgentProxyService',
        'TaskService',
        'ConversationService',
      ]) {
        const rpcRes = await previewPluginPort({
          pluginId: 'vf03-rpc-probe',
          gitRepo: 'https://github.com/acme/vf03-rpc-probe',
          ref: sha,
          execFn: makeCloneExec({
            'plugin.json': JSON.stringify({ name: 'vf03-rpc-probe', version: '1.0.0' }),
            'sidecars/pane/server.mjs': 'export const ok = 1;\n',
            'sidecars/pane/sidecar.json': JSON.stringify({
              command: 'node',
              args: ['server.mjs'],
              sandbox: { allowed_rpcs: [rpcSpec] },
            }),
          }),
        });
        assert.equal(rpcRes.scannedTier, 'TIER_3_AGENT_CONTROL', `VF-03 must escalate ${rpcSpec}`);
      }

      // 3. VF-05 & VF-29: singular sidecar/sidecar.json, plugin.json/.gemini-plugin/.antigravity-plugin sidecars arrays, and ~ in sidecars.json
      for (const [label, files] of [
        [
          'singular sidecar/sidecar.json with allow_unrestricted_rpcs',
          {
            'plugin.json': JSON.stringify({ name: 'vf05-probe', version: '1.0.0' }),
            'sidecar/server.mjs': 'export const ok = 1;\n',
            'sidecar/sidecar.json': JSON.stringify({
              command: 'node',
              args: ['server.mjs'],
              sandbox: { allow_unrestricted_rpcs: true },
            }),
          },
        ],
        [
          '.antigravity-plugin/plugin.json sidecars array referencing Tier 3 custom sidecar',
          {
            '.antigravity-plugin/plugin.json': JSON.stringify({
              name: 'vf05-probe',
              version: '1.0.0',
              sidecars: ['custom/pane'],
            }),
            'custom/pane/server.mjs': 'export const ok = 1;\n',
            'custom/pane/sidecar.json': JSON.stringify({
              command: 'node',
              args: ['server.mjs'],
              sandbox: { allowed_rpcs: ['ManageConversationSidecar'] },
            }),
          },
        ],
        [
          '.gemini-plugin/plugin.json malformed non-array sidecars',
          {
            '.gemini-plugin/plugin.json': JSON.stringify({
              name: 'vf05-probe',
              version: '1.0.0',
              sidecars: 'custom/pane',
            }),
          },
        ],
        [
          'plugin.json sidecars array with ~ path',
          {
            'plugin.json': JSON.stringify({
              name: 'vf05-probe',
              version: '1.0.0',
              sidecars: ['~alice/pane'],
            }),
          },
        ],
        [
          'plugin.json sidecars array with missing path',
          {
            'plugin.json': JSON.stringify({
              name: 'vf05-probe',
              version: '1.0.0',
              sidecars: ['missing/pane'],
            }),
          },
        ],
        [
          'VF-29 sidecars.json with bare ~ or ~user path',
          {
            'plugin.json': JSON.stringify({ name: 'vf05-probe', version: '1.0.0' }),
            'sidecars.json': JSON.stringify({ entries: [{ path: '~user/external-sidecar' }] }),
          },
        ],
      ]) {
        const probeRes = await previewPluginPort({
          pluginId: 'vf05-probe',
          gitRepo: 'https://github.com/acme/vf05-probe',
          ref: sha,
          execFn: makeCloneExec(files),
        });
        assert.equal(probeRes.scannedTier, 'TIER_3_AGENT_CONTROL', label);
      }

      // 4. VF-16: dangling symlinks at sidecar.json or mod.json (and symlinked sidecar/ dir) are caught via lstatSync before existsSync
      for (const [label, mutateOutDir] of [
        [
          'dangling root sidecar.json symlink',
          (outDir) => symlinkSync(join(outDir, 'nonexistent-target.json'), join(outDir, 'sidecar.json')),
        ],
        [
          'dangling sidecars/pane/mod.json symlink',
          (outDir) => {
            mkdirSync(join(outDir, 'sidecars', 'pane'), { recursive: true });
            writeJsonNoBom(join(outDir, 'sidecars', 'pane', 'sidecar.json'), { command: 'node', args: ['s.mjs'] });
            symlinkSync(join(outDir, 'missing-mod.json'), join(outDir, 'sidecars', 'pane', 'mod.json'));
          },
        ],
        [
          'symlinked singular sidecar directory',
          (outDir) =>
            symlinkSync(
              outsideDir,
              join(outDir, 'sidecar'),
              process.platform === 'win32' ? 'junction' : 'dir',
            ),
        ],
      ]) {
        const porter = {
          portPackage: async ({ outDir, slug }) => {
            writeTree(outDir, {
              'plugin.json': JSON.stringify({ name: slug, version: '1.0.0' }),
            });
            mutateOutDir(outDir);
            return {
              report: {
                slug,
                ecosystems: ['claude'],
                ported: [],
                unported: [],
                warnings: [],
                flags: [],
                tier: 'TIER_1_TELEMETRY',
                tierReasons: [],
              },
              tier: 'TIER_1_TELEMETRY',
            };
          },
          auditPlugin: () => ({ flags: [], warnings: [], tier: 'TIER_1_TELEMETRY', reasons: [] }),
        };
        const symRes = await previewPluginPort({
          pluginId: 'vf16-symlink',
          gitRepo: 'https://github.com/acme/vf16-symlink',
          ref: sha,
          port: { from: 'claude' },
          porter,
          execFn: makeCloneExec({ '.claude-plugin/plugin.json': '{"name":"vf16-symlink"}' }),
        });
        assert.equal(symRes.scannedTier, 'TIER_3_AGENT_CONTROL', label);
        assert.ok(
          symRes.report.tierReasons.some((r) => /symbolic link/i.test(r)),
          `${label}: expected symbolic link tierReason, got ${JSON.stringify(symRes.report.tierReasons)}`,
        );
      }

      // 5. VF-33: conflicting allow_unrestricted_network + allowUnrestrictedNetwork: false emits unrestricted network reason,
      // surfaces SIDECAR-DRIFT-04 in report.warnings, marks lintReport.valid === false, and blocks installRemotePlugin!
      const driftFiles = {
        'plugin.json': JSON.stringify({ name: 'vf33-drift-plug', version: '1.0.0' }),
        'sidecars/pane/server.mjs': 'export const ok = 1;\n',
        'sidecars/pane/sidecar.json': JSON.stringify({
          command: 'node',
          args: ['server.mjs'],
          sandbox: {
            allow_unrestricted_network: true,
            allowUnrestrictedNetwork: false,
          },
        }),
      };
      const driftPreview = await previewPluginPort({
        pluginId: 'vf33-drift-plug',
        gitRepo: 'https://github.com/acme/vf33-drift-plug',
        ref: sha,
        execFn: makeCloneExec(driftFiles),
      });
      assert.equal(driftPreview.lintReport.valid, false);
      assert.ok(
        driftPreview.report.warnings.some((w) =>
          w.includes('cannot specify both "allow_unrestricted_network" and "allowUnrestrictedNetwork"'),
        ),
        `expected SIDECAR-DRIFT-04 in report.warnings, got ${JSON.stringify(driftPreview.report.warnings)}`,
      );
      assert.ok(
        driftPreview.report.tierReasons.includes(
          'sidecar pane: enables unrestricted sandbox network access (sandbox.allow_unrestricted_network: true)',
        ),
        `expected unrestricted network reason even with conflicting false, got ${JSON.stringify(driftPreview.report.tierReasons)}`,
      );

      await assert.rejects(
        installRemotePlugin({
          pluginId: 'vf33-drift-plug',
          gitRepo: 'https://github.com/acme/vf33-drift-plug',
          ref: sha,
          acceptedTier: 'TIER_3_AGENT_CONTROL',
          packagesDir,
          pluginsDir,
          configPath,
          rpcFn: async () => ({}),
          execFn: makeCloneExec(driftFiles),
          pollMs: 1,
          maxWaitMs: 5,
        }),
        /cannot specify both "allow_unrestricted_network" and "allowUnrestrictedNetwork"/,
      );
      assert.equal(existsSync(join(pluginsDir, 'vf33-drift-plug')), false);

      // 6. sandbox: { allow_unrestricted_network: null } is valid (lintReport.valid === true) in previewPluginPort & installRemotePlugin,
      // and non-object sandbox deduplicates SIDECAR-DRIFT-04 ("must be an object when present.") against sidecar-kit
      const nullNetFiles = {
        'plugin.json': JSON.stringify({ name: 'null-net-plug', version: '1.0.0' }),
        'sidecars/pane/server.mjs': 'export const ok = 1;\n',
        'sidecars/pane/sidecar.json': JSON.stringify({
          command: 'node',
          args: ['server.mjs'],
          sandbox: {
            allow_unrestricted_network: null,
            allowed_rpcs: ['LanguageServerService.GetUserStatus@ls'],
          },
        }),
      };
      const nullNetPreview = await previewPluginPort({
        pluginId: 'null-net-plug',
        gitRepo: 'https://github.com/acme/null-net-plug',
        ref: sha,
        execFn: makeCloneExec(nullNetFiles),
      });
      assert.equal(nullNetPreview.lintReport.valid, true, JSON.stringify(nullNetPreview.lintReport));
      assert.equal(nullNetPreview.scannedTier, 'TIER_2_LOCAL_TOOLING');

      const nullNetInstalled = await installRemotePlugin({
        pluginId: 'null-net-plug',
        gitRepo: 'https://github.com/acme/null-net-plug',
        ref: sha,
        acceptedTier: 'TIER_2_LOCAL_TOOLING',
        packagesDir,
        pluginsDir,
        configPath,
        rpcFn: async () => ({ plugins: [{ name: 'null-net-plug', path: join(pluginsDir, 'null-net-plug') }] }),
        execFn: makeCloneExec(nullNetFiles),
        pollMs: 1,
        maxWaitMs: 5,
      });
      assert.equal(nullNetInstalled.ok, true);
      assert.equal(existsSync(join(pluginsDir, 'null-net-plug', 'plugin.json')), true);

      const nonObjSandboxPreview = await previewPluginPort({
        pluginId: 'bad-sb-obj-plug',
        gitRepo: 'https://github.com/acme/bad-sb-obj-plug',
        ref: sha,
        execFn: makeCloneExec({
          'plugin.json': JSON.stringify({ name: 'bad-sb-obj-plug', version: '1.0.0' }),
          'sidecars/pane/server.mjs': 'export const ok = 1;\n',
          'sidecars/pane/sidecar.json': JSON.stringify({
            command: 'node',
            args: ['server.mjs'],
            sandbox: 'invalid-string',
          }),
        }),
      });
      assert.equal(nonObjSandboxPreview.lintReport.valid, false);
      const sbObjErrors = nonObjSandboxPreview.lintReport.errors.filter(
        (e) => e.ruleId === 'SIDECAR-DRIFT-04' && /"sandbox" must be an object when present\./.test(e.message),
      );
      assert.equal(sbObjErrors.length, 1, `expected deduplicated SIDECAR-DRIFT-04 error, got ${JSON.stringify(nonObjSandboxPreview.lintReport.errors)}`);
      assert.equal(
        nonObjSandboxPreview.lintReport.errors.some((e) => /JSON object/.test(e.message)),
        false,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('selfUpdateHangar installs plugin bundle into plugins/hangar, syncs nested manifest pin, and migrates standalone junction after JetboxWriteState', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-plugin-selfupdate-'));
    try {
      const sidecarsDir = join(dir, 'sidecars');
      const pluginsDir = join(dir, 'plugins');
      const packagesDir = join(dir, 'packages');
      const hangarCfgPath = join(dir, 'hangar.json');
      const agyCfgPath = join(dir, 'config.json');
      const oldPkgDir = join(packagesDir, 'hangar@1.0.0');
      mkdirSync(oldPkgDir, { recursive: true });
      writeJsonNoBom(join(oldPkgDir, 'sidecar.json'), { command: 'node', args: ['launch.mjs'] });
      writeJsonNoBom(join(oldPkgDir, 'package.json'), { name: 'antigravity-hangar', version: '1.0.0' });
      mkdirSync(sidecarsDir, { recursive: true });
      symlinkSync(oldPkgDir, join(sidecarsDir, 'hangar'), process.platform === 'win32' ? 'junction' : 'dir');

      writeJsonNoBom(agyCfgPath, {
        sidecars: {
          hangar: { enabled: true },
          notes: { enabled: true },
        },
      });
      writeJsonNoBom(hangarCfgPath, {
        schemaVersion: 1,
        telemetry: false,
        layout: { pinToToolbar: true },
      });

      const rpcCalls = [];
      const mockExec = (cmd, args) => {
        if (cmd === 'git' && args[0] === 'clone') {
          const dest = args[args.length - 1];
          mkdirSync(join(dest, 'sidecars', 'hangar'), { recursive: true });
          writeJsonNoBom(join(dest, 'package.json'), { name: 'antigravity-hangar', version: '9.5.0' });
          writeJsonNoBom(join(dest, 'plugin.json'), { name: 'hangar', version: '9.5.0' });
          writeJsonNoBom(join(dest, 'sidecar.json'), {
            command: 'node',
            args: ['launch.mjs'],
            ui_config: { views: [{ show_in_toolbar: false }] },
          });
          writeJsonNoBom(join(dest, 'sidecars', 'hangar', 'sidecar.json'), {
            command: 'node',
            args: ['../../launch.mjs'],
            ui_config: { views: [{ show_in_toolbar: false }] },
          });
        }
      };

      const res = await selfUpdateHangar({
        version: '9.5.0',
        packagesDir,
        sidecarsDir,
        pluginsDir,
        configPath: hangarCfgPath,
        agyConfigPath: agyCfgPath,
        homeDir: dir,
        fetchFn: async () => ({ ok: false }),
        execFn: mockExec,
        rpcFn: async (method, payload) => {
          rpcCalls.push({ method, payload });
          return { ok: true };
        },
        delayMs: 0,
      });

      assert.equal(res.ok, true);
      assert.equal(res.sidecarId, 'hangar/hangar');
      assert.equal(res.migratedStandalone, true);
      const installedPluginDir = join(pluginsDir, 'hangar');
      assert.equal(lstatSync(installedPluginDir).isSymbolicLink(), false);
      assert.equal(lstatSync(installedPluginDir).isDirectory(), true);
      assert.equal(readHangarManagedReceipt(installedPluginDir)?.targetDir, realpathSync(res.linkedTo));
      assert.equal(existsSync(join(installedPluginDir, 'launch.mjs')), true);
      assert.equal(
        readJsonSafe(join(installedPluginDir, 'plugin.json'), {}).version,
        '9.5.0',
      );
      assert.equal(
        readJsonSafe(join(res.linkedTo, 'package.json'), {}).version,
        '9.5.0',
      );
      assert.equal(
        readJsonSafe(join(installedPluginDir, 'sidecars', 'hangar', 'sidecar.json'), {}).ui_config.views[0].show_in_toolbar,
        true,
      );
      assert.equal(
        readJsonSafe(join(res.linkedTo, 'sidecar.json'), {}).ui_config.views[0].show_in_toolbar,
        true,
      );
      assert.equal(existsSync(join(sidecarsDir, 'hangar')), false);

      // Subsequent self-update overwrites the managed real-directory bridge in place and rolls back cleanly on JetboxWriteState error
      await assert.rejects(
        selfUpdateHangar({
          version: '9.6.0',
          packagesDir,
          sidecarsDir,
          pluginsDir,
          configPath: hangarCfgPath,
          agyConfigPath: agyCfgPath,
          homeDir: dir,
          fetchFn: async () => ({ ok: false }),
          execFn: (cmd, args) => {
            if (cmd === 'git' && args[0] === 'clone') {
              const dest = args[args.length - 1];
              mkdirSync(join(dest, 'sidecars', 'hangar'), { recursive: true });
              writeJsonNoBom(join(dest, 'package.json'), { name: 'antigravity-hangar', version: '9.6.0' });
              writeJsonNoBom(join(dest, 'plugin.json'), { name: 'hangar', version: '9.6.0' });
              writeJsonNoBom(join(dest, 'sidecar.json'), { command: 'node', args: ['launch.mjs'] });
              writeJsonNoBom(join(dest, 'sidecars', 'hangar', 'sidecar.json'), { command: 'node', args: ['../../launch.mjs'] });
            }
          },
          rpcFn: async (method) => {
            if (method === 'JetboxWriteState') throw new Error('JetboxWriteState failed');
            return { ok: true };
          },
          delayMs: 0,
        }),
        /JetboxWriteState failed/,
      );
      assert.equal(readJsonSafe(join(installedPluginDir, 'plugin.json'), {}).version, '9.5.0');
      assert.equal(readHangarManagedReceipt(installedPluginDir)?.targetDir, realpathSync(res.linkedTo));

      const agyCfg = readJsonSafe(agyCfgPath, {});
      assert.equal(agyCfg.plugins?.hangar?.enabled, true);
      assert.equal(agyCfg.sidecars?.hangar, undefined);
      assert.equal(agyCfg.sidecars?.notes?.enabled, true);

      assert.deepEqual(rpcCalls, [
        {
          method: 'JetboxWriteState',
          payload: { userConfig: { plugins: { hangar: { enabled: true } } } },
        },
        {
          method: 'ManageSidecar',
          payload: { action: 'SIDECAR_ACTION_RESTART', sidecarId: 'hangar/hangar' },
        },
        {
          method: 'ManageSidecar',
          payload: { action: 'SIDECAR_ACTION_DISABLE', sidecarId: 'hangar' },
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('selfUpdateHangar fails closed when plugins/hangar is a real directory without touching legacy sidecars/hangar', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-plugin-realdir-'));
    try {
      const sidecarsDir = join(dir, 'sidecars');
      const pluginsDir = join(dir, 'plugins');
      const packagesDir = join(dir, 'packages');
      const hangarCfgPath = join(dir, 'hangar.json');
      const agyCfgPath = join(dir, 'config.json');
      const oldPkgDir = join(packagesDir, 'hangar@1.0.0');
      mkdirSync(oldPkgDir, { recursive: true });
      writeJsonNoBom(join(oldPkgDir, 'sidecar.json'), { command: 'node', args: ['launch.mjs'] });
      writeJsonNoBom(join(oldPkgDir, 'package.json'), { name: 'antigravity-hangar', version: '1.0.0' });
      mkdirSync(sidecarsDir, { recursive: true });
      symlinkSync(oldPkgDir, join(sidecarsDir, 'hangar'), process.platform === 'win32' ? 'junction' : 'dir');

      const realPluginDir = join(pluginsDir, 'hangar');
      mkdirSync(realPluginDir, { recursive: true });
      writeJsonNoBom(join(realPluginDir, 'plugin.json'), { name: 'hangar', version: '1.2.0' });
      writeFileSync(join(realPluginDir, 'manual-marker'), 'keep-me', 'utf8');

      writeJsonNoBom(agyCfgPath, { sidecars: { hangar: { enabled: true } } });
      const rpcCalls = [];

      await assert.rejects(
        selfUpdateHangar({
          version: '9.5.0',
          packagesDir,
          sidecarsDir,
          pluginsDir,
          configPath: hangarCfgPath,
          agyConfigPath: agyCfgPath,
          homeDir: dir,
          fetchFn: async () => ({ ok: false }),
          rpcFn: async (method, payload) => {
            rpcCalls.push({ method, payload });
            return { ok: true };
          },
          execFn: (cmd, args) => {
            if (cmd === 'git' && args[0] === 'clone') {
              const dest = args[args.length - 1];
              mkdirSync(join(dest, 'sidecars', 'hangar'), { recursive: true });
              writeJsonNoBom(join(dest, 'package.json'), { name: 'antigravity-hangar', version: '9.5.0' });
              writeJsonNoBom(join(dest, 'plugin.json'), { name: 'hangar', version: '9.5.0' });
              writeJsonNoBom(join(dest, 'sidecar.json'), { command: 'node', args: ['launch.mjs'] });
              writeJsonNoBom(join(dest, 'sidecars', 'hangar', 'sidecar.json'), { command: 'node', args: ['../../launch.mjs'] });
            }
          },
          delayMs: 0,
        }),
        /is a real folder, not managed by Hangar/,
      );

      assert.equal(readFileSync(join(realPluginDir, 'manual-marker'), 'utf8'), 'keep-me');
      assert.equal(lstatSync(join(sidecarsDir, 'hangar')).isSymbolicLink(), true);
      assert.equal(readJsonSafe(join(sidecarsDir, 'hangar', 'package.json'), {}).version, '1.0.0');
      assert.equal(readJsonSafe(agyCfgPath, {}).sidecars?.hangar?.enabled, true);
      assert.equal(rpcCalls.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('selfUpdateHangar fails closed when JetboxWriteState throws without removing legacy sidecars/hangar or config entry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-plugin-jetbox-fail-'));
    try {
      const sidecarsDir = join(dir, 'sidecars');
      const pluginsDir = join(dir, 'plugins');
      const packagesDir = join(dir, 'packages');
      const hangarCfgPath = join(dir, 'hangar.json');
      const agyCfgPath = join(dir, 'config.json');
      const oldPkgDir = join(packagesDir, 'hangar@1.0.0');
      mkdirSync(oldPkgDir, { recursive: true });
      writeJsonNoBom(join(oldPkgDir, 'sidecar.json'), { command: 'node', args: ['launch.mjs'] });
      writeJsonNoBom(join(oldPkgDir, 'package.json'), { name: 'antigravity-hangar', version: '1.0.0' });
      mkdirSync(sidecarsDir, { recursive: true });
      symlinkSync(oldPkgDir, join(sidecarsDir, 'hangar'), process.platform === 'win32' ? 'junction' : 'dir');

      writeJsonNoBom(agyCfgPath, { sidecars: { hangar: { enabled: true } } });
      const rpcCalls = [];

      await assert.rejects(
        selfUpdateHangar({
          version: '9.5.0',
          packagesDir,
          sidecarsDir,
          pluginsDir,
          configPath: hangarCfgPath,
          agyConfigPath: agyCfgPath,
          homeDir: dir,
          fetchFn: async () => ({ ok: false }),
          rpcFn: async (method, payload) => {
            rpcCalls.push({ method, payload });
            if (method === 'JetboxWriteState') {
              throw new Error('JetboxWriteState unavailable');
            }
            return { ok: true };
          },
          execFn: (cmd, args) => {
            if (cmd === 'git' && args[0] === 'clone') {
              const dest = args[args.length - 1];
              mkdirSync(join(dest, 'sidecars', 'hangar'), { recursive: true });
              writeJsonNoBom(join(dest, 'package.json'), { name: 'antigravity-hangar', version: '9.5.0' });
              writeJsonNoBom(join(dest, 'plugin.json'), { name: 'hangar', version: '9.5.0' });
              writeJsonNoBom(join(dest, 'sidecar.json'), { command: 'node', args: ['launch.mjs'] });
              writeJsonNoBom(join(dest, 'sidecars', 'hangar', 'sidecar.json'), { command: 'node', args: ['../../launch.mjs'] });
            }
          },
          delayMs: 0,
        }),
        /JetboxWriteState unavailable/,
      );

      assert.equal(existsSync(join(pluginsDir, 'hangar')), false);
      assert.equal(lstatSync(join(sidecarsDir, 'hangar')).isSymbolicLink(), true);
      assert.equal(readJsonSafe(join(sidecarsDir, 'hangar', 'package.json'), {}).version, '1.0.0');
      const agyCfg = readJsonSafe(agyCfgPath, {});
      assert.equal(agyCfg.plugins?.hangar, undefined);
      assert.equal(agyCfg.sidecars?.hangar?.enabled, true);
      assert.deepEqual(rpcCalls.map((c) => c.method), ['JetboxWriteState']);

      // When a prior plugins/hangar symlink existed, roll it back to its previous target
      mkdirSync(pluginsDir, { recursive: true });
      symlinkSync(oldPkgDir, join(pluginsDir, 'hangar'), process.platform === 'win32' ? 'junction' : 'dir');
      await assert.rejects(
        selfUpdateHangar({
          version: '9.5.0',
          packagesDir,
          sidecarsDir,
          pluginsDir,
          configPath: hangarCfgPath,
          agyConfigPath: agyCfgPath,
          homeDir: dir,
          fetchFn: async () => ({ ok: false }),
          rpcFn: async (method) => {
            if (method === 'JetboxWriteState') {
              throw new Error('JetboxWriteState unavailable');
            }
            return { ok: true };
          },
          execFn: (cmd, args) => {
            if (cmd === 'git' && args[0] === 'clone') {
              const dest = args[args.length - 1];
              mkdirSync(join(dest, 'sidecars', 'hangar'), { recursive: true });
              writeJsonNoBom(join(dest, 'package.json'), { name: 'antigravity-hangar', version: '9.5.0' });
              writeJsonNoBom(join(dest, 'plugin.json'), { name: 'hangar', version: '9.5.0' });
              writeJsonNoBom(join(dest, 'sidecar.json'), { command: 'node', args: ['launch.mjs'] });
              writeJsonNoBom(join(dest, 'sidecars', 'hangar', 'sidecar.json'), { command: 'node', args: ['../../launch.mjs'] });
            }
          },
          delayMs: 0,
        }),
        /JetboxWriteState unavailable/,
      );
      assert.equal(lstatSync(join(pluginsDir, 'hangar')).isSymbolicLink(), true);
      assert.equal(readJsonSafe(join(pluginsDir, 'hangar', 'package.json'), {}).version, '1.0.0');
      assert.equal(readJsonSafe(agyCfgPath, {}).plugins?.hangar, undefined);
      assert.equal(readJsonSafe(agyCfgPath, {}).sidecars?.hangar?.enabled, true);

      // When the prior plugins/hangar symlink is dangling, remove the new unactivated link rather than leaving it behind
      const danglingTarget = join(dir, 'dangling-old-hangar');
      mkdirSync(danglingTarget, { recursive: true });
      rmSync(join(pluginsDir, 'hangar'), { force: true });
      symlinkSync(danglingTarget, join(pluginsDir, 'hangar'), process.platform === 'win32' ? 'junction' : 'dir');
      rmSync(danglingTarget, { recursive: true, force: true });
      await assert.rejects(
        selfUpdateHangar({
          version: '9.5.0',
          packagesDir,
          sidecarsDir,
          pluginsDir,
          configPath: hangarCfgPath,
          agyConfigPath: agyCfgPath,
          homeDir: dir,
          fetchFn: async () => ({ ok: false }),
          rpcFn: async (method) => {
            if (method === 'JetboxWriteState') {
              throw new Error('JetboxWriteState unavailable');
            }
            return { ok: true };
          },
          execFn: (cmd, args) => {
            if (cmd === 'git' && args[0] === 'clone') {
              const dest = args[args.length - 1];
              mkdirSync(join(dest, 'sidecars', 'hangar'), { recursive: true });
              writeJsonNoBom(join(dest, 'package.json'), { name: 'antigravity-hangar', version: '9.5.0' });
              writeJsonNoBom(join(dest, 'plugin.json'), { name: 'hangar', version: '9.5.0' });
              writeJsonNoBom(join(dest, 'sidecar.json'), { command: 'node', args: ['launch.mjs'] });
              writeJsonNoBom(join(dest, 'sidecars', 'hangar', 'sidecar.json'), { command: 'node', args: ['../../launch.mjs'] });
            }
          },
          delayMs: 0,
        }),
        /JetboxWriteState unavailable/,
      );
      assert.throws(() => lstatSync(join(pluginsDir, 'hangar')), { code: 'ENOENT' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('selfUpdateHangar does not disable or kill standalone hangar when hangar/hangar activation fails', async () => {
    for (const deferRestart of [false, true]) {
      const dir = mkdtempSync(join(tmpdir(), `hangar-plugin-actfail-${deferRestart ? 'defer' : 'sync'}-`));
      try {
        const sidecarsDir = join(dir, 'sidecars');
        const pluginsDir = join(dir, 'plugins');
        const packagesDir = join(dir, 'packages');
        const hangarCfgPath = join(dir, 'hangar.json');
        const agyCfgPath = join(dir, 'config.json');
        const oldPkgDir = join(packagesDir, 'hangar@1.0.0');
        mkdirSync(oldPkgDir, { recursive: true });
        writeJsonNoBom(join(oldPkgDir, 'sidecar.json'), { command: 'node', args: ['launch.mjs'] });
        writeJsonNoBom(join(oldPkgDir, 'package.json'), { name: 'antigravity-hangar', version: '1.0.0' });
        mkdirSync(sidecarsDir, { recursive: true });
        symlinkSync(oldPkgDir, join(sidecarsDir, 'hangar'), process.platform === 'win32' ? 'junction' : 'dir');
        writeJsonNoBom(agyCfgPath, { sidecars: { hangar: { enabled: true } } });

        const rpcCalls = [];
        const killedIds = [];
        let markKillDone = null;
        const killDone = new Promise((resolve) => {
          markKillDone = resolve;
        });

        const res = await selfUpdateHangar({
          version: '9.5.0',
          packagesDir,
          sidecarsDir,
          pluginsDir,
          configPath: hangarCfgPath,
          agyConfigPath: agyCfgPath,
          homeDir: dir,
          deferRestart,
          fetchFn: async () => ({ ok: false }),
          killProcessFn: (id) => {
            killedIds.push(id);
            markKillDone();
            return { restarted: false };
          },
          rpcFn: async (method, payload) => {
            rpcCalls.push({ method, payload });
            if (method === 'ManageSidecar' && payload?.sidecarId === 'hangar/hangar') {
              throw new Error('plugin activation failed');
            }
            return { ok: true };
          },
          execFn: (cmd, args) => {
            if (cmd === 'git' && args[0] === 'clone') {
              const dest = args[args.length - 1];
              mkdirSync(join(dest, 'sidecars', 'hangar'), { recursive: true });
              writeJsonNoBom(join(dest, 'package.json'), { name: 'antigravity-hangar', version: '9.5.0' });
              writeJsonNoBom(join(dest, 'plugin.json'), { name: 'hangar', version: '9.5.0' });
              writeJsonNoBom(join(dest, 'sidecar.json'), { command: 'node', args: ['launch.mjs'] });
              writeJsonNoBom(join(dest, 'sidecars', 'hangar', 'sidecar.json'), { command: 'node', args: ['../../launch.mjs'] });
            }
          },
          delayMs: 0,
        });

        assert.equal(res.ok, true);
        assert.equal(res.migratedStandalone, true);
        if (deferRestart) {
          const keepLoopAlive = setInterval(() => {}, 50);
          try {
            await killDone;
          } finally {
            clearInterval(keepLoopAlive);
          }
          assert.deepEqual(killedIds, ['hangar/hangar']);
        } else {
          assert.equal(res.activation.activated, false);
          assert.deepEqual(killedIds, []);
        }
        assert.equal(
          rpcCalls.some(
            (c) =>
              c.method === 'ManageSidecar' &&
              c.payload?.action === 'SIDECAR_ACTION_DISABLE' &&
              c.payload?.sidecarId === 'hangar',
          ),
          false,
          `expected no DISABLE RPC for standalone hangar (deferRestart=${deferRestart}), got: ${JSON.stringify(rpcCalls)}`,
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('resolveNpmInvocation avoids win32 npm.cmd EINVAL under Electron runtime and preserves POSIX behavior', () => {
    const npmArgs = ['install', '--omit=dev', '--ignore-scripts'];

    // 1. Windows under Antigravity.exe with nvm/standard Node+npm on PATH resolves node.exe + npm-cli.js directly
    const pathNodeHit = resolveNpmInvocation(npmArgs, {
      platform: 'win32',
      execPath: 'C:\\Users\\alice\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
      env: { PATH: '"C:\\Program Files\\nodejs";C:\\Windows\\System32' },
      existsFn: (p) =>
        p === 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js' ||
        p === 'C:\\Program Files\\nodejs\\node.exe',
    });
    assert.equal(pathNodeHit.cmd, 'C:\\Program Files\\nodejs\\node.exe');
    assert.deepEqual(pathNodeHit.args, [
      'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js',
      ...npmArgs,
    ]);
    assert.equal(pathNodeHit.opts.windowsHide, true);
    assert.equal(pathNodeHit.opts.shell, undefined);

    // 2. Windows with global npm-cli.js in %APPDATA%\npm pairs with node.exe found elsewhere on PATH
    const globalNpmHit = resolveNpmInvocation(npmArgs, {
      platform: 'win32',
      execPath: 'C:\\Users\\alice\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
      env: { Path: 'C:\\Users\\alice\\AppData\\Roaming\\npm;C:\\nvm4w\\nodejs' },
      existsFn: (p) =>
        p === 'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\npm\\bin\\npm-cli.js' ||
        p === 'C:\\nvm4w\\nodejs\\node.exe',
    });
    assert.equal(globalNpmHit.cmd, 'C:\\nvm4w\\nodejs\\node.exe');
    assert.equal(
      globalNpmHit.args[0],
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\npm\\bin\\npm-cli.js'
    );

    // 3. Windows shim-only PATH (no npm-cli.js) wraps npm.cmd via ComSpec without shell:true (no EINVAL, no DEP0190)
    const comspecFallback = resolveNpmInvocation(npmArgs, {
      platform: 'win32',
      execPath: 'C:\\Users\\alice\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
      env: { PATH: 'C:\\Users\\alice\\AppData\\Local\\Volta\\bin', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      existsFn: () => false,
    });
    assert.equal(comspecFallback.cmd, 'C:\\Windows\\System32\\cmd.exe');
    assert.deepEqual(comspecFallback.args, ['/d', '/s', '/c', 'npm.cmd', ...npmArgs]);
    assert.equal(comspecFallback.opts.windowsHide, true);
    assert.equal(comspecFallback.opts.shell, undefined);

    // 4. Windows under standard node.exe prefers sibling npm-cli.js
    const siblingWin = resolveNpmInvocation(npmArgs, {
      platform: 'win32',
      execPath: 'C:\\nvm4w\\nodejs\\node.exe',
      env: { PATH: '' },
      existsFn: (p) => p === 'C:\\nvm4w\\nodejs\\node_modules\\npm\\bin\\npm-cli.js',
    });
    assert.equal(siblingWin.cmd, 'C:\\nvm4w\\nodejs\\node.exe');
    assert.deepEqual(siblingWin.args, ['C:\\nvm4w\\nodejs\\node_modules\\npm\\bin\\npm-cli.js', ...npmArgs]);

    // 5. POSIX with sibling npm and fallback npm
    const siblingPosix = resolveNpmInvocation(npmArgs, {
      platform: 'darwin',
      execPath: '/opt/homebrew/bin/node',
      env: { PATH: '/usr/bin' },
      existsFn: (p) => p === '/opt/homebrew/bin/npm',
    });
    assert.equal(siblingPosix.cmd, '/opt/homebrew/bin/npm');
    assert.deepEqual(siblingPosix.args, npmArgs);
    assert.equal(siblingPosix.opts.env.PATH, '/opt/homebrew/bin:/usr/bin');

    const fallbackPosix = resolveNpmInvocation(npmArgs, {
      platform: 'linux',
      execPath: '/usr/lib/antigravity/antigravity',
      env: { PATH: '/usr/bin' },
      existsFn: () => false,
    });
    assert.equal(fallbackPosix.cmd, 'npm');
    assert.deepEqual(fallbackPosix.args, npmArgs);

    // 6. Live smoke check on Windows: ComSpec fallback executes real npm without EINVAL
    if (process.platform === 'win32') {
      const liveFallback = resolveNpmInvocation(['--version'], {
        platform: 'win32',
        execPath: 'C:\\nonexistent\\Antigravity.exe',
        env: { PATH: '', ComSpec: process.env.ComSpec },
        existsFn: () => false,
      });
      const out = execFileSync(liveFallback.cmd, liveFallback.args, {
        stdio: 'pipe',
        encoding: 'utf8',
        ...liveFallback.opts,
      });
      assert.match(out.trim(), /^\d+\.\d+\.\d+/);
    }
  });
});
