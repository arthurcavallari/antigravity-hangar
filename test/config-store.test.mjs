import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyHangarLayoutUpdateRequest,
  assertValidSidecarId,
  buildChildIframeUrl,
  isHangarConfigUnparseable,
  isTelemetryEnabled,
  loadHangarConfig,
  peekHangarConfig,
  readJsonSafe,
  reconcileChildWorkspacePermissions,
  resolveHangarManifestPaths,
  saveHangarConfig,
  syncHangarToolbarPin,
  syncHangarViewFlags,
  updateSidecarRule,
  updateHangarLayout,
  writeJsonNoBom,
} from '../lib/config-store.mjs';
import { HibernationManager } from '../lib/hibernation-manager.mjs';
import {
  closeTerminalSideChatStreams,
  getHangarSideChatCount,
  markHangarSideChatId,
} from '../lib/jetbox-sidechat.mjs';
import { enrichSidecarList, fetchHangarState, manageChildSidecar } from '../lib/state-orchestrator.mjs';
import {
  getTrackedHangarTerminalCount,
  loadPersistedHangarTerminalIds,
  markHangarTerminalId,
} from '../lib/terminal-uris.mjs';

describe('config-store and child iframe URL normalization', () => {
  it('targets child raw webPort on 127.0.0.1 with Gateway token and forwards conversationId', () => {
    const url = buildChildIframeUrl(
      'http://localhost:60922?token=secret123',
      '/ui.html',
      'conv-abc-999',
      60920
    );
    assert.equal(
      url,
      'http://127.0.0.1:60920/ui.html?token=secret123&conversationId=conv-abc-999'
    );
  });

  it('persists rule updates and layout updates without BOM', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-config-test-'));
    try {
      const cfgPath = join(dir, 'hangar.json');
      updateSidecarRule(
        'db-inspector',
        { scope: 'project', workspaces: ['c:/Projects/App', 'c:/Test'], autoHibernate: true },
        { configPath: cfgPath, sidecarsDir: dir }
      );
      const initial = loadHangarConfig(cfgPath);
      assert.equal(initial.layout.hideHangarTerminals, true);
      assert.equal(initial.layout.showExternalSideQuestions, true);
      assert.equal(initial.layout.hideHangarSideQuestions, false);

      updateHangarLayout(
        {
          splitViewEnabled: true,
          pinnedTopHeightPx: 210,
          autoUpdate: true,
          extensionsDisplayMode: 'button',
          terminalDisplayMode: 'button',
          hideHangarTerminals: 0,
          showExternalSideQuestions: 0,
          hideHangarSideQuestions: 1,
        },
        cfgPath
      );

      const loaded = loadHangarConfig(cfgPath);
      assert.equal(loaded.layout.splitViewEnabled, true);
      assert.equal(loaded.layout.pinnedTopHeightPx, 210);
      assert.equal(loaded.layout.autoUpdate, true);
      assert.equal(loaded.layout.extensionsDisplayMode, 'button');
      assert.equal(loaded.layout.terminalDisplayMode, 'button');
      assert.equal(loaded.layout.hideHangarTerminals, false);
      assert.equal(loaded.layout.showExternalSideQuestions, false);
      assert.equal(loaded.layout.hideHangarSideQuestions, true);
      assert.deepEqual(loaded.sidecars['db-inspector'].workspaces, ['c:/Projects/App', 'c:/Test']);

      updateHangarLayout({ workspaceLayouts: ['bad'], sideChatStateByWorkspace: ['bad'] }, cfgPath);
      const afterBadArrays = loadHangarConfig(cfgPath);
      assert.equal(Array.isArray(afterBadArrays.layout.workspaceLayouts), false);
      assert.equal(Array.isArray(afterBadArrays.layout.sideChatStateByWorkspace), false);
      assert.equal(afterBadArrays.layout.workspaceLayouts['0'], undefined);
      assert.equal(afterBadArrays.layout.sideChatStateByWorkspace['0'], undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to overwrite an unparseable hangar.json with defaults', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-config-corrupt-test-'));
    try {
      const cfgPath = join(dir, 'hangar.json');
      // Hand-edited file with a trailing comma: telemetry opt-out and a sidecar rule must survive
      const corrupt = `{
  "schemaVersion": 1,
  "installId": "keep-me",
  "telemetry": false,
  "sidecars": { "db-inspector": { "scope": "global", "workspaces": ["*"] } },
}
`;
      writeFileSync(cfgPath, corrupt, 'utf8');

      const loaded = loadHangarConfig(cfgPath);
      assert.equal(loaded.telemetry, true, 'reads still fall back to defaults');

      assert.throws(
        () => updateHangarLayout({ splitViewEnabled: true }, cfgPath),
        /Refusing to save Hangar settings: .*hangar\.json could not be parsed/
      );
      assert.throws(
        () => updateSidecarRule('db-inspector', { workspaces: ['c:/Other'] }, { configPath: cfgPath, sidecarsDir: dir }),
        /Refusing to save Hangar settings/
      );
      assert.throws(() => saveHangarConfig(loaded, cfgPath), /Refusing to save Hangar settings/);
      assert.equal(readFileSync(cfgPath, 'utf8'), corrupt);

      // Once the user fixes the file, saves go through and keep their settings
      writeFileSync(cfgPath, corrupt.replace('} },\n}', '} }\n}'), 'utf8');
      updateHangarLayout({ splitViewEnabled: true }, cfgPath);
      const fixed = loadHangarConfig(cfgPath);
      assert.equal(fixed.telemetry, false);
      assert.equal(fixed.layout.splitViewEnabled, true);
      assert.deepEqual(fixed.sidecars['db-inspector'].workspaces, ['*']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('filters out hangar and legacy sidecar-hub to prevent recursive self-embedding', () => {
    const rawSidecars = [
      {
        sidecarId: 'hangar',
        status: 'SIDECAR_STATUS_RUNNING',
        webPort: 61000,
        baseUrl: 'http://localhost:61001?token=hangar',
        config: { displayName: 'Hangar', hasWebUi: true },
      },
      {
        sidecarId: 'sidecar-hub',
        status: 'SIDECAR_STATUS_RUNNING',
        webPort: 61002,
        baseUrl: 'http://localhost:61003?token=hub',
        config: { displayName: 'Sidecar Hub', hasWebUi: true },
      },
      {
        sidecarId: 'context-monitor',
        status: 'SIDECAR_STATUS_RUNNING',
        webPort: 60920,
        baseUrl: 'http://localhost:60922?token=ctx',
        config: {
          displayName: 'Context Monitor',
          hasWebUi: true,
          uiConfig: { views: [{ path: '/' }] },
        },
      },
    ];

    const hangarConfig = loadHangarConfig(join(tmpdir(), 'nonexistent-hangar-cfg.json'));
    const enriched = enrichSidecarList(rawSidecars, hangarConfig, {
      activeWorkspacePath: 'c:/Projects/App',
      conversationId: 'conv-1',
      sidecarsDir: join(tmpdir(), 'nonexistent-sidecars-dir'),
    });

    assert.equal(enriched.length, 1);
    assert.equal(enriched[0].sidecarId, 'context-monitor');
    assert.equal(
      enriched[0].iframeUrl,
      'http://127.0.0.1:60920/?token=ctx&conversationId=conv-1'
    );
  });

  it('never hibernates a plugin sidecar, since that would switch off the whole plugin', async () => {
    const rule = { scope: 'project', workspaces: ['c:/Elsewhere'], autoHibernate: true, installedVersion: '1.0.0' };
    const hangarConfig = {
      layout: {},
      sidecars: { 'acme/viewer': { ...rule, source: 'plugin:acme' }, 'db-inspector': { ...rule, source: 'local' } },
    };
    const raw = (sidecarId, status) => ({ sidecarId, status, webPort: 61000, baseUrl: 'http://localhost:61001?token=t', config: { displayName: sidecarId, hasWebUi: true } });
    const list = (status) => enrichSidecarList([raw('acme/viewer', status), raw('db-inspector', status)], hangarConfig, {
      activeWorkspacePath: 'c:/Projects/App',
      sidecarsDir: join(tmpdir(), 'nonexistent-sidecars-dir'),
    });

    const running = list('SIDECAR_STATUS_RUNNING');
    const [plugin, standalone] = [running.find((s) => s.sidecarId === 'acme/viewer'), running.find((s) => s.sidecarId === 'db-inspector')];
    assert.equal(plugin.autoHibernate, false);
    assert.equal(plugin.autoHibernateLocked, true);
    assert.equal(standalone.autoHibernate, true);
    assert.equal(standalone.autoHibernateLocked, false);

    const stopped = list('SIDECAR_STATUS_STOPPED');
    assert.equal(stopped.find((s) => s.sidecarId === 'acme/viewer').statusBadge, 'STOPPED');
    assert.equal(stopped.find((s) => s.sidecarId === 'db-inspector').statusBadge, 'HIBERNATED');

    // Idle for longer than the timeout: only the standalone sidecar is disabled
    const hibernator = new HibernationManager();
    const calls = [];
    const manageSidecarFn = async (action, id) => calls.push(`${action} ${id}`);
    const t0 = 1_700_000_000_000;
    await hibernator.reconcile(running, { hibernateAfterIdleMinutes: 10, nowMs: t0, manageSidecarFn });
    await hibernator.reconcile(running, { hibernateAfterIdleMinutes: 10, nowMs: t0 + 11 * 60 * 1000, manageSidecarFn });
    assert.deepEqual(calls, ['SIDECAR_ACTION_DISABLE db-inspector']);
  });

  it("passes the frame's own conversation to child iframes, and guesses only when it has none", async () => {
    const trajectoriesResponse = {
      trajectorySummaries: {
        'conv-old': {
          annotations: { lastUserViewTime: '2026-10-17T05:00:00Z' },
          workspaces: [{ workspaceFolderAbsoluteUri: 'file:///c:/OldProject' }],
        },
        'conv-latest': {
          annotations: { lastUserViewTime: '2026-10-17T07:00:00Z' },
          workspaces: [{ workspaceFolderAbsoluteUri: 'file:///c%3A/Projects/ActiveApp' }],
        },
      },
    };
    const stateFor = (conversationId, clientWorkspaceUris = []) =>
      fetchHangarState({
        conversationId,
        clientWorkspaceUris,
        configPath: join(tmpdir(), 'nonexistent-hangar-cfg.json'),
        sidecarsDir: join(tmpdir(), 'nonexistent-sidecars-dir'),
        rpcFn: async (method) =>
          method === 'GetSidecars'
            ? {
                sidecars: [
                  {
                    sidecarId: 'context-monitor',
                    status: 'SIDECAR_STATUS_RUNNING',
                    webPort: 51234,
                    config: { hasWebUi: true },
                  },
                ],
              }
            : trajectoriesResponse,
      });

    // Antigravity gives each conversation its own Hangar frame, so its id wins over a newer view time
    const own = await stateFor('conv-old');
    assert.equal(own.activeWorkspace.conversationId, 'conv-old');
    assert.equal(own.activeWorkspace.workspacePath, 'c:/OldProject');
    assert.equal(own.sidecars[0].iframeUrl, 'http://127.0.0.1:51234/?conversationId=conv-old');

    // A new-conversation pane: _new sentinel is stripped from child iframe URLs (SH-05), and workspace comes from host
    const fresh = await stateFor('_new', ['file:///c:/Projects/Next']);
    assert.equal(fresh.activeWorkspace.conversationId, '');
    assert.equal(fresh.activeWorkspace.workspacePath, 'c:/Projects/Next');
    assert.equal(fresh.sidecars[0].iframeUrl, 'http://127.0.0.1:51234/');
    assert.equal(buildChildIframeUrl('http://localhost:51235', '/', '_new', 51234), 'http://127.0.0.1:51234/');

    // Opened without an id (outside any conversation): the most recently viewed one is the best guess
    const guess = await stateFor('');
    assert.equal(guess.activeWorkspace.conversationId, 'conv-latest');
    assert.equal(guess.sidecars[0].iframeUrl, 'http://127.0.0.1:51234/?conversationId=conv-latest');
  });

  it("revokes workspaces removed from a rule, keeps the author's permissions, and skips no-op writes", () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-permissions-test-'));
    try {
      const cfgPath = join(dir, 'hangar.json');
      const sidecarsDir = join(dir, 'sidecars');
      const manifestPath = join(sidecarsDir, 'child', 'sidecar.json');
      mkdirSync(join(sidecarsDir, 'child'), { recursive: true });
      writeJsonNoBom(manifestPath, {
        command: 'node',
        agent_permissions: { workspace_uris: ['file:///author/declared'], allows_user_interactions: false },
      });
      const opts = { configPath: cfgPath, sidecarsDir };
      const uris = () => readJsonSafe(manifestPath, {}).agent_permissions.workspace_uris;
      const grants = (name) => uris().some((u) => u.endsWith(`/Projects/${name}`));

      const rule = updateSidecarRule('child', { scope: 'project', workspaces: ['C:/Projects/a', 'C:/Projects/b'] }, opts);
      assert.equal(uris().length, 3);
      assert.ok(grants('a') && grants('b'));
      assert.equal(rule.grantedWorkspaceUris.length, 2);
      assert.equal(readJsonSafe(manifestPath, {}).agent_permissions.allows_user_interactions, false);

      updateSidecarRule('child', { workspaces: ['C:/Projects/a'] }, opts);
      assert.ok(grants('a'));
      assert.ok(!grants('b'), 'removed workspace is revoked');
      assert.ok(uris().includes('file:///author/declared'), "author's own URI is kept");

      // Re-saving the same rule must not rewrite the file (it may be a linked dev checkout)
      const compact = JSON.stringify(readJsonSafe(manifestPath, {}));
      writeFileSync(manifestPath, compact, 'utf8');
      updateSidecarRule('child', { workspaces: ['C:/Projects/a'] }, opts);
      assert.equal(readFileSync(manifestPath, 'utf8'), compact);

      updateSidecarRule('child', { scope: 'global', workspaces: ['*'] }, opts);
      assert.deepEqual(uris(), ['file:///author/declared']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never injects workspace_uris into non-agent sidecars and self-heals stale Hangar grants', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-non-agent-perms-'));
    try {
      const cfgPath = join(dir, 'hangar.json');
      const sidecarsDir = join(dir, 'sidecars');
      const cmDir = join(sidecarsDir, 'context-monitor');
      const notesDir = join(sidecarsDir, 'notes');
      const schedDir = join(sidecarsDir, 'scheduler');
      const tier3RuleDir = join(sidecarsDir, 'source-agent');
      mkdirSync(cmDir, { recursive: true });
      mkdirSync(notesDir, { recursive: true });
      mkdirSync(schedDir, { recursive: true });
      mkdirSync(tier3RuleDir, { recursive: true });

      const cmManifestPath = join(cmDir, 'sidecar.json');
      writeJsonNoBom(cmManifestPath, {
        command: 'node',
        args: ['launch.mjs'],
        agent_permissions: {
          workspace_uris: ['file:///c:/Projects/hub', 'file:///c:/Projects/porter'],
        },
      });
      writeJsonNoBom(join(cmDir, 'hub-manifest.json'), {
        id: 'context-monitor',
        capabilityTier: 'TIER_1_TELEMETRY',
      });

      const notesManifestPath = join(notesDir, 'sidecar.json');
      writeJsonNoBom(notesManifestPath, {
        command: 'node',
        args: ['launch.mjs'],
        agent_permissions: {
          workspace_uris: [],
          allows_user_interactions: true,
        },
      });

      const schedManifestPath = join(schedDir, 'sidecar.json');
      writeJsonNoBom(schedManifestPath, {
        builtin: 'schedule',
        agent_permissions: { workspace_uris: [] },
      });

      const tier3RuleManifestPath = join(tier3RuleDir, 'sidecar.json');
      writeJsonNoBom(tier3RuleManifestPath, {
        command: 'node',
        args: ['server.mjs'],
        agent_permissions: { workspace_uris: [] },
      });

      writeJsonNoBom(cfgPath, {
        schemaVersion: 1,
        layout: {
          workspaceLayouts: {
            'c:/projects/hub': {
              workspacePath: 'C:/Projects/hub',
              pinnedTabIds: ['context-monitor'],
              openTabIds: ['notes'],
            },
            'c:/projects/porter': {
              workspacePath: 'C:/Projects/porter',
              openTabIds: ['context-monitor', 'source-agent'],
            },
          },
        },
        sidecars: {
          'context-monitor': {
            scope: 'global',
            workspaces: ['*'],
            source: 'registry',
            grantedWorkspaceUris: ['file:///c:/Projects/hub', 'file:///c:/Projects/porter'],
          },
          notes: {
            scope: 'project',
            workspaces: [],
            source: 'local',
            capabilityTier: 'TIER_3_AGENT_CONTROL',
            grantedWorkspaceUris: [],
          },
          'source-agent': {
            scope: 'project',
            workspaces: [],
            source: 'local',
            capabilityTier: 'TIER_3_AGENT_CONTROL',
            grantedWorkspaceUris: [],
          },
        },
      });

      // 1. Startup reconciliation strips stale grants from context-monitor while granting TIER_3 sidecars
      const healed = reconcileChildWorkspacePermissions({ configPath: cfgPath, sidecarsDir });
      assert.equal(healed, true);
      assert.deepEqual(readJsonSafe(cmManifestPath, {}).agent_permissions.workspace_uris, []);
      assert.deepEqual(loadHangarConfig(cfgPath).sidecars['context-monitor'].grantedWorkspaceUris, []);
      assert.equal(
        readJsonSafe(notesManifestPath, {}).agent_permissions.workspace_uris.some((u) =>
          u.endsWith('/Projects/hub')
        ),
        true
      );
      assert.equal(
        readJsonSafe(tier3RuleManifestPath, {}).agent_permissions.workspace_uris.some((u) =>
          u.endsWith('/Projects/porter')
        ),
        true
      );
      // Second reconciliation pass is a pure no-op
      assert.equal(reconcileChildWorkspacePermissions({ configPath: cfgPath, sidecarsDir }), false);

      // 2. Project-scoped rules and layout updates never re-inject workspace_uris into TIER_1_TELEMETRY
      const cmRaw = readFileSync(cmManifestPath, 'utf8');
      const cmRule = updateSidecarRule(
        'context-monitor',
        { scope: 'project', workspaces: ['C:/Projects/hub', 'C:/Projects/porter'] },
        { configPath: cfgPath, sidecarsDir }
      );
      assert.deepEqual(cmRule.grantedWorkspaceUris, []);
      assert.deepEqual(readJsonSafe(cmManifestPath, {}).agent_permissions.workspace_uris, []);
      assert.equal(readFileSync(cmManifestPath, 'utf8'), cmRaw, 'must not touch clean TIER_1 sidecar.json');

      updateHangarLayout(
        {
          workspaceLayouts: {
            'c:/projects/extra': {
              workspacePath: 'C:/Projects/extra',
              openTabIds: ['context-monitor', 'scheduler'],
            },
          },
        },
        cfgPath,
        { sidecarsDir }
      );
      assert.deepEqual(readJsonSafe(cmManifestPath, {}).agent_permissions.workspace_uris, []);
      assert.equal(
        readJsonSafe(schedManifestPath, {}).agent_permissions.workspace_uris.some((u) =>
          u.endsWith('/Projects/extra')
        ),
        true,
        'builtin schedule sidecar still receives workspace_uris'
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a manually stopped sidecar off after Hangar restarts, and auto-wakes it once re-enabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-manual-stop-test-'));
    try {
      const cfgPath = join(dir, 'hangar.json');
      writeJsonNoBom(cfgPath, {
        schemaVersion: 1,
        sidecars: { db: { scope: 'global', workspaces: ['*'], autoHibernate: true } },
      });
      const manageCalls = [];
      const rpcFn = async (method, payload) => {
        if (method === 'ManageSidecar') manageCalls.push(payload.action);
        if (method === 'GetSidecars') {
          return { sidecars: [{ sidecarId: 'db', status: 'SIDECAR_STATUS_STOPPED', config: { hasWebUi: true } }] };
        }
        return { trajectorySummaries: {} };
      };
      const poll = (hibernator) =>
        fetchHangarState({ configPath: cfgPath, sidecarsDir: join(dir, 'sidecars'), hibernator, rpcFn });

      await manageChildSidecar('db', 'SIDECAR_ACTION_DISABLE', {
        hibernator: new HibernationManager(), rpcFn, configPath: cfgPath,
      });
      assert.deepEqual(loadHangarConfig(cfgPath).manuallyStopped, ['db']);

      // A fresh HibernationManager stands in for a restarted Hangar process
      manageCalls.length = 0;
      await poll(new HibernationManager());
      assert.deepEqual(manageCalls, [], 'manually stopped sidecar must not be auto-woken');

      await manageChildSidecar('db', 'SIDECAR_ACTION_ENABLE', {
        hibernator: new HibernationManager(), rpcFn, configPath: cfgPath,
      });
      assert.deepEqual(loadHangarConfig(cfgPath).manuallyStopped, []);
      manageCalls.length = 0;
      await poll(new HibernationManager());
      assert.deepEqual(manageCalls, ['SIDECAR_ACTION_ENABLE']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('disables and re-enables plugin-bundled sidecars via JetboxWriteState and waits for GetSidecars to settle', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-plugin-sidecar-test-'));
    try {
      const cfgPath = join(dir, 'hangar.json');
      const id = 'science/biomolecular_structure_viewer';
      let getCount = 0;
      let currentStatus = 'SIDECAR_STATUS_RUNNING';
      let currentEnabled = true;
      const calls = [];

      const rpcFn = async (method, payload) => {
        if (method === 'GetSidecars') {
          getCount++;
          // Simulate Language Server's asynchronous scanAndReload settling on the second poll after write
          if (getCount >= 3 && calls.some((c) => c[0] === 'JetboxWriteState')) {
            const target = calls.findLast((c) => c[0] === 'JetboxWriteState')[1].userConfig.plugins['-1870732469773246571'].enabled;
            currentEnabled = target;
            currentStatus = target ? 'SIDECAR_STATUS_RUNNING' : 'SIDECAR_STATUS_STOPPED';
          }
          return {
            sidecars: [
              {
                sidecarId: id,
                pluginPath: 'file:///C:/Users/test/.gemini/config/plugins/-1870732469773246571',
                status: currentStatus,
                userConfig: { enabled: currentEnabled },
                config: { hasWebUi: true },
              },
            ],
          };
        }
        calls.push([method, payload]);
        return {};
      };

      await manageChildSidecar(id, 'SIDECAR_ACTION_DISABLE', {
        hibernator: new HibernationManager(),
        rpcFn,
        configPath: cfgPath,
        pollMs: 1,
        maxWaitMs: 200,
      });

      // Only the plugin entry: the Language Server refuses ManageSidecar for a plugin's sidecars
      assert.deepEqual(calls, [
        ['JetboxWriteState', { userConfig: { plugins: { '-1870732469773246571': { enabled: false } } } }],
      ]);
      assert.equal(currentStatus, 'SIDECAR_STATUS_STOPPED');
      assert.deepEqual(loadHangarConfig(cfgPath).manuallyStopped, [id]);

      calls.length = 0;
      getCount = 0;
      await manageChildSidecar(id, 'SIDECAR_ACTION_ENABLE', {
        hibernator: new HibernationManager(),
        rpcFn,
        configPath: cfgPath,
        pollMs: 1,
        maxWaitMs: 200,
      });

      assert.deepEqual(calls, [
        ['JetboxWriteState', { userConfig: { plugins: { '-1870732469773246571': { enabled: true } } } }],
      ]);
      assert.equal(currentStatus, 'SIDECAR_STATUS_RUNNING');
      assert.deepEqual(loadHangarConfig(cfgPath).manuallyStopped, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects sidecar ids that could escape sidecars/ before touching config or the Language Server', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-id-validation-test-'));
    try {
      const cfgPath = join(dir, 'hangar.json');
      for (const bad of ['..\\..\\evil', '../evil', '/evil', 'evil/', 'a//b', '.hidden', 'a/..']) {
        assert.throws(() => assertValidSidecarId(bad), /Invalid sidecarId/, bad);
      }
      for (const good of ['context-monitor', 'plugin/name', 'My.Sidecar_2']) {
        assert.doesNotThrow(() => assertValidSidecarId(good), good);
      }

      assert.throws(
        () => updateSidecarRule('..\\..\\evil', { workspaces: ['C:/x'] }, { configPath: cfgPath, sidecarsDir: dir }),
        /Invalid sidecarId/
      );
      const rpcCalls = [];
      await assert.rejects(
        manageChildSidecar('..\\evil', 'SIDECAR_ACTION_STOP', {
          rpcFn: async (...args) => rpcCalls.push(args), configPath: cfgPath,
        }),
        /Invalid sidecarId/
      );
      assert.equal(rpcCalls.length, 0);
      assert.equal(readJsonSafe(cfgPath, null), null, 'hangar.json is not written');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('HGR-AUD-04 & HGR-AUD-05: updateSidecarRule preserves plugin identity for single-root plugin sidecars and discoverInstalledPluginSidecars deduplicates Windows drive-letter casing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-single-root-rule-'));
    try {
      const cfgPath = join(dir, 'hangar.json');
      const pluginsDir = join(dir, 'plugins');
      const pDir = join(pluginsDir, 'single-root');
      mkdirSync(pDir, { recursive: true });
      writeFileSync(join(pDir, 'plugin.json'), JSON.stringify({ name: 'single-root' }), 'utf8');
      writeFileSync(join(pDir, 'sidecar.json'), JSON.stringify({ displayName: 'Single Root', hasWebUi: true }), 'utf8');

      saveHangarConfig(
        {
          version: 1,
          layout: { pinnedTopSidecarId: 'context-monitor', pinnedTopHeightPx: 185, splitViewEnabled: false },
          sidecars: {},
          plugins: { 'single-root': { dir: 'single-root', installedVersion: '1.0.0' } },
        },
        cfgPath
      );

      const rule = updateSidecarRule('single-root', { workspaces: ['*'] }, { configPath: cfgPath, sidecarsDir: join(dir, 'sidecars') });
      assert.equal(rule.source, 'plugin:single-root');
      assert.equal(rule.autoHibernate, false);

      const lowerDrivePath = pDir.replace(/^([A-Z]):/, (_, d) => `${d.toLowerCase()}:`);
      const upperDrivePluginsDir = pluginsDir.replace(/^([a-z]):/, (_, d) => `${d.toUpperCase()}:`);
      const enriched = enrichSidecarList(
        [],
        loadHangarConfig(cfgPath),
        {
          pluginsDir: upperDrivePluginsDir,
          pluginsRes: {
            plugins: [{ name: 'single-root-ls-alias', path: lowerDrivePath }],
          },
          sidecarsDir: join(dir, 'sidecars'),
        }
      );
      assert.equal(enriched.length, 1, 'must not duplicate plugin root when drive-letter casing differs');
      assert.equal(enriched[0].autoHibernate, false);
      assert.equal(enriched[0].autoHibernateLocked, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('SH-01: manageChildSidecar treats ManageSidecar(ENABLE) project name already exists as registered and restarts if still stopped', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-sh01-manage-'));
    try {
      const cfgPath = join(dir, 'hangar.json');
      const calls = [];
      let status = 'SIDECAR_STATUS_STOPPED';
      const res = await manageChildSidecar('context-monitor', 'SIDECAR_ACTION_ENABLE', {
        configPath: cfgPath,
        pluginsDir: join(dir, 'plugins'),
        rpcFn: async (method, payload) => {
          calls.push({ method, payload });
          if (method === 'ManageSidecar' && payload.action === 'SIDECAR_ACTION_ENABLE') {
            throw new Error('LanguageServerService/ManageSidecar failed: HTTP 500: grpc-status: 13: project name already exists');
          }
          if (method === 'GetSidecars') {
            return { sidecars: [{ sidecarId: 'context-monitor', status }] };
          }
          if (method === 'ManageSidecar' && payload.action === 'SIDECAR_ACTION_RESTART') {
            status = 'SIDECAR_STATUS_RUNNING';
            return {};
          }
          return {};
        },
      });
      assert.equal(res.ok, true);
      assert.equal(calls.some((c) => c.method === 'ManageSidecar' && c.payload.action === 'SIDECAR_ACTION_RESTART'), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed on corrupt hangar.json telemetry, provides read-only peekHangarConfig, and skips installId writes when opted out', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-telemetry-guards-'));
    const prevDnt = process.env.DO_NOT_TRACK;
    try {
      const corruptPath = join(dir, 'corrupt-hangar.json');
      writeFileSync(corruptPath, '{ "telemetry": false, ', 'utf8');
      const corruptCfg = loadHangarConfig(corruptPath);
      assert.equal(isHangarConfigUnparseable(corruptCfg), true);
      assert.equal(isTelemetryEnabled(corruptCfg, {}), false);
      assert.equal(isTelemetryEnabled(null, {}), false);
      assert.equal(isTelemetryEnabled('bad', {}), false);
      assert.equal(isTelemetryEnabled([], {}), false);
      assert.equal(isHangarConfigUnparseable({}), false);
      assert.equal(isHangarConfigUnparseable(null), false);

      const missingPath = join(dir, 'missing-hangar.json');
      assert.equal(peekHangarConfig(missingPath), null);
      assert.equal(existsSync(missingPath), false);
      assert.equal(peekHangarConfig(corruptPath), null);

      const arrayPath = join(dir, 'array-hangar.json');
      writeFileSync(arrayPath, '[1, 2, 3]', 'utf8');
      assert.equal(peekHangarConfig(arrayPath), null);

      const validPath = join(dir, 'valid-hangar.json');
      const validBody = JSON.stringify({ schemaVersion: 1, sidecars: { demo: { scope: 'global' } } });
      writeFileSync(validPath, validBody, 'utf8');
      assert.deepEqual(peekHangarConfig(validPath), { schemaVersion: 1, sidecars: { demo: { scope: 'global' } } });
      assert.equal(readFileSync(validPath, 'utf8'), validBody);

      const newCfgPath = join(dir, 'new-dnt-hangar.json');
      process.env.DO_NOT_TRACK = '1';
      const dntNewCfg = loadHangarConfig(newCfgPath);
      assert.equal(existsSync(newCfgPath), false);
      assert.equal(isTelemetryEnabled(dntNewCfg), false);
      assert.equal(isHangarConfigUnparseable(dntNewCfg), false);

      const existingNoIdPath = join(dir, 'existing-no-id.json');
      const rawNoId = JSON.stringify({ schemaVersion: 1 });
      writeFileSync(existingNoIdPath, rawNoId, 'utf8');
      loadHangarConfig(existingNoIdPath);
      assert.equal(readFileSync(existingNoIdPath, 'utf8'), rawNoId);

      delete process.env.DO_NOT_TRACK;
      loadHangarConfig(existingNoIdPath, { env: { DO_NOT_TRACK: '1' } });
      assert.equal(readFileSync(existingNoIdPath, 'utf8'), rawNoId);
      loadHangarConfig(existingNoIdPath, { env: { HANGAR_TELEMETRY: '0' } });
      assert.equal(readFileSync(existingNoIdPath, 'utf8'), rawNoId);

      const optOutPath = join(dir, 'opt-out.json');
      const rawOptOut = JSON.stringify({ schemaVersion: 1, telemetry: false });
      writeFileSync(optOutPath, rawOptOut, 'utf8');
      loadHangarConfig(optOutPath, { env: {} });
      assert.equal(readFileSync(optOutPath, 'utf8'), rawOptOut);

      loadHangarConfig(existingNoIdPath, { env: {} });
      const persisted = JSON.parse(readFileSync(existingNoIdPath, 'utf8'));
      assert.match(persisted.installId, /^[0-9a-f-]{36}$/i);
    } finally {
      if (prevDnt === undefined) {
        delete process.env.DO_NOT_TRACK;
      } else {
        process.env.DO_NOT_TRACK = prevDnt;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts tracked Hangar terminals and active Hangar-owned sidechats', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-counters-'));
    try {
      const missingTermStore = join(dir, 'missing-terminals.json');
      assert.equal(getTrackedHangarTerminalCount(missingTermStore), 0);

      const corruptTermStore = join(dir, 'corrupt-terminals.json');
      writeFileSync(corruptTermStore, '{ broken', 'utf8');
      assert.equal(getTrackedHangarTerminalCount(corruptTermStore), 0);

      const termStore = join(dir, 'hangar-terminals.json');
      writeFileSync(termStore, JSON.stringify({ terminals: { 't-1': 100, 't-2': 200 } }), 'utf8');
      assert.equal(getTrackedHangarTerminalCount(termStore), 2);
      loadPersistedHangarTerminalIds(termStore);
      markHangarTerminalId('t-3', Date.now(), termStore);
      assert.equal(getTrackedHangarTerminalCount(termStore), 3);

      const baseChats = getHangarSideChatCount();
      const chatId = '11111111-2222-4333-8444-555555555555';
      markHangarSideChatId(chatId);
      assert.equal(getHangarSideChatCount(), baseChats + 1);
      closeTerminalSideChatStreams({ cascadeId: chatId, markDeleted: true });
      assert.equal(getHangarSideChatCount(), baseChats);
    } finally {
      loadPersistedHangarTerminalIds(join(dir, 'empty-reset.json'));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2.39.0 layout.pinToToolbar & syncHangarToolbarPin delete show_in_toolbar when false and stay idempotent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-pin-toolbar-'));
    try {
      const cfgPath = join(dir, 'hangar.json');
      const scPath = join(dir, 'sidecar.json');
      const baseManifest = {
        command: 'node',
        args: ['launch.mjs'],
        display_name: 'Hangar',
        has_web_ui: true,
        ui_config: {
          display_name: 'Hangar',
          views: [{ entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE', path: '/', title: 'Hangar' }],
        },
      };
      writeJsonNoBom(scPath, baseManifest);
      const cleanRaw = readFileSync(scPath, 'utf8');

      assert.equal(loadHangarConfig(cfgPath).layout.pinToToolbar, false);
      assert.equal(syncHangarToolbarPin(scPath, false), false, 'clean manifest must not be rewritten when disabled');

      const layoutOn = updateHangarLayout({ pinToToolbar: 1 }, cfgPath, { sidecarsDir: join(dir, 'sidecars') });
      assert.equal(layoutOn.pinToToolbar, true);
      assert.equal(syncHangarToolbarPin(scPath, true), true);
      assert.equal(syncHangarToolbarPin(scPath, true), false, 'second sync with true must be a no-op');
      assert.equal(JSON.parse(readFileSync(scPath, 'utf8')).ui_config.views[0].show_in_toolbar, true);

      const layoutOff = updateHangarLayout({ pinToToolbar: false }, cfgPath, { sidecarsDir: join(dir, 'sidecars') });
      assert.equal(layoutOff.pinToToolbar, false);
      assert.equal(syncHangarToolbarPin(scPath, false), true);
      assert.equal(readFileSync(scPath, 'utf8'), cleanRaw, 'disabling pinToToolbar must delete show_in_toolbar cleanly');

      // 2.41.3: layout.hideFloatingComposer & syncHangarViewFlags + plugin-first resolveHangarManifestPaths
      assert.equal(loadHangarConfig(cfgPath).layout.hideFloatingComposer, false);
      assert.equal(syncHangarViewFlags(scPath, { pinToToolbar: false, hideFloatingComposer: false }), false);
      const hfcOn = updateHangarLayout({ hideFloatingComposer: 1 }, cfgPath, { sidecarsDir: join(dir, 'sidecars') });
      assert.equal(hfcOn.hideFloatingComposer, true);
      assert.equal(syncHangarViewFlags(scPath, { hideFloatingComposer: true }), true);
      assert.equal(syncHangarViewFlags(scPath, { hideFloatingComposer: true }), false);
      assert.equal(JSON.parse(readFileSync(scPath, 'utf8')).ui_config.views[0].hide_floating_composer, true);
      assert.equal(syncHangarViewFlags(scPath, { hideFloatingComposer: false }), true);
      assert.equal(readFileSync(scPath, 'utf8'), cleanRaw, 'disabling hideFloatingComposer must delete hide_floating_composer cleanly');

      const pluginScPath = join(dir, 'plugins', 'hangar', 'sidecars', 'hangar', 'sidecar.json');
      const standaloneScPath = join(dir, 'sidecars', 'hangar', 'sidecar.json');
      mkdirSync(join(dir, 'plugins', 'hangar', 'sidecars', 'hangar'), { recursive: true });
      mkdirSync(join(dir, 'sidecars', 'hangar'), { recursive: true });
      writeJsonNoBom(pluginScPath, baseManifest);
      writeJsonNoBom(standaloneScPath, baseManifest);
      const bothPaths = resolveHangarManifestPaths({
        sidecarsDir: join(dir, 'sidecars'),
        pluginsDir: join(dir, 'plugins'),
      });
      assert.deepEqual(bothPaths, [pluginScPath, standaloneScPath]);
      const isolatedOnly = resolveHangarManifestPaths({ sidecarsDir: join(dir, 'sidecars') });
      assert.deepEqual(isolatedOnly, [standaloneScPath], 'custom sidecarsDir must not read host GLOBAL_PLUGINS_DIR');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolveHangarManifestPaths & applyHangarLayoutUpdateRequest patch plugin sidecars/hangar/sidecar.json without dirtying root sidecar.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-multi-manifest-pin-'));
    try {
      const cfgPath = join(dir, 'hangar.json');
      const repoDir = join(dir, 'repo');
      const nestedDir = join(repoDir, 'sidecars', 'hangar');
      const pluginsDir = join(dir, 'plugins');
      const sidecarsDir = join(dir, 'sidecars');
      mkdirSync(nestedDir, { recursive: true });
      mkdirSync(pluginsDir, { recursive: true });
      mkdirSync(sidecarsDir, { recursive: true });

      const makeManifest = (args) => ({
        command: 'node',
        args,
        display_name: 'Hangar',
        has_web_ui: true,
        ui_config: {
          display_name: 'Hangar',
          views: [{ entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE', path: '/', title: 'Hangar' }],
        },
      });
      const rootManifestPath = join(repoDir, 'sidecar.json');
      const nestedManifestPath = join(nestedDir, 'sidecar.json');
      writeJsonNoBom(rootManifestPath, makeManifest(['launch.mjs']));
      writeJsonNoBom(nestedManifestPath, makeManifest(['../../launch.mjs']));
      const cleanRootRaw = readFileSync(rootManifestPath, 'utf8');
      const cleanNestedRaw = readFileSync(nestedManifestPath, 'utf8');

      const pluginLink = join(pluginsDir, 'hangar');
      symlinkSync(repoDir, pluginLink, process.platform === 'win32' ? 'junction' : 'dir');

      const expectedPluginManifest = join(pluginsDir, 'hangar', 'sidecars', 'hangar', 'sidecar.json');
      assert.deepEqual(
        resolveHangarManifestPaths({ sidecarsDir, pluginsDir }),
        [expectedPluginManifest]
      );

      applyHangarLayoutUpdateRequest(
        { pinToToolbar: true },
        null,
        { configPath: cfgPath, sidecarsDir, pluginsDir }
      );
      await new Promise((r) => setTimeout(r, 120));

      assert.equal(
        readJsonSafe(nestedManifestPath, {}).ui_config.views[0].show_in_toolbar,
        true
      );
      assert.equal(
        readFileSync(rootManifestPath, 'utf8'),
        cleanRootRaw,
        'root sidecar.json must remain untouched'
      );

      applyHangarLayoutUpdateRequest(
        { pinToToolbar: false },
        null,
        { configPath: cfgPath, sidecarsDir, pluginsDir }
      );
      await new Promise((r) => setTimeout(r, 120));

      assert.equal(
        readFileSync(nestedManifestPath, 'utf8'),
        cleanNestedRaw,
        'disabling pinToToolbar must restore clean nested sidecar.json byte-for-byte'
      );
      assert.equal(
        readFileSync(rootManifestPath, 'utf8'),
        cleanRootRaw,
        'root sidecar.json must remain untouched after unpinning'
      );

      symlinkSync(nestedDir, join(sidecarsDir, 'hangar'), process.platform === 'win32' ? 'junction' : 'dir');
      assert.deepEqual(
        resolveHangarManifestPaths({ sidecarsDir, pluginsDir }),
        [expectedPluginManifest],
        'duplicate symlink/junction to the same manifest must be deduplicated by realpath'
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolveHangarManifestPaths isolates custom sidecarsDir from host GLOBAL_PLUGINS_DIR when pluginsDir is omitted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-manifest-sandbox-'));
    try {
      const sidecarsDir = join(dir, 'sidecars');
      const standaloneDir = join(sidecarsDir, 'hangar');
      mkdirSync(standaloneDir, { recursive: true });
      const standaloneManifest = join(standaloneDir, 'sidecar.json');
      writeJsonNoBom(standaloneManifest, {
        command: 'node',
        args: ['launch.mjs'],
        display_name: 'Hangar',
        has_web_ui: true,
        ui_config: {
          display_name: 'Hangar',
          views: [{ entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE', path: '/', title: 'Hangar' }],
        },
      });

      assert.deepEqual(
        resolveHangarManifestPaths({ sidecarsDir }),
        [standaloneManifest]
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
