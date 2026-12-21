import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  CONTEXT_MONITOR_PLUGIN_SIDECAR_ID,
  CONTEXT_MONITOR_SIDECAR_ID,
  CONTEXT_MONITOR_SIDECAR_IDS,
  DEFAULT_HANGAR_CONFIG,
  isContextMonitorSidecarId,
} from '../lib/constants.mjs';
import { loadHangarConfig, updateSidecarRule } from '../lib/config-store.mjs';
import { uninstallSidecar } from '../lib/package-installer.mjs';
import { enrichSidecarList } from '../lib/state-orchestrator.mjs';

const UI_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'ui');

function loadUiModules(files = ['core.js', 'components/tab-bar.js', 'components/layout-controller.js']) {
  const storage = new Map();
  const sessionStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(String(k), String(v)),
    removeItem: (k) => storage.delete(String(k)),
  };
  const window = { addEventListener() {}, innerHeight: 800, sessionStorage };
  const document = { createElement: () => ({}) };
  const ctx = vm.createContext({ window, document, sessionStorage, URL });
  for (const rel of files) {
    vm.runInContext(readFileSync(join(UI_DIR, rel), 'utf8'), ctx, { filename: rel });
  }
  return { ns: window.Hangar, sessionStorage, storage };
}

describe('Context Monitor plugin-scoped sidecar support in Hangar', () => {
  it('recognizes both standalone and plugin-scoped Context Monitor sidecar IDs', () => {
    assert.deepEqual(CONTEXT_MONITOR_SIDECAR_IDS, [
      'context-monitor',
      'context-monitor/context-monitor',
    ]);
    assert.equal(isContextMonitorSidecarId('context-monitor'), true);
    assert.equal(isContextMonitorSidecarId('context-monitor/context-monitor'), true);
    assert.equal(isContextMonitorSidecarId('  context-monitor/context-monitor  '), true);
    assert.equal(isContextMonitorSidecarId('other/context-monitor'), false);
    assert.equal(isContextMonitorSidecarId('context-monitor-v2'), false);
    assert.equal(isContextMonitorSidecarId(''), false);
  });

  it('enrichSidecarList pins, orders, and globals plugin-only context-monitor/context-monitor under default layout', () => {
    const config = {
      ...DEFAULT_HANGAR_CONFIG,
      layout: {
        ...DEFAULT_HANGAR_CONFIG.layout,
        splitViewEnabled: true,
        pinnedTopSidecarId: 'context-monitor',
        topSplitTabIds: ['context-monitor'],
      },
      sidecars: {},
    };
    const enriched = enrichSidecarList(
      [
        {
          sidecarId: 'alpha-tool',
          status: 'SIDECAR_STATUS_RUNNING',
          baseUrl: 'http://127.0.0.1:52001',
          config: { displayName: 'Alpha Tool', hasWebUi: true },
        },
        {
          sidecarId: 'context-monitor/context-monitor',
          status: 'SIDECAR_STATUS_RUNNING',
          baseUrl: 'http://127.0.0.1:52320',
          config: { displayName: 'Context Monitor', hasWebUi: true },
        },
      ],
      config,
      { activeWorkspacePath: '/repo/demo', sidecarsDir: '', packagesDir: '', pluginsDir: '' }
    );

    assert.equal(enriched[0].sidecarId, 'context-monitor/context-monitor');
    assert.equal(enriched[0].scope, 'global');
    assert.deepEqual(enriched[0].workspaces, ['*']);
    assert.equal(enriched[0].order, 1);
    assert.equal(enriched[0].isPinnedTop, true);
    assert.equal(enriched[0].isOpenInWorkspace, true);
    assert.equal(enriched[0].source, 'plugin:context-monitor');
    assert.equal(enriched[0].autoHibernateLocked, true);
  });

  it('enrichSidecarList inherits legacy workspace/order rules without leaking stale standalone metadata', () => {
    const config = {
      ...DEFAULT_HANGAR_CONFIG,
      layout: {
        ...DEFAULT_HANGAR_CONFIG.layout,
        closedTabIds: ['context-monitor'],
      },
      sidecars: {
        'context-monitor': {
          scope: 'project',
          workspaces: ['/repo/demo'],
          savedGlobs: ['/repo/*'],
          order: 5,
          installedVersion: '1.8.0',
          source: 'local',
        },
      },
    };
    const enriched = enrichSidecarList(
      [
        {
          sidecarId: 'context-monitor/context-monitor',
          status: 'SIDECAR_STATUS_RUNNING',
          baseUrl: 'http://127.0.0.1:52320',
          config: { displayName: 'Context Monitor', hasWebUi: true },
        },
      ],
      config,
      { activeWorkspacePath: '/repo/demo', sidecarsDir: '', packagesDir: '', pluginsDir: '' }
    );

    assert.equal(enriched[0].scope, 'project');
    assert.deepEqual(enriched[0].workspaces, ['/repo/demo']);
    assert.deepEqual(enriched[0].savedGlobs, ['/repo/*']);
    assert.equal(enriched[0].order, 5);
    assert.equal(enriched[0].source, 'plugin:context-monitor');
    assert.equal(enriched[0].installedVersion, '1.0.0');
    assert.equal(enriched[0].isOpenInWorkspace, false);
  });

  it('enrichSidecarList keeps standalone context-monitor pinned when both standalone and plugin coexist', () => {
    const config = {
      ...DEFAULT_HANGAR_CONFIG,
      layout: {
        ...DEFAULT_HANGAR_CONFIG.layout,
        splitViewEnabled: true,
        pinnedTopSidecarId: 'context-monitor',
      },
      sidecars: {},
    };
    const enriched = enrichSidecarList(
      [
        {
          sidecarId: 'context-monitor',
          status: 'SIDECAR_STATUS_RUNNING',
          baseUrl: 'http://127.0.0.1:52320',
          config: { displayName: 'Context Monitor (Legacy)', hasWebUi: true },
        },
        {
          sidecarId: 'context-monitor/context-monitor',
          status: 'SIDECAR_STATUS_RUNNING',
          baseUrl: 'http://127.0.0.1:52321',
          config: { displayName: 'Context Monitor', hasWebUi: true },
        },
      ],
      config,
      { activeWorkspacePath: '/repo/demo', sidecarsDir: '', packagesDir: '', pluginsDir: '' }
    );

    const legacy = enriched.find((s) => s.sidecarId === 'context-monitor');
    const plugin = enriched.find((s) => s.sidecarId === 'context-monitor/context-monitor');
    assert.equal(legacy.isPinnedTop, true);
    assert.equal(plugin.isPinnedTop, false);
    assert.equal(legacy.order, 1);
    assert.equal(plugin.order, 1);
    assert.equal(plugin.scope, 'global');
  });

  it('partitionSplitTabs aliases legacy context-monitor layout fields when only the plugin sidecar is present', () => {
    const { ns } = loadUiModules(['core.js', 'components/tab-bar.js']);
    const sidecars = [
      { sidecarId: 'other-tool', displayName: 'Other', matchesWorkspace: true },
      { sidecarId: 'context-monitor/context-monitor', displayName: 'Context Monitor', matchesWorkspace: true },
    ];
    const layout = {
      splitViewEnabled: true,
      pinnedTopSidecarId: 'context-monitor',
      topSplitTabIds: ['context-monitor'],
      tabOrder: ['context-monitor', 'other-tool'],
      pinnedTabIds: ['context-monitor'],
      extensionsDisplayMode: 'button',
      terminalDisplayMode: 'button',
    };

    const res = ns.partitionSplitTabs(sidecars, layout, []);
    assert.deepEqual(Array.from(res.topTabs, (t) => t.sidecarId), ['context-monitor/context-monitor']);
    assert.deepEqual(Array.from(res.bottomTabs, (t) => t.sidecarId), ['other-tool']);
    assert.equal(res.activeTopId, 'context-monitor/context-monitor');
    assert.equal(res.activeSingleId, 'context-monitor/context-monitor');
    assert.equal(res.topTabs[0].isPinned, true);
  });

  it('partitionSplitTabs does not alias when standalone context-monitor is also present', () => {
    const { ns } = loadUiModules(['core.js', 'components/tab-bar.js']);
    const sidecars = [
      { sidecarId: 'context-monitor', displayName: 'Legacy CM', matchesWorkspace: true },
      { sidecarId: 'context-monitor/context-monitor', displayName: 'Plugin CM', matchesWorkspace: true },
    ];
    const layout = {
      splitViewEnabled: true,
      pinnedTopSidecarId: 'context-monitor',
      topSplitTabIds: ['context-monitor'],
      extensionsDisplayMode: 'button',
      terminalDisplayMode: 'button',
    };

    const res = ns.partitionSplitTabs(sidecars, layout, []);
    assert.deepEqual(Array.from(res.topTabs, (t) => t.sidecarId), ['context-monitor']);
    assert.deepEqual(Array.from(res.bottomTabs, (t) => t.sidecarId), ['context-monitor/context-monitor']);
    assert.equal(res.activeTopId, 'context-monitor');
  });

  it('layout-controller normalizes migrated context-monitor IDs and lets users unpin cleanly', async () => {
    const { ns, sessionStorage } = loadUiModules();
    const savedPatches = [];
    ns.apiCall = async (_path, payload) => {
      savedPatches.push(payload);
      return {};
    };
    const state = {
      activeWorkspace: { workspacePath: '/repo/demo', conversationId: 'conv-1' },
      sidecars: [
        { sidecarId: 'context-monitor/context-monitor', displayName: 'Context Monitor', matchesWorkspace: true, scope: 'global' },
        { sidecarId: 'other-tool', displayName: 'Other', matchesWorkspace: true, scope: 'project' },
      ],
      terminals: [],
      layout: {},
    };
    const ctrl = ns.createLayoutController({
      state,
      els: {},
      hangarConversationId: 'conv-1',
      bumpLayoutSeq: () => 1,
      getRenderedLists: () => ({ singleIds: [], topIds: [], bottomIds: [] }),
      renderAll: () => {},
      refreshHangarState: async () => {},
    });

    // 1. Fresh workspace inherits WS_LAYOUT_DEFAULTS and normalizes default Context Monitor pin/split IDs
    const freshApplied = ctrl.applyWorkspaceLayout({}, '/repo/new-project');
    assert.equal(freshApplied.pinnedTopSidecarId, 'context-monitor/context-monitor');
    assert.deepEqual(Array.from(freshApplied.topSplitTabIds), ['context-monitor/context-monitor']);

    // 2. Saved workspace layout migrates legacy 'context-monitor' across all tab lists
    const applied = ctrl.applyWorkspaceLayout(
      {
        workspaceLayouts: {
          '/repo/demo': {
            pinnedTopSidecarId: 'context-monitor',
            topSplitTabIds: ['context-monitor'],
            pinnedTabIds: ['context-monitor'],
            tabOrder: ['context-monitor', 'other-tool'],
          },
        },
      },
      '/repo/demo'
    );
    state.layout = applied;
    assert.equal(applied.pinnedTopSidecarId, 'context-monitor/context-monitor');
    assert.deepEqual(Array.from(applied.topSplitTabIds), ['context-monitor/context-monitor']);
    assert.deepEqual(Array.from(applied.pinnedTabIds), ['context-monitor/context-monitor']);
    assert.deepEqual(Array.from(applied.tabOrder), ['context-monitor/context-monitor', 'other-tool']);

    // Stale sessionStorage entry from before plugin migration resolves to plugin sidecar ID
    sessionStorage.setItem('hangar.activeTabId:/repo/demo', 'context-monitor');
    const resolved = ctrl.withWindowActiveTab(applied, '/repo/demo');
    assert.equal(resolved.pinnedTopSidecarId, 'context-monitor/context-monitor');

    // Unpinning the migrated tab removes it cleanly instead of duplicating, and persists normalized workspaceLayouts
    await ctrl.handleTabContextAction({
      action: 'toggle-pin',
      sidecarId: 'context-monitor/context-monitor',
    });
    assert.deepEqual(Array.from(state.layout.pinnedTabIds), []);
    assert.equal(savedPatches.length > 0, true);
    const savedWs = savedPatches[0].workspaceLayouts['/repo/demo'];
    assert.equal(savedWs.pinnedTopSidecarId, CONTEXT_MONITOR_PLUGIN_SIDECAR_ID);
    assert.deepEqual(Array.from(savedWs.topSplitTabIds), [CONTEXT_MONITOR_PLUGIN_SIDECAR_ID]);
    assert.deepEqual(Array.from(savedWs.tabOrder), [CONTEXT_MONITOR_PLUGIN_SIDECAR_ID, 'other-tool']);

    // Cross-ID pinned + closed conflict does not close tab on unpin
    state.layout = ctrl.applyWorkspaceLayout(
      {
        workspaceLayouts: {
          '/repo/demo': {
            pinnedTabIds: [CONTEXT_MONITOR_PLUGIN_SIDECAR_ID],
            closedTabIds: [CONTEXT_MONITOR_SIDECAR_ID],
          },
        },
      },
      '/repo/demo'
    );
    assert.deepEqual(Array.from(state.layout.closedTabIds), []);
    await ctrl.handleTabContextAction({
      action: 'toggle-pin',
      sidecarId: CONTEXT_MONITOR_PLUGIN_SIDECAR_ID,
    });
    assert.deepEqual(Array.from(state.layout.pinnedTabIds), []);
    assert.deepEqual(Array.from(state.layout.closedTabIds), []);

    // Un-normalized pinnedTabIds during poll race still unpins and blocks close
    state.layout.pinnedTabIds = [CONTEXT_MONITOR_SIDECAR_ID];
    state.layout.closedTabIds = [];
    await ctrl.handleTabContextAction({
      action: 'close',
      targetIds: [CONTEXT_MONITOR_PLUGIN_SIDECAR_ID],
    });
    assert.deepEqual(Array.from(state.layout.closedTabIds), []);
    await ctrl.handleTabContextAction({
      action: 'toggle-pin',
      sidecarId: CONTEXT_MONITOR_PLUGIN_SIDECAR_ID,
    });
    assert.deepEqual(Array.from(state.layout.pinnedTabIds), []);

    // isSidecarOpenInLayout respects legacy alias and withWindowActiveTab validates against incoming targetLayout
    const cmSc = state.sidecars[0];
    assert.equal(
      ns.isSidecarOpenInLayout(cmSc, { closedTabIds: [CONTEXT_MONITOR_SIDECAR_ID] }, state.sidecars),
      false
    );
    state.layout = { closedTabIds: [] }; // stale boot layout
    const incomingClosedLayout = ctrl.applyWorkspaceLayout(
      {
        workspaceLayouts: {
          '/repo/demo': {
            pinnedTopSidecarId: 'other-tool',
            closedTabIds: [CONTEXT_MONITOR_SIDECAR_ID],
          },
        },
      },
      '/repo/demo'
    );
    sessionStorage.setItem('hangar.activeTabId:/repo/demo', CONTEXT_MONITOR_SIDECAR_ID);
    const bootRes = ctrl.withWindowActiveTab(incomingClosedLayout, '/repo/demo');
    assert.equal(bootRes.pinnedTopSidecarId, 'other-tool');
    // rememberWindowActiveTab normalizes legacy 'context-monitor' before persisting
    state.layout = { closedTabIds: [] };
    ctrl.rememberWindowActiveTab(CONTEXT_MONITOR_SIDECAR_ID, '/repo/demo');
    assert.equal(sessionStorage.getItem('hangar.activeTabId:/repo/demo'), CONTEXT_MONITOR_PLUGIN_SIDECAR_ID);
  });

  it('updateSidecarRule inherits savedGlobs and order from legacy context-monitor when editing plugin rule', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-cm-rule-'));
    try {
      const cfgPath = join(dir, 'hangar.json');
      const sidecarsDir = join(dir, 'sidecars');
      mkdirSync(sidecarsDir, { recursive: true });
      writeFileSync(
        cfgPath,
        JSON.stringify({
          schemaVersion: 1,
          sidecars: {
            [CONTEXT_MONITOR_SIDECAR_ID]: {
              scope: 'global',
              workspaces: ['*'],
              savedGlobs: ['*backend*', '*api*'],
              order: 1,
              source: 'local',
            },
            'tool-a': { scope: 'project', workspaces: [], order: 2 },
            'tool-b': { scope: 'project', workspaces: [], order: 3 },
          },
          plugins: {},
          layout: {},
        }),
        'utf8'
      );

      const rule = updateSidecarRule(
        CONTEXT_MONITOR_PLUGIN_SIDECAR_ID,
        { scope: 'project', restoreSavedGlobs: true },
        { configPath: cfgPath, sidecarsDir }
      );
      assert.equal(rule.scope, 'project');
      assert.deepEqual(rule.workspaces, ['*backend*', '*api*']);
      assert.deepEqual(rule.savedGlobs, ['*backend*', '*api*']);
      assert.equal(rule.order, 1);
      assert.equal(rule.source, 'plugin:context-monitor');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uninstallSidecar removes coexisting legacy standalone context-monitor without harming plugin package and migrates layout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hangar-cm-uninstall-'));
    try {
      const packagesDir = join(dir, 'packages');
      const sidecarsDir = join(dir, 'sidecars');
      const pluginsDir = join(dir, 'plugins');
      const cfgPath = join(dir, 'hangar.json');
      const agyCfgPath = join(dir, 'config.json');
      const legacyTarget = join(dir, 'legacy-src');
      const pluginPkg = join(packagesDir, 'context-monitor@1.10.0');
      const standalonePkg = join(packagesDir, 'context-monitor@1.9.0');
      mkdirSync(legacyTarget, { recursive: true });
      mkdirSync(sidecarsDir, { recursive: true });
      mkdirSync(join(pluginsDir, 'context-monitor'), { recursive: true });
      mkdirSync(pluginPkg, { recursive: true });
      mkdirSync(standalonePkg, { recursive: true });
      writeFileSync(join(pluginPkg, 'plugin.json'), JSON.stringify({ name: 'context-monitor' }), 'utf8');
      writeFileSync(join(standalonePkg, 'sidecar.json'), JSON.stringify({ command: 'node' }), 'utf8');
      symlinkSync(
        legacyTarget,
        join(sidecarsDir, CONTEXT_MONITOR_SIDECAR_ID),
        process.platform === 'win32' ? 'junction' : 'dir'
      );
      writeFileSync(
        cfgPath,
        JSON.stringify({
          schemaVersion: 1,
          sidecars: {
            [CONTEXT_MONITOR_SIDECAR_ID]: { scope: 'global', workspaces: ['*'], source: 'local' },
          },
          plugins: {
            [CONTEXT_MONITOR_SIDECAR_ID]: { dir: 'context-monitor', installedVersion: '1.10.0' },
          },
          layout: {
            pinnedTopSidecarId: CONTEXT_MONITOR_SIDECAR_ID,
            topSplitTabIds: [CONTEXT_MONITOR_SIDECAR_ID],
            pinnedTabIds: [CONTEXT_MONITOR_SIDECAR_ID],
            closedTabIds: [CONTEXT_MONITOR_SIDECAR_ID],
            tabOrder: [CONTEXT_MONITOR_SIDECAR_ID, 'other'],
          },
        }),
        'utf8'
      );

      await uninstallSidecar({
        sidecarId: CONTEXT_MONITOR_SIDECAR_ID,
        packagesDir,
        sidecarsDir,
        pluginsDir,
        configPath: cfgPath,
        agyConfigPath: agyCfgPath,
        rpcFn: async () => ({}),
      });

      assert.equal(existsSync(join(sidecarsDir, CONTEXT_MONITOR_SIDECAR_ID)), false);
      assert.equal(existsSync(join(pluginPkg, 'plugin.json')), true, 'must preserve plugin package dir');
      assert.equal(existsSync(standalonePkg), false, 'must remove standalone package dir');
      const after = loadHangarConfig(cfgPath);
      assert.equal(after.layout.pinnedTopSidecarId, CONTEXT_MONITOR_PLUGIN_SIDECAR_ID);
      assert.deepEqual(after.layout.topSplitTabIds, [CONTEXT_MONITOR_PLUGIN_SIDECAR_ID]);
      assert.deepEqual(after.layout.pinnedTabIds, [CONTEXT_MONITOR_PLUGIN_SIDECAR_ID]);
      assert.deepEqual(after.layout.closedTabIds, []);
      assert.deepEqual(after.layout.tabOrder, [CONTEXT_MONITOR_PLUGIN_SIDECAR_ID, 'other']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
