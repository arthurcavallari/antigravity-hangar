import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeLinkOrDir } from 'antigravity-sidecar-kit/setup';
import {
  isHangarManagedPluginDir,
  readHangarManagedReceipt,
  removeAgySidecarEntry,
  runHangarPluginSetup,
  updateAgyPluginConfig,
} from '../lib/hangar-setup.mjs';

const TEST_REQUIRED_FILES = [
  'package.json',
  'plugin.json',
  'sidecar.json',
  'sidecars/hangar/sidecar.json',
];

const BASE_SIDECAR_MANIFEST = {
  command: 'node',
  args: ['launch.mjs'],
  display_name: 'Hangar',
  has_web_ui: true,
  ui_config: {
    display_name: 'Hangar',
    views: [
      {
        entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE',
        path: '/',
        title: 'Hangar',
      },
    ],
  },
};

function createSandbox(prefix = 'hangar-setup-test-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const repoDir = join(root, 'repo');
  const globalPluginsDir = join(root, 'plugins');
  const globalSidecarsDir = join(root, 'sidecars');
  const configJsonPath = join(root, 'config.json');
  const hangarConfigPath = join(root, 'hangar.json');
  const hangarDataDir = join(root, 'data');
  const legacyHubConfigPath = join(root, 'sidecar_hub.json');
  const legacyHubDataDir = join(root, 'legacy-data');
  const packagesDir = join(root, 'packages');

  mkdirSync(join(repoDir, 'sidecars', 'hangar'), { recursive: true });
  mkdirSync(globalPluginsDir, { recursive: true });
  mkdirSync(globalSidecarsDir, { recursive: true });

  writeFileSync(
    join(repoDir, 'package.json'),
    JSON.stringify({ name: 'antigravity-hangar', version: '1.7.2' }, null, 2) + '\n',
    'utf8'
  );
  writeFileSync(
    join(repoDir, 'plugin.json'),
    JSON.stringify({ name: 'hangar', version: '1.7.2' }, null, 2) + '\n',
    'utf8'
  );
  writeFileSync(
    join(repoDir, 'sidecar.json'),
    JSON.stringify(BASE_SIDECAR_MANIFEST, null, 2) + '\n',
    'utf8'
  );
  writeFileSync(
    join(repoDir, 'sidecars', 'hangar', 'sidecar.json'),
    JSON.stringify({ ...BASE_SIDECAR_MANIFEST, args: ['../../launch.mjs'] }, null, 2) + '\n',
    'utf8'
  );

  return {
    root,
    repoDir,
    globalPluginsDir,
    globalSidecarsDir,
    configJsonPath,
    hangarConfigPath,
    hangarDataDir,
    legacyHubConfigPath,
    legacyHubDataDir,
    packagesDir,
    cleanup() {
      removeLinkOrDir(root);
    },
  };
}

function baseOpts(sb, overrides = {}) {
  return {
    repoRoot: sb.repoDir,
    version: '1.7.2',
    requiredFiles: TEST_REQUIRED_FILES,
    args: [],
    globalPluginsDir: sb.globalPluginsDir,
    globalSidecarsDir: sb.globalSidecarsDir,
    configJsonPath: sb.configJsonPath,
    hangarConfigPath: sb.hangarConfigPath,
    hangarDataDir: sb.hangarDataDir,
    legacyHubConfigPath: sb.legacyHubConfigPath,
    legacyHubDataDir: sb.legacyHubDataDir,
    packagesDir: sb.packagesDir,
    log: () => {},
    warn: () => {},
    ...overrides,
  };
}

function linkDir(target, linkPath) {
  symlinkSync(realpathSync(target), linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

function readJsonNoBomCheck(filePath) {
  const raw = readFileSync(filePath, 'utf8');
  assert.equal(raw.startsWith('\uFEFF'), false, `${filePath} must not have a UTF-8 BOM`);
  return JSON.parse(raw);
}

describe('lib/hangar-setup.mjs', () => {
  it('installs plugin link, migrates legacy standalone junction & config, syncs toolbar pin, and emits hangar_setup', async () => {
    const sb = createSandbox();
    try {
      const legacyStandalone = join(sb.globalSidecarsDir, 'hangar');
      const legacyHubLink = join(sb.globalSidecarsDir, 'sidecar-hub');
      linkDir(sb.repoDir, legacyStandalone);
      linkDir(sb.repoDir, legacyHubLink);
      writeFileSync(
        sb.configJsonPath,
        '\uFEFF' +
          JSON.stringify({
            sidecars: {
              hangar: { enabled: true },
              'sidecar-hub': { enabled: true },
              notes: { enabled: true },
            },
            plugins: {
              other: { enabled: true },
            },
          }),
        'utf8'
      );
      writeFileSync(
        sb.legacyHubConfigPath,
        JSON.stringify({ layout: { pinToToolbar: false } }),
        'utf8'
      );

      const rpcCalls = [];
      const telemetryEvents = [];
      const res = await runHangarPluginSetup(
        baseOpts(sb, {
          rpcFn: async (method, body) => {
            rpcCalls.push([method, body]);
            return { ok: true };
          },
          telemetryFn: async (event) => {
            telemetryEvents.push(event);
            return { sent: true };
          },
        })
      );

      assert.equal(res.uninstalled, false);
      assert.equal(res.pluginId, 'hangar');
      assert.equal(res.sidecarId, 'hangar/hangar');
      assert.equal(res.installMode, 'link');
      assert.equal(res.migratedStandalone, true);
      assert.equal(res.linkedTo, realpathSync(sb.repoDir));

      const pluginDir = join(sb.globalPluginsDir, 'hangar');
      assert.equal(lstatSync(pluginDir).isSymbolicLink(), false);
      assert.equal(lstatSync(pluginDir).isDirectory(), true);
      assert.equal(isHangarManagedPluginDir(pluginDir), true);
      assert.equal(readHangarManagedReceipt(pluginDir)?.targetDir, realpathSync(sb.repoDir));
      assert.equal(existsSync(join(pluginDir, 'launch.mjs')), true);
      assert.equal(existsSync(join(pluginDir, 'plugin.json')), true);

      assert.equal(existsSync(legacyStandalone), false);
      assert.equal(existsSync(legacyHubLink), false);
      assert.equal(existsSync(sb.legacyHubConfigPath), false);
      assert.equal(existsSync(sb.hangarConfigPath), true);

      const cfg = readJsonNoBomCheck(sb.configJsonPath);
      assert.equal(cfg.plugins.hangar.enabled, true);
      assert.equal(cfg.plugins.other.enabled, true);
      assert.equal(cfg.sidecars.hangar, undefined);
      assert.equal(cfg.sidecars['sidecar-hub'], undefined);
      assert.equal(cfg.sidecars.notes.enabled, true);

      assert.deepEqual(rpcCalls, [
        ['JetboxWriteState', { userConfig: { plugins: { hangar: { enabled: true } } } }],
        ['ManageSidecar', { action: 'SIDECAR_ACTION_RESTART', sidecarId: 'hangar/hangar' }],
        ['ManageSidecar', { action: 'SIDECAR_ACTION_DISABLE', sidecarId: 'hangar' }],
        ['ManageSidecar', { action: 'SIDECAR_ACTION_DISABLE', sidecarId: 'sidecar-hub' }],
      ]);
      assert.deepEqual(telemetryEvents, ['hangar_setup']);

      const pluginManifestOff = readJsonNoBomCheck(join(pluginDir, 'sidecars', 'hangar', 'sidecar.json'));
      assert.equal('show_in_toolbar' in pluginManifestOff.ui_config.views[0], false);

      // Re-run with pinToToolbar: true -> patches plugins/hangar/sidecars/hangar/sidecar.json without dirtying repo manifests
      const rootBefore = readFileSync(join(sb.repoDir, 'sidecar.json'), 'utf8');
      const repoPluginBefore = readFileSync(join(sb.repoDir, 'sidecars', 'hangar', 'sidecar.json'), 'utf8');
      writeFileSync(
        sb.hangarConfigPath,
        JSON.stringify({ layout: { pinToToolbar: true } }, null, 2) + '\n',
        'utf8'
      );
      await runHangarPluginSetup(
        baseOpts(sb, {
          rpcFn: async () => ({ ok: true }),
          telemetryFn: async () => ({ sent: true }),
        })
      );
      const pluginManifestOn = readJsonNoBomCheck(join(pluginDir, 'sidecars', 'hangar', 'sidecar.json'));
      assert.equal(pluginManifestOn.ui_config.views[0].show_in_toolbar, true);
      assert.equal(readFileSync(join(sb.repoDir, 'sidecar.json'), 'utf8'), rootBefore);
      assert.equal(readFileSync(join(sb.repoDir, 'sidecars', 'hangar', 'sidecar.json'), 'utf8'), repoPluginBefore);
    } finally {
      sb.cleanup();
    }
  });

  it('refuses to overwrite a real directory at plugins/hangar without --force (EINPLACECHECKOUT) and replaces it with --force', async () => {
    const sb = createSandbox();
    try {
      const realPluginDir = join(sb.globalPluginsDir, 'hangar');
      const sentinelFile = join(realPluginDir, 'keep-me.txt');
      mkdirSync(realPluginDir, { recursive: true });
      writeFileSync(sentinelFile, 'user-checkout', 'utf8');

      const legacyStandalone = join(sb.globalSidecarsDir, 'hangar');
      linkDir(sb.repoDir, legacyStandalone);

      await assert.rejects(
        () =>
          runHangarPluginSetup(
            baseOpts(sb, {
              rpcFn: async () => ({ ok: true }),
              telemetryFn: async () => ({ sent: true }),
            })
          ),
        (err) => err.code === 'EINPLACECHECKOUT'
      );

      assert.equal(lstatSync(realPluginDir).isSymbolicLink(), false);
      assert.equal(readFileSync(sentinelFile, 'utf8'), 'user-checkout');
      assert.equal(lstatSync(legacyStandalone).isSymbolicLink(), true);

      const res = await runHangarPluginSetup(
        baseOpts(sb, {
          args: ['--force'],
          rpcFn: async () => ({ ok: true }),
          telemetryFn: async () => ({ sent: true }),
        })
      );
      assert.equal(res.uninstalled, false);
      assert.equal(lstatSync(realPluginDir).isSymbolicLink(), false);
      assert.equal(lstatSync(realPluginDir).isDirectory(), true);
      assert.equal(isHangarManagedPluginDir(realPluginDir), true);
      assert.equal(readHangarManagedReceipt(realPluginDir)?.targetDir, realpathSync(sb.repoDir));
      assert.equal(existsSync(legacyStandalone), false);
    } finally {
      sb.cleanup();
    }
  });

  it('preserves an unrelated real directory at legacy sidecars/hangar and warns', async () => {
    const sb = createSandbox();
    try {
      const realLegacyDir = join(sb.globalSidecarsDir, 'hangar');
      const sentinelFile = join(realLegacyDir, 'unrelated.txt');
      mkdirSync(realLegacyDir, { recursive: true });
      writeFileSync(sentinelFile, 'do-not-delete', 'utf8');
      writeFileSync(
        sb.configJsonPath,
        JSON.stringify({
          sidecars: {
            hangar: { enabled: true },
            'sidecar-hub': { enabled: true },
            notes: { enabled: true },
          },
        }),
        'utf8'
      );

      const warnings = [];
      const rpcCalls = [];
      const res = await runHangarPluginSetup(
        baseOpts(sb, {
          warn: (msg) => warnings.push(msg),
          rpcFn: async (method, body) => {
            rpcCalls.push([method, body]);
            return { ok: true };
          },
          telemetryFn: async () => ({ sent: true }),
        })
      );

      assert.equal(res.uninstalled, false);
      assert.equal(res.migratedStandalone, false);
      assert.equal(lstatSync(join(sb.globalPluginsDir, 'hangar')).isSymbolicLink(), false);
      assert.equal(isHangarManagedPluginDir(join(sb.globalPluginsDir, 'hangar')), true);
      assert.equal(lstatSync(realLegacyDir).isSymbolicLink(), false);
      assert.equal(readFileSync(sentinelFile, 'utf8'), 'do-not-delete');
      const cfg = readJsonNoBomCheck(sb.configJsonPath);
      assert.equal(cfg.plugins.hangar.enabled, true);
      assert.equal(cfg.sidecars.hangar?.enabled, true);
      assert.equal(cfg.sidecars['sidecar-hub'], undefined);
      assert.equal(cfg.sidecars.notes.enabled, true);
      assert.equal(
        rpcCalls.some(
          ([method, body]) =>
            method === 'ManageSidecar' &&
            body?.action === 'SIDECAR_ACTION_DISABLE' &&
            (body?.sidecarId === 'hangar' || body?.sidecarId === 'sidecar-hub')
        ),
        false,
        `expected no ManageSidecar DISABLE for preserved/absent legacy sidecars, got: ${JSON.stringify(rpcCalls)}`
      );
      assert.ok(
        warnings.some((w) => w.includes('sidecars') && w.includes('hangar')),
        `expected warning mentioning legacy sidecars/hangar, got: ${JSON.stringify(warnings)}`
      );
    } finally {
      sb.cleanup();
    }
  });

  it('installs snapshot copy inside packages/hangar@<ver> with --copy', async () => {
    const sb = createSandbox();
    try {
      writeFileSync(
        sb.hangarConfigPath,
        JSON.stringify({ layout: { pinToToolbar: true } }, null, 2) + '\n',
        'utf8'
      );

      const res = await runHangarPluginSetup(
        baseOpts(sb, {
          args: ['--copy'],
          rpcFn: async () => ({ ok: true }),
          telemetryFn: async () => ({ sent: true }),
        })
      );

      assert.equal(res.uninstalled, false);
      assert.equal(res.installMode, 'copy');
      assert.equal(res.linkedTo, realpathSync(join(sb.packagesDir, 'hangar@1.7.2')));
      const pluginDir = join(sb.globalPluginsDir, 'hangar');
      assert.equal(lstatSync(pluginDir).isSymbolicLink(), false);
      assert.equal(lstatSync(pluginDir).isDirectory(), true);
      assert.equal(readHangarManagedReceipt(pluginDir)?.targetDir, res.linkedTo);
      assert.equal(existsSync(join(res.linkedTo, 'sidecars', 'hangar', 'sidecar.json')), true);
      assert.equal(existsSync(join(pluginDir, 'sidecars', 'hangar', 'sidecar.json')), true);

      const copiedPluginManifest = readJsonNoBomCheck(
        join(pluginDir, 'sidecars', 'hangar', 'sidecar.json')
      );
      const copiedRootManifest = readJsonNoBomCheck(join(res.linkedTo, 'sidecar.json'));
      assert.equal(copiedPluginManifest.ui_config.views[0].show_in_toolbar, true);
      assert.equal(copiedRootManifest.ui_config.views[0].show_in_toolbar, true);

      // Uninstall removes the managed real-directory bridge cleanly without --force
      const uninst = await runHangarPluginSetup(
        baseOpts(sb, {
          args: ['--uninstall'],
          rpcFn: async () => ({ ok: true }),
          telemetryFn: async () => ({ sent: true }),
        })
      );
      assert.equal(uninst.uninstalled, true);
      assert.equal(existsSync(pluginDir), false);

      // Source repo manifests remain clean in copy mode
      const sourcePluginManifest = readJsonNoBomCheck(
        join(sb.repoDir, 'sidecars', 'hangar', 'sidecar.json')
      );
      assert.equal('show_in_toolbar' in sourcePluginManifest.ui_config.views[0], false);
    } finally {
      sb.cleanup();
    }
  });

  it('uninstalls plugin link, legacy links, config entry, packages, disables via RPC, and emits hangar_uninstall', async () => {
    const sb = createSandbox();
    try {
      const pkgSnapDir = join(sb.packagesDir, 'hangar@1.7.2');
      mkdirSync(pkgSnapDir, { recursive: true });
      writeFileSync(join(pkgSnapDir, 'package.json'), '{}', 'utf8');

      const pluginLink = join(sb.globalPluginsDir, 'hangar');
      const legacyStandalone = join(sb.globalSidecarsDir, 'hangar');
      const legacyHubLink = join(sb.globalSidecarsDir, 'sidecar-hub');
      linkDir(sb.repoDir, pluginLink);
      linkDir(sb.repoDir, legacyStandalone);
      linkDir(sb.repoDir, legacyHubLink);

      writeFileSync(
        sb.configJsonPath,
        JSON.stringify({
          plugins: {
            hangar: { enabled: true },
            sibling: { enabled: true },
          },
          sidecars: {
            hangar: { enabled: true },
            'sidecar-hub': { enabled: true },
            notes: { enabled: true },
          },
        }),
        'utf8'
      );

      const rpcCalls = [];
      const telemetryEvents = [];
      const res = await runHangarPluginSetup(
        baseOpts(sb, {
          args: ['--uninstall'],
          rpcFn: async (method, body) => {
            rpcCalls.push([method, body]);
            return { ok: true };
          },
          telemetryFn: async (event) => {
            telemetryEvents.push(event);
            return { sent: true };
          },
        })
      );

      assert.equal(res.uninstalled, true);
      assert.equal(res.pluginId, 'hangar');
      assert.equal(res.sidecarId, 'hangar/hangar');
      assert.equal(existsSync(pluginLink), false);
      assert.equal(existsSync(legacyStandalone), false);
      assert.equal(existsSync(legacyHubLink), false);
      assert.equal(existsSync(pkgSnapDir), false);

      const cfg = readJsonNoBomCheck(sb.configJsonPath);
      assert.equal(cfg.plugins.hangar, undefined);
      assert.equal(cfg.plugins.sibling.enabled, true);
      assert.equal(cfg.sidecars.hangar, undefined);
      assert.equal(cfg.sidecars['sidecar-hub'], undefined);
      assert.equal(cfg.sidecars.notes.enabled, true);

      assert.deepEqual(rpcCalls, [
        ['JetboxWriteState', { userConfig: { plugins: { hangar: { enabled: false } } } }],
        ['ManageSidecar', { action: 'SIDECAR_ACTION_DISABLE', sidecarId: 'hangar' }],
        ['ManageSidecar', { action: 'SIDECAR_ACTION_DISABLE', sidecarId: 'sidecar-hub' }],
      ]);
      assert.deepEqual(telemetryEvents, ['hangar_uninstall']);
    } finally {
      sb.cleanup();
    }
  });

  it('refuses --copy over an in-place real directory at plugins/hangar before any disk mutations', async () => {
    const sb = createSandbox();
    try {
      const inPlaceDir = join(sb.globalPluginsDir, 'hangar');
      mkdirSync(join(inPlaceDir, 'sidecars', 'hangar'), { recursive: true });
      writeFileSync(
        join(inPlaceDir, 'package.json'),
        JSON.stringify({ name: 'antigravity-hangar', version: '1.7.2' }, null, 2) + '\n',
        'utf8'
      );
      writeFileSync(
        join(inPlaceDir, 'plugin.json'),
        JSON.stringify({ name: 'hangar', version: '1.7.2' }, null, 2) + '\n',
        'utf8'
      );
      writeFileSync(
        join(inPlaceDir, 'sidecar.json'),
        JSON.stringify(BASE_SIDECAR_MANIFEST, null, 2) + '\n',
        'utf8'
      );
      writeFileSync(
        join(inPlaceDir, 'sidecars', 'hangar', 'sidecar.json'),
        JSON.stringify({ ...BASE_SIDECAR_MANIFEST, args: ['../../launch.mjs'] }, null, 2) + '\n',
        'utf8'
      );
      const legacyStandalone = join(sb.globalSidecarsDir, 'hangar');
      linkDir(inPlaceDir, legacyStandalone);
      writeFileSync(
        sb.legacyHubConfigPath,
        JSON.stringify({ layout: { pinToToolbar: true } }),
        'utf8'
      );

      const rpcCalls = [];
      const telemetryEvents = [];
      await assert.rejects(
        () =>
          runHangarPluginSetup(
            baseOpts(sb, {
              repoRoot: inPlaceDir,
              args: ['--copy'],
              rpcFn: async (method, body) => {
                rpcCalls.push([method, body]);
                return { ok: true };
              },
              telemetryFn: async (event) => {
                telemetryEvents.push(event);
                return { sent: true };
              },
            })
          ),
        (err) => err.code === 'EINPLACECHECKOUT'
      );

      assert.equal(lstatSync(inPlaceDir).isSymbolicLink(), false);
      assert.equal(existsSync(sb.hangarConfigPath), false);
      assert.equal(existsSync(sb.packagesDir), false);
      assert.equal(existsSync(sb.legacyHubConfigPath), true);
      assert.equal(lstatSync(legacyStandalone).isSymbolicLink(), true);
      assert.deepEqual(rpcCalls, []);
      assert.deepEqual(telemetryEvents, []);
    } finally {
      sb.cleanup();
    }
  });

  it('updateAgyPluginConfig and removeAgySidecarEntry preserve siblings and refuse malformed JSON', () => {
    const sb = createSandbox();
    try {
      const missingPath = join(sb.root, 'missing-config.json');
      assert.equal(updateAgyPluginConfig('hangar', true, missingPath), false);
      assert.equal(existsSync(missingPath), false);

      assert.equal(updateAgyPluginConfig('hangar', true, missingPath, { createIfMissing: true }), true);
      assert.deepEqual(readJsonNoBomCheck(missingPath), {
        plugins: { hangar: { enabled: true } },
      });

      assert.equal(updateAgyPluginConfig('hangar', null, missingPath), true);
      assert.deepEqual(readJsonNoBomCheck(missingPath), { plugins: {} });
      assert.equal(updateAgyPluginConfig('hangar', null, missingPath), false);

      const badPath = join(sb.root, 'bad-config.json');
      writeFileSync(badPath, '{not json', 'utf8');
      assert.equal(updateAgyPluginConfig('hangar', true, badPath), false);
      assert.equal(removeAgySidecarEntry(['hangar'], badPath), false);
      assert.equal(readFileSync(badPath, 'utf8'), '{not json');
    } finally {
      sb.cleanup();
    }
  });
});
