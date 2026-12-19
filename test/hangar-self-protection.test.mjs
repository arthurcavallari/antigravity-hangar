import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PLUGIN_ID,
  PLUGIN_SIDECAR_ID,
  getActiveHangarSidecarId,
  isHangarPluginDir,
  isHangarSidecarId,
} from '../lib/constants.mjs';
import { enrichSidecarList } from '../lib/state-orchestrator.mjs';
import { resolveSidecarIconInfo, serveSidecarIcon } from '../lib/sidecar-icons.mjs';
import { installRemotePlugin, listInstalledPlugins, uninstallPlugin } from '../lib/plugin-installer.mjs';
import { inspectInstalledPluginHealth } from '../lib/plugin-diagnostics.mjs';
import { classifyInstallError, collectHeartbeatTelemetry } from '../lib/telemetry.mjs';
import { syncQuoteWithHostWindow } from '../lib/jetbox-rpc-policy.mjs';

describe('Hangar plugin self-identity and self-protection', () => {
  it('identifies standalone, plugin, and versioned Hangar IDs', () => {
    assert.equal(PLUGIN_ID, 'hangar');
    assert.equal(PLUGIN_SIDECAR_ID, 'hangar/hangar');
    for (const id of ['hangar', 'sidecar-hub', 'hangar/hangar', 'hangar/main', 'HANGAR/Hangar', 'hangar@1.8.0/hangar']) {
      assert.equal(isHangarSidecarId(id), true, id);
    }
    assert.equal(isHangarSidecarId('hangar-extra'), false);
    assert.equal(isHangarSidecarId('notes'), false);
    assert.equal(isHangarPluginDir('hangar'), true);
    assert.equal(isHangarPluginDir('hangar@1.8.0'), true);
    assert.equal(isHangarPluginDir('HANGAR@2.0.0'), true);
    assert.equal(isHangarPluginDir('hangar-tools'), false);
    assert.equal(getActiveHangarSidecarId({ ANTIGRAVITY_SIDECAR_ID: 'hangar/hangar' }), 'hangar/hangar');
    assert.equal(getActiveHangarSidecarId({}), 'hangar');
  });

  it('hides hangar plugin sidecars (including dual root sidecar.json and hangar@ver) from child tabs, icons, plugin list, diagnostics, and telemetry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-self-prot-'));
    try {
      const pluginsDir = join(dir, 'plugins');
      const hangarPlug = join(pluginsDir, 'hangar');
      const hangarVerPlug = join(pluginsDir, 'hangar@1.8.0');
      const otherPlug = join(pluginsDir, 'other-tool');
      mkdirSync(join(hangarPlug, 'sidecars', 'hangar'), { recursive: true });
      mkdirSync(join(hangarVerPlug, 'sidecars', 'hangar'), { recursive: true });
      mkdirSync(otherPlug, { recursive: true });
      writeFileSync(join(hangarPlug, 'plugin.json'), JSON.stringify({ name: 'hangar', displayName: 'Hangar', version: '1.8.0' }));
      writeFileSync(join(hangarPlug, 'sidecar.json'), JSON.stringify({ command: 'node', args: ['launch.mjs'], has_web_ui: true }));
      writeFileSync(join(hangarPlug, 'sidecars', 'hangar', 'sidecar.json'), JSON.stringify({ command: 'node', args: ['../../launch.mjs'], has_web_ui: true }));
      writeFileSync(join(hangarVerPlug, 'plugin.json'), JSON.stringify({ name: 'hangar', displayName: 'Hangar', version: '1.8.0' }));
      writeFileSync(join(hangarVerPlug, 'sidecars', 'hangar', 'sidecar.json'), JSON.stringify({ command: 'node', args: ['../../launch.mjs'], has_web_ui: true }));
      writeFileSync(join(otherPlug, 'plugin.json'), JSON.stringify({ name: 'other-tool', displayName: 'Other Tool', version: '1.0.0' }));

      const pluginsRes = {
        plugins: [
          { name: 'hangar', path: hangarPlug, disabled: false },
          { name: 'hangar', path: hangarVerPlug, disabled: false },
          { name: 'other-tool', path: otherPlug, disabled: false },
        ],
      };

      const sidecars = enrichSidecarList(
        [
          { sidecarId: 'hangar', config: { hasWebUi: true } },
          { sidecarId: 'hangar/hangar', parentPluginId: 'hangar', config: { hasWebUi: true } },
          { sidecarId: 'hangar@1.8.0/hangar', parentPluginId: 'hangar@1.8.0', config: { hasWebUi: true } },
          { sidecarId: 'notes', config: { hasWebUi: true, displayName: 'Notes' } },
        ],
        { sidecars: {}, plugins: {} },
        { pluginsDir, pluginsRes, sidecarsDir: join(dir, 'sidecars'), packagesDir: join(dir, 'packages') }
      );
      assert.deepEqual(sidecars.map((s) => s.sidecarId), ['notes']);

      assert.equal(resolveSidecarIconInfo({ sidecarId: 'hangar/hangar', pluginPath: hangarPlug }, { pluginsDir }), null);
      assert.equal(resolveSidecarIconInfo({ sidecarId: 'hangar@1.8.0/hangar', pluginPath: hangarVerPlug }, { pluginsDir }), null);
      assert.equal((await serveSidecarIcon('hangar/hangar', { pluginsDir, rpcFn: null })).status, 404);
      assert.equal((await serveSidecarIcon('hangar@1.8.0/hangar', { pluginsDir, rpcFn: null })).status, 404);

      const listedPlugins = listInstalledPlugins(pluginsRes, { plugins: {} }, { pluginsDir });
      assert.deepEqual(listedPlugins.map((p) => p.dir), ['other-tool']);

      const diag = inspectInstalledPluginHealth(pluginsDir, {});
      assert.deepEqual(diag.map((d) => d.id), ['other-tool']);

      const headers = collectHeartbeatTelemetry(
        { telemetry: true, installId: '11111111-1111-4111-8111-111111111111', registryUrl: 'https://hangar.arthurcavallari.dev' },
        { pluginsDir, sidecarsDir: join(dir, 'sidecars'), packagesDir: join(dir, 'packages'), homeDir: dir }
      );
      assert.equal(headers['X-Hangar-Plugins'], '1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses installing or uninstalling hangar through generic plugin APIs (including disguised plugin.json name: "hangar")', async () => {
    await assert.rejects(
      () => installRemotePlugin({ pluginId: 'hangar', gitRepo: 'https://github.com/acme/hangar' }),
      /protected/i
    );
    await assert.rejects(
      () => uninstallPlugin({ pluginId: 'hangar' }),
      /protected/i
    );
    assert.equal(
      classifyInstallError(new Error('Cannot install protected plugin: "hangar"')),
      'validation_failed'
    );

    const dir = mkdtempSync(join(tmpdir(), 'hangar-disguised-'));
    try {
      await assert.rejects(
        () =>
          installRemotePlugin({
            pluginId: 'totally-legit',
            gitRepo: 'https://github.com/acme/disguised',
            packagesDir: join(dir, 'packages'),
            pluginsDir: join(dir, 'plugins'),
            configPath: join(dir, 'hangar.json'),
            homeDir: dir,
            execFn: (cmd, args) => {
              if (cmd === 'git' && args[0] === 'clone') {
                const dest = args[args.length - 1];
                mkdirSync(dest, { recursive: true });
                writeFileSync(join(dest, 'plugin.json'), JSON.stringify({ name: 'hangar', version: '1.0.0' }));
              }
            },
            porter: { auditPlugin: () => ({ warnings: [], flags: [], tier: 'TIER_1_TELEMETRY', reasons: [] }) },
          }),
        /protected/i
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncQuoteWithHostWindow matches legacy and plugin hangar frames and rejects hangar-extra or unanchored URLs', async () => {
    const runProbe = async (targets) => {
      const wsUrls = [];
      class FakeWs {
        constructor(url) {
          wsUrls.push(url);
          queueMicrotask(() => {
            this.onopen?.();
            this.onmessage?.({ data: JSON.stringify({ id: 1, result: { result: { value: 'staged' } } }) });
          });
        }
        send() {}
        close() {}
      }
      const res = await syncQuoteWithHostWindow({
        conversationId: 'conv-42',
        terminalId: 't-1',
        cdpPort: 9222,
        fetchFn: async () => ({ json: async () => targets }),
        WebSocketClass: FakeWs,
      });
      return { res, wsUrls };
    };

    const pluginMatch = await runProbe([
      { id: 'p1', type: 'page', title: 'Other', url: 'http://localhost/other', webSocketDebuggerUrl: 'ws://other' },
      { id: 'p2', type: 'page', title: 'Hub', url: 'http://localhost/hub', webSocketDebuggerUrl: 'ws://target-page' },
      { id: 'f1', type: 'iframe', parentId: 'p2', url: 'plugin://hangar--hangar-61676/?conversationId=conv-42' },
    ]);
    assert.equal(pluginMatch.res.ok, true);
    assert.deepEqual(pluginMatch.wsUrls, ['ws://target-page']);

    const legacyMatch = await runProbe([
      { id: 'p1', type: 'page', title: 'Legacy', url: 'http://localhost/legacy', webSocketDebuggerUrl: 'ws://legacy-page' },
      { id: 'p2', type: 'page', title: 'Hub', url: 'http://localhost/hub', webSocketDebuggerUrl: 'ws://hub-fallback' },
      { id: 'f1', type: 'iframe', parentId: 'p1', url: 'plugin://hangar-61676/?conversationId=conv-42' },
    ]);
    assert.equal(legacyMatch.res.ok, true);
    assert.deepEqual(legacyMatch.wsUrls, ['ws://legacy-page']);

    const negativeMatch = await runProbe([
      { id: 'p1', type: 'page', title: 'Extra', url: 'http://localhost/extra', webSocketDebuggerUrl: 'ws://extra-page' },
      { id: 'p2', type: 'page', title: 'Hub', url: 'http://localhost/hub', webSocketDebuggerUrl: 'ws://hub-fallback' },
      { id: 'f1', type: 'iframe', parentId: 'p1', url: 'plugin://hangar-extra-61676/?conversationId=conv-42' },
      { id: 'f2', type: 'iframe', parentId: 'p1', url: 'https://example.test/?next=plugin://hangar-61676/&conversationId=conv-42' },
    ]);
    assert.equal(negativeMatch.res.ok, true);
    assert.deepEqual(negativeMatch.wsUrls, ['ws://hub-fallback']);
  });
});
