import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadHangarConfig } from '../lib/config-store.mjs';
import { GITHUB_REGISTRY_URL, HANGAR_VERSION } from '../lib/constants.mjs';
import {
  classifyInstallError,
  collectHeartbeatTelemetry,
  computeFeatureFlags,
  isCatalogPackageId,
  registerKnownCatalogIds,
  reportCliLifecycleEvent,
  reportTelemetryEvent,
  resetIdeVersionCache,
  resolveIdeVersion,
} from '../lib/telemetry.mjs';

const VALID_UUID = '11111111-2222-4333-8444-555555555555';

function makeTempDir(prefix = 'hangar-telemetry-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('lib/telemetry.mjs client telemetry engine', () => {
  it('resolveIdeVersion matches ANTIGRAVITY_LS_ADDRESS port, falls back by mtimeMs, ignores corrupt files and Electron package.json, and reads product.json', () => {
    const tmp = makeTempDir();
    try {
      resetIdeVersionCache();
      const daemonDir = join(tmp, '.gemini', 'antigravity', 'daemon');
      mkdirSync(daemonDir, { recursive: true });

      const fOld = join(daemonDir, 'hub_50001.json');
      const fMatch = join(daemonDir, 'hub_60783.json');
      const fNewer = join(daemonDir, 'hub_60999.json');
      const fCorrupt = join(daemonDir, 'hub_61000.json');

      writeFileSync(fOld, JSON.stringify({ lsVersion: '2.34.0' }), 'utf8');
      writeFileSync(fMatch, JSON.stringify({ lsVersion: '2.36.0' }), 'utf8');
      writeFileSync(fNewer, JSON.stringify({ lsVersion: '2.37.1' }), 'utf8');
      writeFileSync(fCorrupt, '{"lsVersion": "9.9.9"', 'utf8');

      const baseSec = 1_700_000_000;
      utimesSync(fOld, baseSec + 10, baseSec + 10);
      utimesSync(fMatch, baseSec + 20, baseSec + 20);
      utimesSync(fNewer, baseSec + 30, baseSec + 30);
      utimesSync(fCorrupt, baseSec + 40, baseSec + 40);

      // 1. Matches ANTIGRAVITY_LS_ADDRESS port even when newer hub_*.json exists
      assert.equal(
        resolveIdeVersion({
          env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:60783' },
          homeDir: tmp,
          noCache: true,
        }),
        '2.36.0'
      );

      // 2. Without ANTIGRAVITY_LS_ADDRESS, ignores corrupt newest hub_61000.json and picks newest valid hub_60999.json
      assert.equal(
        resolveIdeVersion({ env: {}, homeDir: tmp, noCache: true }),
        '2.37.1'
      );

      // 3. Remove daemon files -> falls back to unpacked product.json (ignoring Electron package.json 44.9.1)
      rmSync(daemonDir, { recursive: true, force: true });
      const appDir = join(tmp, 'AppData', 'Local', 'Programs', 'antigravity', 'resources', 'app');
      mkdirSync(appDir, { recursive: true });
      writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'antigravity', version: '44.9.1' }), 'utf8');

      // Bare product.json version without ideVersion/antigravityVersion is not used
      writeFileSync(join(appDir, 'product.json'), JSON.stringify({ version: '1.99.0' }), 'utf8');
      assert.equal(
        resolveIdeVersion({ env: {}, homeDir: tmp, noCache: true }),
        'unknown'
      );

      writeFileSync(
        join(appDir, 'product.json'),
        JSON.stringify({ version: '1.99.0', ideVersion: '2.35.2' }),
        'utf8'
      );
      assert.equal(
        resolveIdeVersion({ env: {}, homeDir: tmp, noCache: true }),
        '2.35.2'
      );

      // 4. Caching + resetIdeVersionCache()
      const firstCached = resolveIdeVersion({ env: {}, homeDir: tmp });
      assert.equal(firstCached, '2.35.2');
      rmSync(join(appDir, 'product.json'), { force: true });
      assert.equal(resolveIdeVersion({ env: {}, homeDir: tmp }), '2.35.2');
      resetIdeVersionCache();
      assert.equal(resolveIdeVersion({ env: {}, homeDir: tmp }), 'unknown');
    } finally {
      resetIdeVersionCache();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('computeFeatureFlags computes all 7 bitmask flags accurately', () => {
    const tmp = makeTempDir('hangar-flags-');
    try {
      const emptyTermStore = join(tmp, 'empty-terminals.json');
      const usedTermStore = join(tmp, 'used-terminals.json');
      writeFileSync(usedTermStore, JSON.stringify({ terminals: { 'term-1': 1000 } }), 'utf8');

      const defaultCfg = {
        layout: {
          splitViewEnabled: false,
          autoUpdate: false,
          hibernateAfterIdleMinutes: 10,
          extensionsDisplayMode: 'tab',
          terminalDisplayMode: 'tab',
          workspaceLayouts: {},
          sideChatStateByWorkspace: {},
        },
        sidecars: {
          'context-monitor': { autoHibernate: true },
        },
      };

      assert.equal(
        computeFeatureFlags(defaultCfg, { terminalsPath: emptyTermStore, sideChatCount: 0 }),
        0
      );

      // bit 1: splitView via workspaceLayouts
      assert.equal(
        computeFeatureFlags(
          {
            ...defaultCfg,
            layout: { ...defaultCfg.layout, workspaceLayouts: { '/proj': { splitViewEnabled: true } } },
          },
          { terminalsPath: emptyTermStore, sideChatCount: 0 }
        ),
        1
      );

      // bit 2: autoUpdate
      assert.equal(
        computeFeatureFlags(
          { ...defaultCfg, layout: { ...defaultCfg.layout, autoUpdate: true } },
          { terminalsPath: emptyTermStore, sideChatCount: 0 }
        ),
        2
      );

      // bit 4: customHibernate (both hibernateAfterIdleMinutes !== 10 and autoHibernate: false)
      assert.equal(
        computeFeatureFlags(
          { ...defaultCfg, layout: { ...defaultCfg.layout, hibernateAfterIdleMinutes: 25 } },
          { terminalsPath: emptyTermStore, sideChatCount: 0 }
        ),
        4
      );
      assert.equal(
        computeFeatureFlags(
          { ...defaultCfg, sidecars: { 'context-monitor': { autoHibernate: false } } },
          { terminalsPath: emptyTermStore, sideChatCount: 0 }
        ),
        4
      );

      // bit 8: terminalsUsed
      assert.equal(
        computeFeatureFlags(defaultCfg, { terminalsPath: usedTermStore, sideChatCount: 0 }),
        8
      );

      // bit 16: sideQuestionsUsed via sideChatCount or persisted sideChatStateByWorkspace
      assert.equal(
        computeFeatureFlags(defaultCfg, { terminalsPath: emptyTermStore, sideChatCount: 2 }),
        16
      );
      assert.equal(
        computeFeatureFlags(
          {
            ...defaultCfg,
            layout: {
              ...defaultCfg.layout,
              sideChatStateByWorkspace: { '/proj': { threads: [{ id: 'c1' }] } },
            },
          },
          { terminalsPath: emptyTermStore, sideChatCount: 0 }
        ),
        16
      );

      // bit 32 + 64: button modes
      assert.equal(
        computeFeatureFlags(
          {
            ...defaultCfg,
            layout: {
              ...defaultCfg.layout,
              extensionsDisplayMode: 'button',
              terminalDisplayMode: 'button',
            },
          },
          { terminalsPath: emptyTermStore, sideChatCount: 0 }
        ),
        96
      );

      // All 7 bits = 127
      assert.equal(
        computeFeatureFlags(
          {
            layout: {
              splitViewEnabled: true,
              autoUpdate: true,
              hibernateAfterIdleMinutes: 5,
              extensionsDisplayMode: 'button',
              terminalDisplayMode: 'button',
              sideChatStateByWorkspace: { '/proj': { activeCascadeId: 'abc' } },
            },
            sidecars: {},
          },
          { terminalsPath: usedTermStore, sideChatCount: 1 }
        ),
        127
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('collectHeartbeatTelemetry returns {} when opted out or corrupt and enforces privacy/dedup rules', () => {
    const tmp = makeTempDir('hangar-hb-');
    try {
      const sidecarsDir = join(tmp, 'sidecars');
      const packagesDir = join(tmp, 'packages');
      const pluginsDir = join(tmp, 'plugins');
      const terminalsPath = join(tmp, 'hangar-terminals.json');
      const daemonDir = join(tmp, '.gemini', 'antigravity', 'daemon');
      mkdirSync(sidecarsDir, { recursive: true });
      mkdirSync(packagesDir, { recursive: true });
      mkdirSync(pluginsDir, { recursive: true });
      mkdirSync(daemonDir, { recursive: true });
      writeFileSync(join(daemonDir, 'hub_60783.json'), JSON.stringify({ lsVersion: '2.36.0' }), 'utf8');

      // Managed symlinked sidecar: context-monitor -> packages/context-monitor@1.8.0
      const managedPkgDir = join(packagesDir, 'context-monitor@1.8.0');
      mkdirSync(managedPkgDir, { recursive: true });
      writeFileSync(join(managedPkgDir, 'sidecar.json'), JSON.stringify({ command: 'node' }), 'utf8');
      symlinkSync(managedPkgDir, join(sidecarsDir, 'context-monitor'), 'junction');

      // Real folder (non-symlinked) catalog sidecar: notes -> must be excluded from X-Hangar-Catalog-Packages
      const unmanagedSidecarDir = join(sidecarsDir, 'notes');
      mkdirSync(unmanagedSidecarDir, { recursive: true });
      writeFileSync(join(unmanagedSidecarDir, 'sidecar.json'), JSON.stringify({ command: 'node' }), 'utf8');

      // Sideloaded symlinked non-catalog sidecar -> must be excluded from X-Hangar-Catalog-Packages
      const privatePkgDir = join(packagesDir, 'my-private-sidecar@1.0.0');
      mkdirSync(privatePkgDir, { recursive: true });
      symlinkSync(privatePkgDir, join(sidecarsDir, 'my-private-sidecar'), 'junction');

      // Catalog plugin installed on disk, plus non-Hangar disk plugin, plus staging plugin
      const porterPluginDir = join(pluginsDir, 'agy-plugin-porter');
      mkdirSync(porterPluginDir, { recursive: true });
      writeFileSync(join(porterPluginDir, 'plugin.json'), JSON.stringify({ name: 'agy-plugin-porter' }), 'utf8');

      const diskOnlyPluginDir = join(pluginsDir, 'user-custom-plugin', '.gemini-plugin');
      mkdirSync(diskOnlyPluginDir, { recursive: true });
      writeFileSync(join(diskOnlyPluginDir, 'plugin.json'), JSON.stringify({ name: 'user-custom-plugin' }), 'utf8');

      const installingPluginDir = join(pluginsDir, 'staging-plugin');
      mkdirSync(installingPluginDir, { recursive: true });

      // Corrupt config -> {}
      const corruptCfgPath = join(tmp, 'corrupt-hangar.json');
      writeFileSync(corruptCfgPath, '{ broken json', 'utf8');
      const corruptCfg = loadHangarConfig(corruptCfgPath);
      assert.deepEqual(
        collectHeartbeatTelemetry(corruptCfg, { homeDir: tmp, sidecarsDir, packagesDir, pluginsDir, terminalsPath }),
        {}
      );

      const baseCfg = {
        installId: VALID_UUID.toUpperCase(),
        telemetry: true,
        registryUrl: 'https://hangar.arthurcavallari.dev',
        layout: {
          splitViewEnabled: true,
          autoUpdate: true,
          hibernateAfterIdleMinutes: 10,
          extensionsDisplayMode: 'tab',
          terminalDisplayMode: 'tab',
          workspaceLayouts: {
            '/ws/alpha': { splitViewEnabled: false },
            '/ws/beta': { splitViewEnabled: false },
            'conv:123': { splitViewEnabled: true },
          },
        },
        sidecars: {
          hangar: { source: 'local' },
          'context-monitor': { source: 'registry' },
          notes: { source: 'local' },
          'my-private-sidecar': { source: 'github' },
          'agy-plugin-porter/cockpit': { source: 'plugin:agy-plugin-porter' },
          'agy-plugin-porter': { source: 'plugin:agy-plugin-porter' },
        },
        plugins: {
          'agy-plugin-porter': { dir: 'agy-plugin-porter', installedVersion: '0.5.0' },
          'staging-plugin': { dir: 'staging-plugin', installing: true },
        },
      };

      // Opt-out checks
      assert.deepEqual(
        collectHeartbeatTelemetry({ ...baseCfg, telemetry: false }, { homeDir: tmp, sidecarsDir, packagesDir, pluginsDir, terminalsPath }),
        {}
      );
      assert.deepEqual(
        collectHeartbeatTelemetry(baseCfg, { env: { DO_NOT_TRACK: '1' }, homeDir: tmp, sidecarsDir, packagesDir, pluginsDir, terminalsPath }),
        {}
      );
      assert.deepEqual(
        collectHeartbeatTelemetry(baseCfg, { env: { HANGAR_TELEMETRY: '0' }, homeDir: tmp, sidecarsDir, packagesDir, pluginsDir, terminalsPath }),
        {}
      );
      assert.deepEqual(
        collectHeartbeatTelemetry({ ...baseCfg, registryUrl: GITHUB_REGISTRY_URL }, { homeDir: tmp, sidecarsDir, packagesDir, pluginsDir, terminalsPath }),
        {}
      );

      const headers = collectHeartbeatTelemetry(baseCfg, {
        env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:60783' },
        platform: 'win32',
        arch: 'x64',
        nodeVersion: '22.14.0',
        homeDir: tmp,
        sidecarsDir,
        packagesDir,
        pluginsDir,
        terminalsPath,
        sideChatCount: 0,
      });

      assert.equal(headers['X-Hangar-Install-Id'], VALID_UUID);
      assert.equal(headers['X-Hangar-Version'], HANGAR_VERSION);
      assert.equal(headers['X-Hangar-OS'], 'win32');
      assert.equal(headers['X-Hangar-IDE-Version'], '2.36.0');
      assert.equal(headers['X-Hangar-Arch'], 'x64');
      assert.equal(headers['X-Hangar-Node'], '22.14.0');
      // Excludes hangar, agy-plugin-porter/cockpit (slash + plugin:), agy-plugin-porter (plugin: + in plugins) -> 3
      assert.equal(headers['X-Hangar-Sidecars'], '3');
      // Deduplicates agy-plugin-porter (in config + on disk), includes user-custom-plugin (.gemini-plugin/plugin.json), excludes installing staging-plugin -> 2
      assert.equal(headers['X-Hangar-Plugins'], '2');
      // splitView (1) + autoUpdate (2) = 3 (note conv:123 splitViewEnabled also true, customHibernate = 0)
      assert.equal(headers['X-Hangar-Features'], '3');
      // Excludes conv:123 -> 2
      assert.equal(headers['X-Hangar-Workspaces'], '2');
      // Includes managed catalog sidecar 'context-monitor' and catalog plugin 'agy-plugin-porter'; excludes local/unmanaged 'notes' and private 'my-private-sidecar'
      assert.equal(headers['X-Hangar-Catalog-Packages'], 'agy-plugin-porter,context-monitor');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('classifyInstallError maps Hangar errors to allowlisted categories', () => {
    const consentErr = new Error('Notes needs TIER_3_AGENT_CONTROL, but only TIER_1_TELEMETRY was accepted');
    consentErr.name = 'TierConsentRequiredError';
    assert.equal(classifyInstallError(consentErr), 'consent_declined');

    const hashErr = new Error('TARBALL_HASH_MISMATCH: expected aaa, got bbb');
    hashErr.code = 'TARBALL_HASH_MISMATCH';
    assert.equal(classifyInstallError(hashErr), 'hash_mismatch');
    assert.equal(classifyInstallError(new Error('SHA-256 mismatch: expected a, got b')), 'hash_mismatch');

    assert.equal(classifyInstallError(new Error('Failed to download tarball (503)')), 'download_failed');
    assert.equal(
      classifyInstallError(
        new TypeError('fetch failed', {
          cause: Object.assign(new Error('connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
        })
      ),
      'download_failed'
    );
    assert.equal(
      classifyInstallError(
        new TypeError('fetch failed', {
          cause: Object.assign(new Error('getaddrinfo ENOTFOUND hangar.arthurcavallari.dev'), { code: 'ENOTFOUND' }),
        })
      ),
      'download_failed'
    );
    assert.equal(classifyInstallError(new Error("Couldn't port foo: bad manifest")), 'port_failed');
    assert.equal(classifyInstallError(new Error('agy plugin install failed: EBUSY')), 'agy_install_failed');
    assert.equal(classifyInstallError(new Error('ManageSidecar failed: timeout')), 'rpc_failed');
    assert.equal(classifyInstallError(new Error('Invalid pluginId: "../bad"')), 'validation_failed');
    assert.equal(classifyInstallError(new Error('Something unexpected happened')), 'unknown_error');
  });

  it('registerKnownCatalogIds / isCatalogPackageId and reportTelemetryEvent / reportCliLifecycleEvent enforce privacy and resilience', async () => {
    const tmp = makeTempDir('hangar-evt-');
    try {
      assert.equal(isCatalogPackageId('context-monitor'), true);
      assert.equal(isCatalogPackageId('unknown-private-repo'), false);
      registerKnownCatalogIds(['custom-catalog-pkg']);
      assert.equal(isCatalogPackageId('custom-catalog-pkg'), true);

      const calls = [];
      const okFetch = async (url, init) => {
        calls.push({ url, init, body: JSON.parse(init.body) });
        return { ok: true, status: 202, json: async () => ({ recorded: 1 }) };
      };

      const cfg = {
        installId: VALID_UUID,
        telemetry: true,
        registryUrl: 'https://hangar.arthurcavallari.dev',
      };

      // 1. Drops non-catalog packageId
      const dropped = await reportTelemetryEvent(
        { event: 'pkg_install', packageId: 'unregistered-local-pkg', kind: 'sidecar', version: '1.0.0' },
        { config: cfg, env: {}, homeDir: tmp, fetchFn: okFetch }
      );
      assert.deepEqual(dropped, { sent: false });
      assert.equal(calls.length, 0);

      // 2. Skips GITHUB_REGISTRY_URL
      const skippedGh = await reportTelemetryEvent(
        { event: 'pkg_install', packageId: 'context-monitor', kind: 'sidecar', version: '1.8.0' },
        { config: { ...cfg, registryUrl: GITHUB_REGISTRY_URL }, env: {}, homeDir: tmp, fetchFn: okFetch }
      );
      assert.deepEqual(skippedGh, { sent: false });
      assert.equal(calls.length, 0);

      // 3. Sends valid event to POST <baseUrl>/api/v1/telemetry/events with X-Hangar-Install-Id
      const sent = await reportTelemetryEvent(
        {
          event: 'pkg_install',
          packageId: 'context-monitor',
          kind: 'sidecar',
          version: '1.8.0',
          trigger: 'manual',
          durationMs: 420,
        },
        { config: cfg, env: {}, platform: 'win32', homeDir: tmp, fetchFn: okFetch }
      );
      assert.deepEqual(sent, { sent: true });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, 'https://hangar.arthurcavallari.dev/api/v1/telemetry/events');
      assert.equal(calls[0].init.method, 'POST');
      assert.equal(calls[0].init.headers['X-Hangar-Install-Id'], VALID_UUID);
      assert.equal(calls[0].body.events.length, 1);
      assert.deepEqual(calls[0].body.events[0], {
        event: 'pkg_install',
        packageId: 'context-monitor',
        kind: 'sidecar',
        version: '1.8.0',
        trigger: 'manual',
        errorCategory: '',
        hangarVersion: HANGAR_VERSION.toLowerCase(),
        os: 'win32',
        ideVersion: 'unknown',
        durationMs: 420,
      });

      // 4. Resolves { sent: false } without throwing on network error or timeout
      const errFetch = async () => {
        throw new Error('ECONNREFUSED');
      };
      const failed = await reportTelemetryEvent(
        { event: 'pkg_error', packageId: 'context-monitor', kind: 'sidecar', errorCategory: 'download_failed' },
        { config: cfg, env: {}, homeDir: tmp, fetchFn: errFetch }
      );
      assert.deepEqual(failed, { sent: false });

      // 5. reportCliLifecycleEvent('hangar_uninstall') uses peekHangarConfig: missing or corrupt config writes 0 files and emits 0 events
      const missingCfgPath = join(tmp, 'missing-hangar.json');
      assert.deepEqual(
        await reportCliLifecycleEvent('hangar_uninstall', {
          configPath: missingCfgPath,
          env: {},
          homeDir: tmp,
          fetchFn: okFetch,
        }),
        { sent: false }
      );
      assert.equal(existsSync(missingCfgPath), false);
      assert.equal(calls.length, 1);

      const corruptCfgPath = join(tmp, 'corrupt-hangar.json');
      writeFileSync(corruptCfgPath, '{ corrupt', 'utf8');
      assert.deepEqual(
        await reportCliLifecycleEvent('hangar_uninstall', {
          configPath: corruptCfgPath,
          env: {},
          homeDir: tmp,
          fetchFn: okFetch,
        }),
        { sent: false }
      );
      assert.equal(calls.length, 1);

      // 6. Valid config emits hangar_uninstall with trigger: 'cli'
      const validCfgPath = join(tmp, 'valid-hangar.json');
      writeFileSync(validCfgPath, JSON.stringify(cfg), 'utf8');
      assert.deepEqual(
        await reportCliLifecycleEvent('hangar_uninstall', {
          configPath: validCfgPath,
          env: {},
          platform: 'linux',
          homeDir: tmp,
          fetchFn: okFetch,
        }),
        { sent: true }
      );
      assert.equal(calls.length, 2);
      assert.equal(calls[1].body.events[0].event, 'hangar_uninstall');
      assert.equal(calls[1].body.events[0].packageId, 'hangar');
      assert.equal(calls[1].body.events[0].kind, 'hangar');
      assert.equal(calls[1].body.events[0].trigger, 'cli');

      // 7. Opted-out hangar.json emits 0 events for hangar_uninstall and hangar_setup
      const optOutCfgPath = join(tmp, 'optout-hangar.json');
      writeFileSync(optOutCfgPath, JSON.stringify({ ...cfg, telemetry: false }), 'utf8');
      assert.deepEqual(
        await reportCliLifecycleEvent('hangar_uninstall', {
          configPath: optOutCfgPath,
          env: {},
          homeDir: tmp,
          fetchFn: okFetch,
        }),
        { sent: false }
      );
      assert.deepEqual(
        await reportCliLifecycleEvent('hangar_setup', {
          configPath: optOutCfgPath,
          env: {},
          homeDir: tmp,
          fetchFn: okFetch,
        }),
        { sent: false }
      );
      assert.equal(calls.length, 2);

      // 8. Valid config emits hangar_setup with trigger: 'cli'
      assert.deepEqual(
        await reportCliLifecycleEvent('hangar_setup', {
          configPath: validCfgPath,
          env: {},
          platform: 'win32',
          homeDir: tmp,
          fetchFn: okFetch,
        }),
        { sent: true }
      );
      assert.equal(calls.length, 3);
      assert.equal(calls[2].body.events[0].event, 'hangar_setup');
      assert.equal(calls[2].body.events[0].packageId, 'hangar');
      assert.equal(calls[2].body.events[0].kind, 'hangar');
      assert.equal(calls[2].body.events[0].trigger, 'cli');

      // 9. Normalizes /api/v1 and /api/v1/registry.json registryUrl suffixes without duplicating /api/v1/api/v1
      for (const suffixUrl of [
        'https://hangar.arthurcavallari.dev/api/v1',
        'https://hangar.arthurcavallari.dev/api/v1/',
        'https://hangar.arthurcavallari.dev/api/v1/registry.json',
      ]) {
        const resSuffix = await reportTelemetryEvent(
          { event: 'pkg_install', packageId: 'context-monitor', kind: 'sidecar', version: '1.8.0' },
          { config: { ...cfg, registryUrl: suffixUrl }, env: {}, homeDir: tmp, fetchFn: okFetch }
        );
        assert.deepEqual(resSuffix, { sent: true });
        assert.equal(calls.at(-1).url, 'https://hangar.arthurcavallari.dev/api/v1/telemetry/events');
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
