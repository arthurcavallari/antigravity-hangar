import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';
import { buildAgyUiJs } from 'antigravity-sidecar-kit';
import { checkCommandExists, inspectInstalledPluginHealth, isAuthorizedSidecarRequest } from '../lib/plugin-diagnostics.mjs';
import { checkJetboxAuth } from '../lib/jetbox-proxy.mjs';
import { fetchHangarState, isBuiltinSidecarEntry, manageChildSidecar } from '../lib/state-orchestrator.mjs';

const UI_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'ui');

describe('Hangar navigate messages, popped terminal focus, and plugin diagnostics', () => {
  it('handleHangarNavigateMessage accepts composite IDs, avoids toggling open storeView closed, and popped terminal rename targets focusedTerminalId (HUB-06, HUB-07, HUB-09, XREPO-04)', () => {
    let extBtnClicks = 0;
    let scrolledCard = null;
    const window = { location: { origin: 'http://127.0.0.1:51000' }, addEventListener() {} };
    const cardSel = '.agy-card[data-sidecar-id="android-cli-plugin/device-hub"]';
    const cards = { [cardSel]: { scrollIntoView: () => (scrolledCard = 'android-cli-plugin/device-hub') } };
    const storeView = { classList: { contains: () => false } };
    const document = {
      getElementById: (id) => {
        if (id === 'store-view') return storeView;
        if (id === 'extensions-toggle-btn') return { click: () => (extBtnClicks += 1), classList: { contains: () => false } };
        return null;
      },
      querySelector: (sel) => cards[sel] || null,
    };
    const ctx = vm.createContext({ window, document, URL });
    for (const rel of ['core.js', 'components/tab-bar.js']) {
      vm.runInContext(readFileSync(join(UI_DIR, rel), 'utf8'), ctx, { filename: rel });
    }
    const ns = window.Hangar;
    const handled = ns.handleHangarNavigateMessage({
      origin: 'http://127.0.0.1:51000',
      data: { type: 'hangar-navigate', sidecarId: 'android-cli-plugin/device-hub', targetTab: 'sidecars' },
    });
    assert.equal(handled, true);
    assert.equal(extBtnClicks, 0);
    assert.equal(scrolledCard, 'android-cli-plugin/device-hub');
    assert.equal(
      ns.handleHangarNavigateMessage({ origin: '', data: { type: 'hangar-navigate', sidecarId: 'android-cli-plugin/device-hub' } }),
      false
    );
    assert.equal(
      ns.handleHangarNavigateMessage({ origin: 'http://127.0.0.1:51000', source: null, data: { type: 'hangar-navigate', sidecarId: 'android-cli-plugin/device-hub' } }),
      false
    );

    ns.getPoppedTerminalIds = () => new Set(['term-root']);
    ns.readTabGroups = () => [{ groupId: 'g1', paneIds: ['term-root', 'term-split-2'], focusedPaneId: 'term-split-2' }];
    ns.getActiveGroupId = () => 'g1';
    ns.readCustomTermTitles = () => ({ 'term-split-2': 'Focused Split Title' });
    const part = ns.partitionSplitTabs([], {}, [{ terminalId: 'term-root', title: 'pwsh' }, { terminalId: 'term-split-2', title: 'pwsh' }]);
    const poppedTab = part.workspaceTabs.find((t) => t.sidecarId === 'terminal__term-root');
    assert.ok(poppedTab);
    assert.equal(poppedTab.focusedTerminalId, 'term-split-2');
    assert.equal(poppedTab.displayName, 'Focused Split Title');

    const tmp = mkdtempSync(join(tmpdir(), 'hangar-diag-meta-'));
    try {
      const pDir = join(tmp, 'ext-plugin');
      mkdirSync(join(pDir, 'bin'), { recursive: true });
      writeFileSync(join(pDir, 'bin', 'runner.mjs'), '// runner', 'utf8');
      writeFileSync(join(pDir, '.mcp.json'), JSON.stringify({
        $schema: 'https://modelcontextprotocol.io/schema.json', version: '1.0',
        localRunner: { command: '${extensionPath}${/}bin/runner.mjs', args: ['--ws', '${workspaceFolder}'] },
      }), 'utf8');
      const health = inspectInstalledPluginHealth(tmp, {});
      assert.equal(health.length, 1);
      assert.equal(health[0].healthy, true);
      assert.equal(health[0].mcpServers[0].key, 'localRunner');
      assert.equal(health[0].mcpServers[0].commandExists, true);
      assert.deepEqual(health[0].mcpServers[0].missingEnvVars, []);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('HGR-AUD-01: enforces isAuthorizedSidecarRequest on /api/plugins/diagnostics, attaches diagnostics in /api/state, and sends X-Sidecar-Token in apiCall', async () => {
    const serverSrc = readFileSync(join(UI_DIR, '..', 'server.mjs'), 'utf8');
    assert.match(serverSrc, /isAuthorizedSidecarRequest/);
    const prevToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
    process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = 'diag-secret-token-777';
    try {
      assert.equal(isAuthorizedSidecarRequest({ headers: { origin: 'https://evil.example', 'x-sidecar-token': 'diag-secret-token-777' } }), false);
      assert.equal(isAuthorizedSidecarRequest({ headers: { origin: 'http://127.0.0.1:51000' } }), false);
      assert.equal(isAuthorizedSidecarRequest({ headers: { origin: 'http://127.0.0.1:51000', 'x-sidecar-token': 'wrong' } }), false);
      assert.equal(isAuthorizedSidecarRequest({ headers: { origin: 'http://127.0.0.1:51000', 'x-sidecar-token': 'diag-secret-token-777' } }), true);
      assert.equal(isAuthorizedSidecarRequest({ headers: { origin: 'http://127.0.0.1:51000', 'X-Sidecar-Token': ['diag-secret-token-777'] } }), true);
      assert.equal(isAuthorizedSidecarRequest({ query: { token: 'diag-secret-token-777' } }), true);
    } finally {
      if (prevToken === undefined) delete process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
      else process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = prevToken;
    }

    const tmp = mkdtempSync(join(tmpdir(), 'hangar-diag-state-'));
    try {
      const pluginsDir = join(tmp, 'plugins');
      const pDir = join(pluginsDir, 'broken-plugin');
      mkdirSync(pDir, { recursive: true });
      writeFileSync(join(pDir, 'plugin.json'), JSON.stringify({ name: 'broken-plugin' }), 'utf8');
      writeFileSync(join(pDir, 'mcp_config.json'), JSON.stringify({
        mcpServers: { 'missing-cli': { command: 'definitely-not-installed-binary-xyz', env: { REQUIRED_TOKEN: '${REQUIRED_TOKEN}' } } },
      }), 'utf8');
      const state = await fetchHangarState({
        configPath: join(tmp, 'hangar.json'), sidecarsDir: join(tmp, 'sidecars'), pluginsDir,
        rpcFn: async (method) => (method === 'GetAllPlugins' ? { plugins: [{ name: 'broken-plugin', path: pDir }] } : { sidecars: [], trajectorySummaries: {} }),
      });
      assert.equal(state.plugins.length, 1);
      assert.equal(state.plugins[0].diagnostics?.healthy, false);
      assert.equal(state.pluginDiagnostics.length, 1);

      let fetchHeaders = null;
      const win = {
        location: { search: '?token=url-tok-42', origin: 'http://127.0.0.1:51000' },
        fetch: async (_url, init) => {
          fetchHeaders = init.headers;
          return { ok: true, json: async () => ({ ok: true }) };
        },
        addEventListener() {},
      };
      const vmCtx = vm.createContext({ window: win, document: {}, URL, URLSearchParams });
      vm.runInContext(readFileSync(join(UI_DIR, 'core.js'), 'utf8'), vmCtx, { filename: 'core.js' });
      await win.Hangar.apiCall('/api/state', {});
      assert.equal(fetchHeaders['X-Sidecar-Token'], 'url-tok-42');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('HGR-AUD-02: handleHangarNavigateMessage activates .agy-tab via click listener when #store-view is hidden and highlights target card', () => {
    let selectedTopTab = '';
    let scrolledId = '';
    const cardClasses = new Set();
    const storeClasses = new Set(['hidden']);
    const targetCard = {
      dataset: { pluginDir: 'science-dir', pluginId: 'science', sidecarId: 'science/viewer' },
      classList: { add: (c) => cardClasses.add(c), remove: (c) => cardClasses.delete(c), contains: (c) => cardClasses.has(c) },
      scrollIntoView: () => {
        scrolledId = 'science/viewer';
      },
    };
    const window = { location: { origin: 'http://127.0.0.1:51000' }, addEventListener() {} };
    const makeEl = (tag) => {
      const classes = new Set();
      const listeners = new Map();
      const children = [];
      const el = {
        tagName: tag.toUpperCase(), type: '', className: '', dataset: {}, style: {}, children,
        append: (...nodes) => children.push(...nodes),
        appendChild: (n) => {
          children.push(n);
          return n;
        },
        insertBefore: (n) => {
          if (!children.includes(n)) children.push(n);
          return n;
        },
        remove: () => {}, scrollIntoView: () => {}, setAttribute() {},
        addEventListener: (ev, fn) => {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
        },
        click: () => {
          for (const fn of listeners.get('click') || []) fn({ detail: 0, stopPropagation() {}, preventDefault() {}, target: el });
        },
        querySelector: () => makeEl('span'),
        classList: {
          add: (...cs) => cs.forEach((c) => classes.add(c)),
          remove: (...cs) => cs.forEach((c) => classes.delete(c)),
          toggle: (c, force) => (force ? classes.add(c) : classes.delete(c)),
          contains: (c) => classes.has(c),
        },
      };
      return el;
    };
    let extTabBtn = null;
    const document = {
      createElement: (tag) => makeEl(tag),
      getElementById: (id) => (id === 'store-view' ? { classList: { contains: (c) => storeClasses.has(c), remove: (c) => storeClasses.delete(c) } } : null),
      querySelector: (sel) => {
        if (sel === '.agy-tab[data-sidecar-id="__extensions__"]') return extTabBtn;
        if (sel.includes('science/viewer') || sel.includes('science')) return storeClasses.has('hidden') ? null : targetCard;
        return null;
      },
      querySelectorAll: () => [],
    };
    const ctx = vm.createContext({ window: Object.assign(window, { document }), document, URL, URLSearchParams, CSS: { escape: (s) => s } });
    vm.runInContext(buildAgyUiJs('all'), ctx, { filename: 'ui.js' });
    for (const rel of ['core.js', 'components/tab-bar.js', 'components/plugin-panes.js']) {
      vm.runInContext(readFileSync(join(UI_DIR, rel), 'utf8'), ctx, { filename: rel });
    }
    const ns = window.Hangar;
    const stripEl = makeEl('div');
    stripEl.querySelector = () => null;
    stripEl.querySelectorAll = (sel) => (sel === '.agy-tab[data-sidecar-id]' ? stripEl.children.filter((c) => c.dataset?.sidecarId) : []);
    ns.renderTabBar({
      tabStripEl: stripEl, sidecars: [], terminals: [], layout: { pinnedTopSidecarId: 'context-monitor', splitViewEnabled: false },
      onSelectTopSplitTab: (id) => {
        selectedTopTab = id;
        if (id === '__extensions__') storeClasses.delete('hidden');
      },
    });
    extTabBtn = stripEl.children.find((c) => c.dataset?.sidecarId === '__extensions__');
    assert.ok(extTabBtn);
    const handled = ns.handleHangarNavigateMessage({
      origin: 'http://127.0.0.1:52320',
      data: { type: 'hangar-navigate', tab: 'plugins', pluginId: 'science', targetId: 'science/viewer' },
    });
    assert.equal(handled, true);
    assert.equal(selectedTopTab, '__extensions__');
    assert.equal(storeClasses.has('hidden'), false);
    assert.equal(scrolledId, 'science/viewer');
    assert.equal(cardClasses.has('agy-card-highlight'), true);
  });

  it('HGR-AUD-06: plugin-diagnostics handles ${VAR:-default} fallbacks, empty env keys, multi-token commands, and nested hooks.hooks groups', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hangar-diag-edge-'));
    try {
      const pDir = join(tmp, 'edge-plugin');
      mkdirSync(join(pDir, 'bin'), { recursive: true });
      const ext = process.platform === 'win32' ? '.cmd' : '';
      writeFileSync(join(pDir, 'bin', `my-runner${ext}`), 'echo ok', 'utf8');
      writeFileSync(join(pDir, 'mcp_config.json'), JSON.stringify({
        mcpServers: {
          'edge-srv': {
            command: '"${PLUGIN_ROOT}/bin/my-runner" --stdio',
            args: ['--region', '${AWS_REGION:-us-east-1}', '--empty-default', '${EMPTY_DEF:-}'],
            env: { EMPTY_REQUIRED_SECRET: '', SET_SECRET: 'configured-value' },
          },
        },
      }), 'utf8');
      writeFileSync(join(pDir, 'hooks.json'), JSON.stringify({
        hooks: { 'security-group': { PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: 'node ./guard.mjs' }] }] } },
      }), 'utf8');
      assert.equal(checkCommandExists('node --version', {}, pDir), true);
      const res = inspectInstalledPluginHealth(tmp, {});
      assert.equal(res.length, 1);
      const srv = res[0].mcpServers[0];
      assert.equal(srv.commandExists, true);
      assert.equal(srv.missingEnvVars.includes('AWS_REGION'), false);
      assert.equal(srv.missingEnvVars.includes('EMPTY_DEF'), true);
      assert.equal(srv.missingEnvVars.includes('EMPTY_REQUIRED_SECRET'), true);
      assert.equal(res[0].hooks.length, 1);
      assert.equal(res[0].hooks[0].event, 'PreToolUse');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('highlights plugin cards when manifest name !== dir (aem-65 vs aem-65-plugin), enforces selector priority over DOM order, skips hidden sub-panes, and re-pulses after scrollIntoView Promise', async () => {
    const { window, document } = parseHTML(`<!doctype html><html><body>
      <section id="store-view" class="store-view">
        <div data-role="pane-installed">
          <div data-role="installed-sidecars">
            <div class="agy-card" data-sidecar-id="single-root"></div>
          </div>
          <div data-role="installed-plugins"></div>
        </div>
        <div data-role="pane-discover" class="hidden">
          <div class="agy-card" data-pkg-id="ghost-pkg"></div>
          <div class="agy-card" data-pkg-id="aem-65"></div>
        </div>
      </section>
    </body></html>`);
    Object.defineProperty(window, 'location', { value: { origin: 'http://127.0.0.1:51000', search: '' } });
    const ctx = vm.createContext({
      window,
      document,
      URL,
      URLSearchParams,
      CSS: { escape: (s) => String(s).replace(/([^a-zA-Z0-9_-])/g, '\\$1') },
      setTimeout,
      clearTimeout,
    });
    vm.runInContext(buildAgyUiJs('all'), ctx, { filename: 'ui.js' });
    for (const rel of ['core.js', 'components/plugin-panes.js']) {
      vm.runInContext(readFileSync(join(UI_DIR, rel), 'utf8'), ctx, { filename: rel });
    }
    const ns = window.Hangar;
    const pluginsSection = document.querySelector('[data-role="installed-plugins"]');
    ns.renderInstalledPlugins(pluginsSection, {
      plugins: [
        { name: 'aem-65', dir: 'aem-65-plugin', pluginId: '', counts: { skills: 12, rules: 1, mcpServers: 1 } },
        { name: 'foo', dir: 'alpha-plugin', pluginId: '', counts: { skills: 1 } },
        { name: 'single-root', dir: 'single-root', pluginId: 'single-root', counts: { mcpServers: 1 } },
        { name: 'zeta', dir: 'foo', pluginId: '', counts: { skills: 1 } },
      ],
    });

    const aemCard = pluginsSection.querySelector('[data-plugin-dir="aem-65-plugin"]');
    const alphaCard = pluginsSection.querySelector('[data-plugin-dir="alpha-plugin"]');
    const fooDirCard = pluginsSection.querySelector('[data-plugin-dir="foo"]');
    const singlePluginCard = pluginsSection.querySelector('[data-plugin-dir="single-root"]');
    const singleSidecarCard = document.querySelector('[data-sidecar-id="single-root"]');
    const hiddenDiscoverCard = document.querySelector('[data-pkg-id="ghost-pkg"]');
    assert.equal(aemCard.dataset.pluginName, 'aem-65');

    // 1. Navigating by manifest name "aem-65" (when dir is "aem-65-plugin") highlights aemCard and ignores hidden Discover card
    let resolveScroll;
    const scrollPromise = new Promise((r) => {
      resolveScroll = r;
    });
    let pulseStarts = 0;
    const origAdd = aemCard.classList.add.bind(aemCard.classList);
    aemCard.classList.add = (...cls) => {
      if (cls.includes('agy-card-highlight')) pulseStarts += 1;
      return origAdd(...cls);
    };
    aemCard.scrollIntoView = () => scrollPromise;

    assert.equal(
      ns.handleHangarNavigateMessage({
        origin: 'http://127.0.0.1:50596',
        data: { type: 'hangar-navigate', targetTab: 'plugins', pluginId: 'aem-65' },
      }),
      true
    );
    assert.equal(aemCard.classList.contains('agy-card-highlight'), true);
    assert.equal(pulseStarts, 1);
    resolveScroll();
    await scrollPromise;
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(pulseStarts, 2, 're-triggers pulse once scrollIntoView Promise resolves');

    // 2. Navigating by dir "aem-65-plugin" also highlights the same card
    assert.equal(
      ns.handleHangarNavigateMessage({
        origin: 'http://127.0.0.1:50596',
        data: { type: 'hangar-navigate', targetTab: 'plugins', pluginId: 'aem-65-plugin' },
      }),
      true
    );
    assert.equal(aemCard.classList.contains('agy-card-highlight'), true);

    // 3. Exact data-plugin-dir="foo" beats alphabetically earlier data-plugin-name="foo" (alpha-plugin)
    ns.handleHangarNavigateMessage({
      origin: 'http://127.0.0.1:50596',
      data: { type: 'hangar-navigate', targetTab: 'plugins', pluginId: 'foo' },
    });
    assert.equal(fooDirCard.classList.contains('agy-card-highlight'), true);
    assert.equal(alphaCard.classList.contains('agy-card-highlight'), false);

    // 4. Single-root plugin+sidecar: targetTab="plugins" highlights plugin card; targetTab="sidecars" highlights sidecar card
    ns.handleHangarNavigateMessage({
      origin: 'http://127.0.0.1:50596',
      data: { type: 'hangar-navigate', targetTab: 'plugins', pluginId: 'single-root' },
    });
    assert.equal(singlePluginCard.classList.contains('agy-card-highlight'), true);
    assert.equal(singleSidecarCard.classList.contains('agy-card-highlight'), false);

    ns.handleHangarNavigateMessage({
      origin: 'http://127.0.0.1:50596',
      data: { type: 'hangar-navigate', targetTab: 'sidecars', pluginId: 'single-root', targetId: 'single-root' },
    });
    assert.equal(singleSidecarCard.classList.contains('agy-card-highlight'), true);
    assert.equal(singlePluginCard.classList.contains('agy-card-highlight'), false);

    // 5. Hidden Discover sub-pane cards are ignored when subTab === "installed"
    ns.handleHangarNavigateMessage({
      origin: 'http://127.0.0.1:50596',
      data: { type: 'hangar-navigate', targetTab: 'plugins', pluginId: 'ghost-pkg' },
    });
    assert.equal(hiddenDiscoverCard.classList.contains('agy-card-highlight'), false);
  });

  it('SH-07: accepts Antigravity plugin:// custom scheme origins while enforcing X-Sidecar-Token', () => {
    const prevToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
    process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = 'plugin-origin-tok-99';
    try {
      assert.equal(
        isAuthorizedSidecarRequest({ headers: { origin: 'plugin://hangar-61676', 'x-sidecar-token': 'plugin-origin-tok-99' } }),
        true
      );
      assert.equal(
        isAuthorizedSidecarRequest({ headers: { origin: 'plugin://agy-plugin-porter--cockpit-61668', 'x-sidecar-token': 'plugin-origin-tok-99' } }),
        true
      );
      assert.equal(
        isAuthorizedSidecarRequest({ headers: { origin: 'plugin://hangar-61676', 'x-sidecar-token': 'wrong' } }),
        false
      );
      assert.equal(
        checkJetboxAuth({}, { headers: { origin: 'plugin://hangar-61676', 'x-sidecar-token': 'plugin-origin-tok-99' } }).ok,
        true
      );
      assert.equal(
        checkJetboxAuth({}, { headers: { origin: 'plugin://hangar-61676', 'x-sidecar-token': 'wrong' } }).status,
        401
      );
      assert.equal(
        checkJetboxAuth({}, { headers: { origin: 'https://evil.example', 'x-sidecar-token': 'plugin-origin-tok-99' } }).status,
        403
      );
    } finally {
      if (prevToken === undefined) delete process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
      else process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = prevToken;
    }

    const window = { location: { origin: 'http://127.0.0.1:61676', search: '' }, addEventListener() {} };
    const ctx = vm.createContext({ window, document: {}, URL, URLSearchParams });
    vm.runInContext(readFileSync(join(UI_DIR, 'core.js'), 'utf8'), ctx, { filename: 'core.js' });
    assert.equal(window.Hangar.isTrustedSidecarOrigin('plugin://hangar-61676'), true);
    assert.equal(window.Hangar.isTrustedSidecarOrigin('plugin://agy-plugin-porter--cockpit-61668'), true);
    assert.equal(window.Hangar.isTrustedSidecarOrigin('https://evil.example'), false);
    assert.equal(window.Hangar.isTrustedSidecarOrigin(undefined), false);
    assert.equal(window.Hangar.isTrustedSidecarOrigin(null), false);
    assert.equal(window.Hangar.isTrustedSidecarOrigin(''), false);
    assert.equal(window.Hangar.isTrustedSidecarOrigin('null'), false);
    assert.equal(
      window.Hangar.handleHangarNavigateMessage({
        origin: undefined,
        source: {},
        data: { type: 'hangar-navigate', pluginId: 'demo' },
      }),
      false,
    );

    const opaqueWindow = { location: { origin: 'null', search: '' }, addEventListener() {} };
    const opaqueCtx = vm.createContext({ window: opaqueWindow, document: {}, URL, URLSearchParams });
    vm.runInContext(readFileSync(join(UI_DIR, 'core.js'), 'utf8'), opaqueCtx, { filename: 'core.js' });
    assert.equal(opaqueWindow.Hangar.isTrustedSidecarOrigin('null'), false, 'opaque origin "null" must never match window.location.origin === "null"');
    assert.equal(opaqueWindow.Hangar.isTrustedSidecarOrigin('http://127.0.0.1:51000'), true);
  });

  it('SH-09: treats PLUGIN_DATA, HOME, and USERPROFILE as host-injected BUILTIN_PATH_VARS without false missingEnvVars', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hangar-diag-plugindata-'));
    try {
      const pDir = join(tmp, 'memory-ledger');
      mkdirSync(join(pDir, 'hooks'), { recursive: true });
      writeFileSync(join(pDir, 'plugin.json'), JSON.stringify({ name: 'memory-ledger' }), 'utf8');
      writeFileSync(
        join(pDir, '.mcp.json'),
        JSON.stringify({
          mcpServers: {
            ledger: {
              command: 'node',
              args: ['${PLUGIN_ROOT}/server.mjs'],
              env: {
                DATA_DIR: '${PLUGIN_DATA}',
                UNIX_HOME: '${HOME}',
                WIN_HOME: '${USERPROFILE}',
              },
            },
          },
        }),
        'utf8'
      );
      writeFileSync(
        join(pDir, 'hooks', 'hooks.json'),
        JSON.stringify({
          hooks: {
            SessionStart: [{ hooks: [{ type: 'command', command: 'node "${PLUGIN_ROOT}/init.mjs" "${PLUGIN_DATA}"' }] }],
          },
        }),
        'utf8'
      );
      const health = inspectInstalledPluginHealth(tmp, {});
      assert.equal(health.length, 1);
      assert.equal(health[0].healthy, true);
      assert.deepEqual(health[0].mcpServers[0].missingEnvVars, []);
      assert.equal(health[0].hooks.length, 1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('SH-19: marks built-in Antigravity sidecars (swarm/swarm_board) as builtin, blocks disable mutations, and ignores ${flag:...} Mendel placeholders', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hangar-sh19-'));
    try {
      const swarmRaw = {
        sidecarId: 'swarm/swarm_board',
        parentPluginId: 'swarm',
        pluginPath: 'C:\\Program Files\\Antigravity\\resources\\app\\extensions\\antigravity\\builtin\\plugins\\swarm',
        status: 'SIDECAR_STATUS_RUNNING',
        webPort: 62140,
        baseUrl: 'http://127.0.0.1:62140',
        config: { displayName: 'Swarm Board', uiConfig: { displayName: 'Swarm Board', views: [{ path: '/' }] } },
      };
      assert.equal(isBuiltinSidecarEntry(swarmRaw), true);
      const state = await fetchHangarState({
        configPath: join(tmp, 'hangar.json'),
        sidecarsDir: join(tmp, 'sidecars'),
        packagesDir: join(tmp, 'packages'),
        pluginsDir: join(tmp, 'plugins'),
        rpcFn: async (m) => (m === 'GetSidecars' ? { sidecars: [swarmRaw] } : { plugins: [], trajectorySummaries: {}, terminals: [] }),
      });
      const swarmSc = state.sidecars.find((s) => s.sidecarId === 'swarm/swarm_board');
      assert.equal(swarmSc.builtin, true);
      assert.equal(swarmSc.source, 'builtin');
      assert.equal(swarmSc.autoHibernateLocked, true);

      const rpcMutations = [];
      await assert.rejects(
        () => manageChildSidecar('swarm/swarm_board', 'SIDECAR_ACTION_DISABLE', {
          configPath: join(tmp, 'hangar.json'),
          rawSidecars: [swarmRaw],
          rpcFn: async (m, b) => { rpcMutations.push({ m, b }); return {}; },
        }),
        /Built-in Antigravity sidecar/
      );
      assert.deepEqual(rpcMutations, []);

      const pDir = join(tmp, 'plugins', 'mendel-flag-plugin');
      mkdirSync(pDir, { recursive: true });
      writeFileSync(join(pDir, 'plugin.json'), '{"name":"mendel-flag-plugin"}', 'utf8');
      writeFileSync(
        join(pDir, 'mcp_config.json'),
        JSON.stringify({ mcpServers: { demo: { command: 'node', args: ['s.js'], env: { F: '${flag:enable-swarm-ui}' } } } }),
        'utf8'
      );
      const diag = inspectInstalledPluginHealth(join(tmp, 'plugins'), {});
      assert.equal(diag[0].healthy, true);
      assert.deepEqual(diag[0].mcpServers[0].missingEnvVars, []);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports versioned plugin directories (nested <slug>/<ver> and @semver) in inspectInstalledPluginHealth and handleHangarNavigateMessage', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'hangar-ver-dirs-'));
    try {
      const v1 = join(tmp, 'stripe', '1.0.0');
      const v2 = join(tmp, 'stripe', '1.2.0');
      mkdirSync(v1, { recursive: true });
      mkdirSync(v2, { recursive: true });
      writeFileSync(join(v1, 'plugin.json'), JSON.stringify({ name: 'stripe', displayName: 'Stripe Old', version: '1.0.0' }), 'utf8');
      writeFileSync(join(v2, 'plugin.json'), JSON.stringify({ name: 'stripe', displayName: 'Stripe Latest', version: '1.2.0' }), 'utf8');
      writeFileSync(join(v2, 'server.mjs'), '// ok\n', 'utf8');
      writeFileSync(
        join(v2, 'mcp_config.json'),
        JSON.stringify({ mcpServers: { api: { command: '${PLUGIN_ROOT}/server.mjs' } } }),
        'utf8'
      );

      const diag = inspectInstalledPluginHealth(tmp, {});
      assert.equal(diag.length, 1);
      assert.equal(diag[0].id, 'stripe');
      assert.equal(diag[0].displayName, 'Stripe Latest');
      assert.equal(diag[0].version, '1.2.0');
      assert.equal(diag[0].healthy, true);

      const window = { location: { origin: 'http://127.0.0.1:58253', search: '' }, addEventListener() {} };
      const ctx = vm.createContext({ window, document: {}, URL, URLSearchParams });
      vm.runInContext(readFileSync(join(UI_DIR, 'core.js'), 'utf8'), ctx, { filename: 'core.js' });
      assert.equal(
        window.Hangar.handleHangarNavigateMessage({
          origin: 'http://127.0.0.1:59049',
          data: { type: 'hangar-navigate', targetTab: 'plugins', pluginId: 'figma@1.2.0+build1', targetId: 'figma@1.2.0+build1/viewer' },
        }),
        true
      );
      assert.equal(window.Hangar.activeNavigatedPluginId, 'figma@1.2.0+build1');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
