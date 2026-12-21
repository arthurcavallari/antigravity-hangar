import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const UI_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const flush = async () => {
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setImmediate(r));
  }
};

function fakeClassList() {
  const set = new Set();
  return {
    has: (c) => set.has(c),
    toggle: (c, on) => (on ? set.add(c) : set.delete(c)),
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
  };
}

function fakeElement() {
  return {
    classList: fakeClassList(),
    dataset: {},
    style: { setProperty() {} },
    appendChild() {},
    querySelector: () => null,
  };
}

function loadDeck() {
  const frames = [];
  const document = {
    createElement() {
      const listeners = {};
      const frame = {
        ...fakeElement(),
        posted: [],
        addEventListener: (type, fn) => {
          listeners[type] = fn;
        },
        load: () => listeners.load?.(),
        remove() {},
      };
      frame.contentWindow = { postMessage: (data) => frame.posted.push(data) };
      frames.push(frame);
      return frame;
    },
  };
  const window = { addEventListener() {}, innerHeight: 800 };
  const ctx = vm.createContext({ window, document, URL });
  for (const rel of ['core.js', 'components/tab-bar.js', 'components/iframe-deck.js']) {
    vm.runInContext(readFileSync(join(UI_DIR, rel), 'utf8'), ctx, { filename: rel });
  }
  const els = {
    mainViewport: fakeElement(),
    splitDividerGroup: fakeElement(),
    storeView: fakeElement(),
    emptyTopState: fakeElement(),
    emptyDeckState: fakeElement(),
  };
  return { ns: window.Hangar, frames, els };
}

describe('Hangar UI polling load and iframe deck visibility', () => {
  it('iframe deck tells child frames when they are shown or hidden', () => {
    const { ns, frames, els } = loadDeck();
    const sidecar = (id, port) => ({
      sidecarId: id,
      matchesWorkspace: true,
      isRunning: true,
      iframeUrl: `http://127.0.0.1:${port}/`,
    });
    const state = {
      sidecars: [sidecar('context-monitor', 51001), sidecar('other', 51002)],
      layout: { pinnedTopSidecarId: 'context-monitor', splitViewEnabled: false },
    };
    const visibility = (frame) =>
      frame.posted.filter((m) => m.type === 'sidecar-visibility').map((m) => m.payload.visible);

    ns.reconcileIframeDeck({ state, els });
    const [cm, other] = frames;
    assert.equal(ns.VISIBILITY_MESSAGE_TYPE, 'sidecar-visibility');
    assert.deepEqual(visibility(cm), [true]);
    assert.deepEqual(visibility(other), [false]);

    cm.load();
    other.load();
    assert.deepEqual(visibility(cm), [true, true]);
    assert.deepEqual(visibility(other), [false, false]);

    ns.reconcileIframeDeck({ state, els });
    assert.equal(visibility(cm).length, 2);
    state.layout = { ...state.layout, pinnedTopSidecarId: 'other' };
    ns.reconcileIframeDeck({ state, els });
    assert.deepEqual(visibility(cm), [true, true, false]);
    assert.deepEqual(visibility(other), [false, false, true]);
    assert.ok(other.classList.has('visible') && !cm.classList.has('visible'));

    state.sidecars[0].iframeUrl = 'http://127.0.0.1:51001/?conversationId=conv-next';
    ns.reconcileIframeDeck({ state, els });
    const convMsgs = () =>
      cm.posted.filter((m) => m.type === 'conversation-change').map((m) => m.payload.conversationId);
    assert.deepEqual(convMsgs(), ['conv-next']);
    assert.equal(frames.length, 2);

    const tabMode = ns.partitionSplitTabs(state.sidecars, {
      pinnedTopSidecarId: '__extensions__',
      extensionsDisplayMode: 'tab',
      terminalDisplayMode: 'tab',
    });
    assert.equal(tabMode.workspaceTabs.some((t) => t.sidecarId === '__extensions__'), true);
    assert.equal(tabMode.workspaceTabs.some((t) => t.sidecarId === '__terminal__'), true);
    const btnMode = ns.partitionSplitTabs(state.sidecars, {
      pinnedTopSidecarId: '__extensions__',
      extensionsDisplayMode: 'button',
      terminalDisplayMode: 'button',
    });
    assert.equal(btnMode.workspaceTabs.some((t) => t.sidecarId === '__extensions__'), false);
    assert.equal(btnMode.workspaceTabs.some((t) => t.sidecarId === '__terminal__'), false);
    assert.equal(btnMode.activeSingleId, '__extensions__');
    const termBtnActive = ns.partitionSplitTabs(state.sidecars, {
      pinnedTopSidecarId: '__terminal__',
      terminalDisplayMode: 'button',
    });
    assert.equal(termBtnActive.activeSingleId, '__terminal__');

    const splitBtnState = {
      sidecars: [sidecar('context-monitor', 51001)],
      layout: {
        pinnedTopSidecarId: 'context-monitor',
        topSplitTabIds: ['context-monitor'],
        splitViewEnabled: true,
        terminalDisplayMode: 'button',
      },
      bottomActiveTabId: '__terminal__',
    };
    ns.reconcileIframeDeck({ state: splitBtnState, els });
    assert.equal(splitBtnState.bottomActiveTabId, '__terminal__');
  });

  it('asks for no conversation when Antigravity frames it without an id, and guesses only in a plain tab', async () => {
    const firstConversationId = async (search, framed) => {
      const requests = [];
      const window = {
        location: { search },
        addEventListener() {},
        Hangar: {
          partitionSplitTabs: () => ({ workspaceTabs: [], topTabs: [], bottomTabs: [], topSet: new Set() }),
          apiCall: (path, body) => {
            if (path === '/api/state') requests.push(body);
            return new Promise(() => {});
          },
        },
      };
      window.parent = framed ? {} : window;
      const ctx = vm.createContext({
        window,
        document: { hidden: false, getElementById: () => null, addEventListener() {} },
        URLSearchParams,
        sessionStorage: { getItem: () => '', setItem() {} },
        console,
        setTimeout,
        setInterval: () => 0,
      });
      vm.runInContext(readFileSync(join(UI_DIR, 'app.js'), 'utf8'), ctx, { filename: 'app.js' });
      await flush();
      return requests[0]?.conversationId;
    };
    assert.equal(await firstConversationId('', true), '_new');
    assert.equal(await firstConversationId('?conversationId=conv-1', true), 'conv-1');
    assert.equal(await firstConversationId('', false), '');
  });

  it('refreshHangarState keeps one /api/state request in flight and re-runs once for callers', async () => {
    let now = 0;
    let intervalTick = null;
    let onWorkspaceChange = null;
    const requests = [];
    const window = {
      location: { search: '' },
      addEventListener() {},
      sidecar: { onWorkspaceChange: (cb) => (onWorkspaceChange = cb) },
      Hangar: {
        partitionSplitTabs: () => ({ workspaceTabs: [], topTabs: [], bottomTabs: [], topSet: new Set() }),
        apiCall: (path, body) => {
          if (path !== '/api/state') return Promise.resolve({});
          return new Promise((resolve) => requests.push({ body, resolve: () => resolve({ sidecars: [], layout: {} }) }));
        },
      },
    };
    const document = { hidden: false, getElementById: () => null, addEventListener() {} };
    const ctx = vm.createContext({
      window,
      document,
      URLSearchParams,
      sessionStorage: { getItem: () => '', setItem() {} },
      console,
      Date: { now: () => now },
      setTimeout,
      setInterval: (fn) => {
        intervalTick ??= fn;
        return 0;
      },
    });
    vm.runInContext(readFileSync(join(UI_DIR, 'app.js'), 'utf8'), ctx, { filename: 'app.js' });
    const inFlight = () => requests.filter((r) => !r.done);
    const answer = async () => {
      const [r] = inFlight();
      r.done = true;
      r.resolve();
      await flush();
    };
    await flush();
    assert.equal(inFlight().length, 1, 'initial refresh');

    for (let i = 0; i < 5; i++) {
      now += 3000;
      intervalTick();
    }
    await flush();
    assert.equal(requests.length, 1);

    onWorkspaceChange(['file:///c%3A/proj']);
    await answer();
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].body.workspaceUris, ['file:///c%3A/proj']);
    await answer();
    assert.equal(inFlight().length, 0);

    now += 3000;
    intervalTick();
    await flush();
    assert.equal(requests.length, 3);
  });

  it('SH-02: delegates Antigravity 2.31.0+ Permissions-Policy allow attributes on child, terminal, and sidechat iframes', () => {
    const expected =
      'clipboard-read; clipboard-write; microphone; display-capture; fullscreen; bluetooth; autoplay; publickey-credentials-get *; publickey-credentials-create *';
    const { ns, frames, els } = loadDeck();
    assert.equal(ns.SIDECAR_IFRAME_ALLOW, expected);
    ns.reconcileIframeDeck({
      state: {
        layout: { pinnedTopSidecarId: 'context-monitor', topSplitTabIds: ['context-monitor'] },
        sidecars: [{ sidecarId: 'context-monitor', matchesWorkspace: true, isRunning: true, iframeUrl: 'http://127.0.0.1:51001/' }],
      },
      els,
    });
    assert.equal(frames[0].allow, expected);
    assert.match(readFileSync(join(UI_DIR, 'components/terminal-pane.js'), 'utf8'), /SIDECAR_IFRAME_ALLOW/);
    assert.match(readFileSync(join(UI_DIR, 'components/sidechat-pane.js'), 'utf8'), /SIDECAR_IFRAME_ALLOW/);
  });

  it('SH-03: relays sidecar-key-event, add-artifact-comment, toggle-conversation { split }, and toggle-aux-pane from child and jetbox iframes', () => {
    const parentPosted = [];
    const msgListeners = [];
    const jetboxWin = {};
    const document = {
      createElement() {
        const f = { ...fakeElement(), contentWindow: {} };
        return f;
      },
      querySelectorAll: () => [{ contentWindow: jetboxWin }],
    };
    const window = {
      innerHeight: 800,
      parent: { postMessage: (d) => parentPosted.push(d) },
      addEventListener: (ev, fn) => {
        if (ev === 'message') msgListeners.push(fn);
      },
    };
    const ctx = vm.createContext({ window, document, URL, setTimeout, clearTimeout });
    for (const rel of ['core.js', 'components/tab-bar.js', 'components/iframe-deck.js']) {
      vm.runInContext(readFileSync(join(UI_DIR, rel), 'utf8'), ctx, { filename: rel });
    }
    window.Hangar.initPostMessageRelayBridge();
    window.Hangar.initPostMessageRelayBridge(); // idempotency check: must not double-register message listener
    const childWin = {};
    const els = {
      mainViewport: fakeElement(),
      splitDividerGroup: fakeElement(),
      storeView: fakeElement(),
      emptyTopState: fakeElement(),
      emptyDeckState: fakeElement(),
    };
    document.createElement = () => ({ ...fakeElement(), contentWindow: childWin, addEventListener() {}, remove() {} });
    window.Hangar.reconcileIframeDeck({
      state: {
        layout: { pinnedTopSidecarId: 'cm', topSplitTabIds: ['cm'] },
        sidecars: [{ sidecarId: 'cm', matchesWorkspace: true, isRunning: true, iframeUrl: 'http://127.0.0.1:51001/' }],
      },
      els,
    });

    const originFor = (source) =>
      source === childWin ? 'http://127.0.0.1:51001' : (source === jetboxWin ? 'http://127.0.0.1:51000' : 'http://127.0.0.1:59999');
    const emit = (source, data, ...rest) =>
      msgListeners.forEach((fn) => fn({ source, origin: rest.length ? rest[0] : originFor(source), data }));
    emit(childWin, { type: 'sidecar-key-event', payload: { key: 'b', ctrlKey: true } }, undefined); // VF-35: undefined origin rejected
    emit(childWin, { type: 'sidecar-key-event', payload: { key: 'b', ctrlKey: true } }, 'null'); // VF-35: 'null' origin rejected
    emit(childWin, { type: 'sidecar-key-event', payload: { key: 'b', ctrlKey: true } });
    emit(childWin, { type: 'add-artifact-comment', payload: { filePath: '/plan.md', commentText: 'ok' } });
    emit(childWin, { type: 'request-credential-refresh' });
    emit(jetboxWin, { type: 'sidecar-key-event', payload: { key: 'j', ctrlKey: true } });
    emit(jetboxWin, { type: 'toggle-conversation', payload: { split: true } });
    emit({}, { type: 'sidecar-key-event', payload: { key: 'p', ctrlKey: true } }); // untrusted source ignored

    assert.deepEqual(parentPosted, [
      { type: 'sidecar-key-event', payload: { key: 'b', ctrlKey: true } },
      { type: 'add-artifact-comment', payload: { filePath: '/plan.md', commentText: 'ok' } },
      { type: 'request-credential-refresh' },
      { type: 'sidecar-key-event', payload: { key: 'j', ctrlKey: true } },
      { type: 'toggle-conversation', payload: { split: true } },
    ]);
  });

  it('SH-08: hydrates initial workspaceUris via window.sidecar.getWorkspaceUris() before the first /api/state poll', async () => {
    const requests = [];
    const window = {
      location: { search: '' },
      addEventListener() {},
      sidecar: {
        getWorkspaceUris: async () => ['file:///c%3A/Users/arthu/IdeaProjects/antigravity-sidecar-hub'],
        onWorkspaceChange() {},
      },
      Hangar: {
        partitionSplitTabs: () => ({ workspaceTabs: [], topTabs: [], bottomTabs: [], topSet: new Set() }),
        apiCall: (path, body) => {
          if (path === '/api/state') requests.push(body);
          return new Promise(() => {});
        },
      },
    };
    window.parent = {};
    const ctx = vm.createContext({
      window,
      document: { hidden: false, getElementById: () => null, addEventListener() {} },
      URLSearchParams,
      sessionStorage: { getItem: () => '', setItem() {} },
      console,
      setTimeout,
      setInterval: () => 0,
    });
    vm.runInContext(readFileSync(join(UI_DIR, 'app.js'), 'utf8'), ctx, { filename: 'app.js' });
    await flush();
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].workspaceUris, ['file:///c%3A/Users/arthu/IdeaProjects/antigravity-sidecar-hub']);
  });

  it('relays new-conversation from child and jetbox iframes to window.parent and drops untrusted sources', () => {
    const parentPosted = [];
    const msgListeners = [];
    const jetboxWin = {};
    const childWin = {};
    const document = {
      createElement: () => ({ ...fakeElement(), contentWindow: childWin, addEventListener() {}, remove() {} }),
      querySelectorAll: () => [{ contentWindow: jetboxWin }],
    };
    const window = {
      innerHeight: 800,
      parent: { postMessage: (d) => parentPosted.push(d) },
      addEventListener: (ev, fn) => {
        if (ev === 'message') msgListeners.push(fn);
      },
    };
    const ctx = vm.createContext({ window, document, URL, setTimeout, clearTimeout });
    for (const rel of ['core.js', 'components/tab-bar.js', 'components/iframe-deck.js']) {
      vm.runInContext(readFileSync(join(UI_DIR, rel), 'utf8'), ctx, { filename: rel });
    }
    window.Hangar.initPostMessageRelayBridge();
    window.Hangar.initPostMessageRelayBridge(); // idempotency check: must not double-register message listener
    window.Hangar.reconcileIframeDeck({
      state: {
        layout: { pinnedTopSidecarId: 'cm', topSplitTabIds: ['cm'] },
        sidecars: [{ sidecarId: 'cm', matchesWorkspace: true, isRunning: true, iframeUrl: 'http://127.0.0.1:51001/' }],
      },
      els: {
        mainViewport: fakeElement(),
        splitDividerGroup: fakeElement(),
        storeView: fakeElement(),
        emptyTopState: fakeElement(),
        emptyDeckState: fakeElement(),
      },
    });

    const originFor = (source) =>
      source === childWin ? 'http://127.0.0.1:51001' : (source === jetboxWin ? 'http://127.0.0.1:51000' : 'http://127.0.0.1:59999');
    const emit = (source, data, ...rest) =>
      msgListeners.forEach((fn) => fn({ source, origin: rest.length ? rest[0] : originFor(source), data }));
    emit(childWin, { type: 'new-conversation' }, undefined);
    emit(jetboxWin, { type: 'new-conversation' }, 'null');
    emit(childWin, { type: 'new-conversation' });
    emit(jetboxWin, { type: 'new-conversation' });
    emit({}, { type: 'new-conversation' });
    emit(window.parent, { type: 'new-conversation' });
    emit(null, { type: 'new-conversation' });

    assert.deepEqual(parentPosted, [
      { type: 'new-conversation' },
      { type: 'new-conversation' },
    ]);
  });

  const mountUrlSyncHangar = async (search) => {
    const { parseHTML } = await import('linkedom');
    const { AGY_CLIENT_JS } = await import('antigravity-sidecar-kit/shell');
    const { buildAgyUiJs } = await import('antigravity-sidecar-kit/ui');
    const indexHtml = readFileSync(join(UI_DIR, 'index.html'), 'utf8');
    const { window, document, CustomEvent, Event, HTMLElement, DocumentFragment, Node } = parseHTML(indexHtml);
    const parentPosted = [];
    const winListeners = new Map();
    const origWinAdd = window.addEventListener?.bind(window);
    const origWinRemove = window.removeEventListener?.bind(window);
    window.addEventListener = (type, fn, opts) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
      origWinAdd?.(type, fn, opts);
    };
    window.removeEventListener = (type, fn, opts) => {
      winListeners.get(type)?.delete(fn);
      origWinRemove?.(type, fn, opts);
    };
    const parentWin = {
      postMessage: (msg) => parentPosted.push(msg),
    };
    Object.defineProperty(window, 'parent', { value: parentWin, configurable: true });
    Object.defineProperty(window, 'location', {
      value: {
        search,
        origin: 'http://127.0.0.1:51000',
        href: `http://127.0.0.1:51000/${search}`,
        protocol: 'http:',
      },
      configurable: true,
    });
    window.innerHeight = 800;
    const CSS = { escape: (s) => String(s) };
    window.CSS = CSS;
    const store = new Map();
    const makeStorage = () => ({
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    });
    const sessionStorage = makeStorage();
    const localStorage = makeStorage();
    window.sessionStorage = sessionStorage;
    window.localStorage = localStorage;

    let now = 1000;
    let pollTick = null;
    const fakeDate = Object.assign(function DateProxy(...args) {
      return new Date(...args);
    }, { now: () => now });

    const ctx = vm.createContext({
      window,
      document,
      CustomEvent,
      Event,
      HTMLElement,
      DocumentFragment,
      Node,
      CSS,
      URL,
      URLSearchParams,
      sessionStorage,
      localStorage,
      console,
      Date: fakeDate,
      setTimeout,
      clearTimeout,
      setInterval: (fn) => {
        pollTick ??= fn;
        return 0;
      },
      clearInterval,
    });

    vm.runInContext(AGY_CLIENT_JS, ctx, { filename: 'shell.js' });
    vm.runInContext(buildAgyUiJs('all'), ctx, { filename: 'ui.js' });
    for (const rel of [
      'core.js',
      'components/tab-bar.js',
      'components/marketplace-panes.js',
      'components/plugin-panes.js',
      'components/installed-pane.js',
      'components/extensions-tab.js',
      'components/iframe-deck.js',
      'components/terminal-groups.js',
      'components/sidechat-store.js',
      'components/layout-controller.js',
    ]) {
      vm.runInContext(readFileSync(join(UI_DIR, rel), 'utf8'), ctx, { filename: rel });
    }

    let onSessionChangeCb = null;
    window.Hangar.renderTerminalSlots = (props) => {
      onSessionChangeCb = props?.onSessionChange || null;
    };

    window.Hangar.apiCall = async (path) => {
      if (path === '/api/state') {
        return {
          activeWorkspace: { workspacePath: 'C:/Proj/Hub', workspaceName: 'Hub' },
          sidecars: [
            {
              sidecarId: 'context-monitor',
              displayName: 'Context Monitor',
              matchesWorkspace: true,
              isRunning: true,
              iframeUrl: 'http://127.0.0.1:51001/',
            },
            {
              sidecarId: 'agy-plugin-porter/cockpit',
              displayName: 'Porter Cockpit',
              matchesWorkspace: true,
              isRunning: true,
              iframeUrl: 'http://127.0.0.1:51002/',
            },
          ],
          terminals: [],
          layout: {
            pinnedTopSidecarId: 'context-monitor',
            topSplitTabIds: ['context-monitor'],
            closedTabIds: ['__extensions__'],
            extensionsDisplayMode: 'tab',
            splitViewEnabled: false,
          },
        };
      }
      if (path === '/api/store/registry') {
        return { packages: [] };
      }
      return { ok: true };
    };

    vm.runInContext(readFileSync(join(UI_DIR, 'app.js'), 'utf8'), ctx, { filename: 'app.js' });
    await flush();

    const emitParentMessage = (data) => {
      for (const fn of [...(winListeners.get('message') || [])]) {
        fn({ source: parentWin, data });
      }
    };
    const triggerSessionRender = () => {
      onSessionChangeCb?.();
    };
    const triggerStatePoll = async () => {
      now += 4000;
      pollTick?.();
      await flush();
    };

    return { window, document, parentPosted, emitParentMessage, triggerSessionRender, triggerStatePoll };
  };

  it('syncs ?urlSync=1 initSubpath, outbound tab/subtab pushes, echo-free host-url-change, Alt+Arrow history steps, and keeps sidecar.json AUX_PANE-only', async () => {
    const sidecarJson = JSON.parse(readFileSync(join(UI_DIR, '..', 'sidecar.json'), 'utf8'));
    assert.deepEqual(
      sidecarJson.ui_config?.views?.map((v) => v.entrypoint),
      ['SIDECAR_UI_ENTRYPOINT_AUX_PANE'],
    );

    const { window, document, parentPosted, emitParentMessage } = await mountUrlSyncHangar(
      '?urlSync=1&initSubpath=extensions%2Fdiscover',
    );
    const ns = window.Hangar;
    const toPlain = (v) => JSON.parse(JSON.stringify(v));

    // Codec round-trips and WLc validation
    assert.equal(ns.encodeHangarSubpath('__terminal__'), 'terminal');
    assert.deepEqual(toPlain(ns.decodeHangarSubpath('terminal')), { activeTabId: '__terminal__' });
    assert.equal(ns.encodeHangarSubpath('terminal__term-77'), 'terminal/term-77');
    assert.deepEqual(toPlain(ns.decodeHangarSubpath('terminal/term-77')), { activeTabId: 'terminal__term-77' });
    assert.equal(ns.encodeHangarSubpath('__sidechat__'), 'sidechat');
    assert.deepEqual(toPlain(ns.decodeHangarSubpath('sidechat')), { activeTabId: '__sidechat__' });
    assert.equal(ns.encodeHangarSubpath('__extensions__', 'installed'), 'extensions');
    assert.equal(ns.encodeHangarSubpath('__extensions__', 'discover'), 'extensions/discover');
    assert.equal(ns.encodeHangarSubpath('__extensions__', 'sideload'), 'extensions/sideload');
    assert.equal(ns.encodeHangarSubpath('__extensions__', 'settings'), 'extensions/settings');
    assert.deepEqual(toPlain(ns.decodeHangarSubpath('extensions')), {
      activeTabId: '__extensions__',
      extSubTab: 'installed',
    });
    assert.deepEqual(toPlain(ns.decodeHangarSubpath('extensions/discover')), {
      activeTabId: '__extensions__',
      extSubTab: 'discover',
    });
    assert.equal(ns.encodeHangarSubpath('agy-plugin-porter/cockpit'), 'tab/agy-plugin-porter%2Fcockpit');
    assert.deepEqual(toPlain(ns.decodeHangarSubpath('tab/agy-plugin-porter%2Fcockpit')), {
      activeTabId: 'agy-plugin-porter/cockpit',
    });
    assert.equal(ns.decodeHangarSubpath(''), null);
    assert.equal(ns.decodeHangarSubpath('extensions/invalid'), null);
    assert.equal(ns.decodeHangarSubpath('unknown/foo'), null);
    assert.equal(ns.decodeHangarSubpath('tab/%E0%A4%A'), null);
    assert.equal(ns.decodeHangarSubpath('tab/..'), null);
    assert.equal(ns.decodeHangarSubpath('tab/~q=token=secret'), null);

    // 1. Deep-linked initSubpath=extensions%2Fdiscover survives /api/state hydration (and un-closes closedTabIds) with 0 outbound url changes
    const urlChanges = () => toPlain(parentPosted.filter((m) => m.type === 'sidecar-url-change'));
    const storeView = document.getElementById('store-view');
    assert.equal(storeView.classList.contains('hidden'), false);
    assert.equal(ns.getExtensionsSubTab(), 'discover');
    assert.equal(storeView.querySelector('[data-role="pane-discover"]').classList.contains('hidden'), false);
    assert.equal(
      document.querySelector('.agy-tab.active[data-sidecar-id]')?.dataset?.sidecarId,
      '__extensions__',
    );
    assert.deepEqual(urlChanges(), []);

    // 2. Switching to agy-plugin-porter/cockpit posts sidecar-url-change with replace: false
    document.querySelector('.agy-tab[data-sidecar-id="agy-plugin-porter/cockpit"]').click();
    await flush();
    assert.deepEqual(urlChanges(), [
      {
        type: 'sidecar-url-change',
        payload: { subpath: 'tab/agy-plugin-porter%2Fcockpit', replace: false },
      },
    ]);

    // 3. Receiving host-url-change { subpath: 'terminal' } switches active tab to __terminal__ with 0 echo messages
    const beforeEchoCount = urlChanges().length;
    emitParentMessage({ type: 'host-url-change', payload: { subpath: 'terminal' } });
    await flush();
    assert.equal(
      document.querySelector('.agy-tab.active[data-sidecar-id]')?.dataset?.sidecarId,
      '__terminal__',
    );
    assert.equal(urlChanges().length, beforeEchoCount);

    // 4. Inbound extensions/settings switches subtab with 0 echo, and user clicking sideload pushes replace: false
    emitParentMessage({ type: 'host-url-change', payload: { subpath: 'extensions/settings' } });
    await flush();
    assert.equal(storeView.classList.contains('hidden'), false);
    assert.equal(ns.getExtensionsSubTab(), 'settings');
    assert.equal(urlChanges().length, beforeEchoCount);

    storeView.querySelector('[data-subtab="sideload"]').click();
    await flush();
    assert.deepEqual(urlChanges().at(-1), {
      type: 'sidecar-url-change',
      payload: { subpath: 'extensions/sideload', replace: false },
    });

    // Top-bar extensions toggle button also pushes replace: false when toggling back to last non-extensions tab (__terminal__)
    document.getElementById('extensions-toggle-btn').click();
    await flush();
    assert.deepEqual(urlChanges().at(-1), {
      type: 'sidecar-url-change',
      payload: { subpath: 'terminal', replace: false },
    });

    // 5. Alt+ArrowLeft / Alt+ArrowRight step history outside editable inputs, ignored inside inputs
    const historySteps = () => toPlain(parentPosted.filter((m) => m.type === 'sidecar-history-step'));
    const makeKeyEvent = (key) => {
      const ev = new window.Event('keydown', { bubbles: true, cancelable: true });
      return Object.assign(ev, { key, altKey: true, ctrlKey: false, metaKey: false, shiftKey: false });
    };
    const backEv = makeKeyEvent('ArrowLeft');
    document.body.dispatchEvent(backEv);
    assert.equal(backEv.defaultPrevented, true);

    const fwdEv = makeKeyEvent('ArrowRight');
    document.body.dispatchEvent(fwdEv);
    assert.equal(fwdEv.defaultPrevented, true);

    const inputEl = document.createElement('input');
    document.body.appendChild(inputEl);
    const inputEv = makeKeyEvent('ArrowLeft');
    inputEl.dispatchEvent(inputEv);
    assert.equal(inputEv.defaultPrevented, false);

    assert.deepEqual(historySteps(), [
      { type: 'sidecar-history-step', payload: { delta: -1 } },
      { type: 'sidecar-history-step', payload: { delta: 1 } },
    ]);

    // 6. Default hydration without initSubpath syncs active tab with replace: true
    const defaultMount = await mountUrlSyncHangar('?urlSync=1');
    assert.deepEqual(
      toPlain(defaultMount.parentPosted.filter((m) => m.type === 'sidecar-url-change')),
      [{ type: 'sidecar-url-change', payload: { subpath: 'tab/context-monitor', replace: true } }],
    );
  });

  it('reconciles urlForcedTabId when host-url-change or initSubpath targets a closed terminal or unavailable sidecar', async () => {
    const toPlain = (v) => JSON.parse(JSON.stringify(v));

    // (a) host-url-change for missing/closed terminal/term-dead followed by non-hydrating renderAll() emits 0 echo messages
    const live = await mountUrlSyncHangar('?urlSync=1');
    const liveUrlChanges = () => toPlain(live.parentPosted.filter((m) => m.type === 'sidecar-url-change'));
    assert.deepEqual(liveUrlChanges(), [
      { type: 'sidecar-url-change', payload: { subpath: 'tab/context-monitor', replace: true } },
    ]);

    live.document.querySelector('.agy-tab[data-sidecar-id="agy-plugin-porter/cockpit"]').click();
    await flush();
    const countBeforeHostBack = liveUrlChanges().length;
    assert.equal(countBeforeHostBack, 2);

    live.emitParentMessage({ type: 'host-url-change', payload: { subpath: 'terminal/term-dead' } });
    await flush();
    assert.equal(
      live.document.querySelector('.agy-tab.active[data-sidecar-id]')?.dataset?.sidecarId,
      'context-monitor',
    );
    assert.equal(liveUrlChanges().length, countBeforeHostBack, 'no immediate echo on missing host-url-change tab');

    live.triggerSessionRender();
    await flush();
    assert.equal(
      liveUrlChanges().length,
      countBeforeHostBack,
      'no delayed echo when subsequent non-hydrating renderAll() runs',
    );

    await live.triggerStatePoll();
    assert.equal(liveUrlChanges().length, countBeforeHostBack);
    assert.equal(
      live.document.querySelector('.agy-tab.active[data-sidecar-id]')?.dataset?.sidecarId,
      'context-monitor',
    );

    // (b) Booting with stale ?urlSync=1&initSubpath=terminal%2Fdead-term reconciles to fallback tab via replace: true
    const staleBoot = await mountUrlSyncHangar('?urlSync=1&initSubpath=terminal%2Fdead-term');
    const staleUrlChanges = () => toPlain(staleBoot.parentPosted.filter((m) => m.type === 'sidecar-url-change'));
    assert.equal(
      staleBoot.document.querySelector('.agy-tab.active[data-sidecar-id]')?.dataset?.sidecarId,
      'context-monitor',
    );
    assert.deepEqual(staleUrlChanges(), [
      { type: 'sidecar-url-change', payload: { subpath: 'tab/context-monitor', replace: true } },
    ]);

    await staleBoot.triggerStatePoll();
    staleBoot.triggerSessionRender();
    await flush();
    assert.equal(staleUrlChanges().length, 1, 'subsequent polls and renders do not stay stuck or emit replace: false');
    assert.equal(
      staleBoot.document.querySelector('.agy-tab.active[data-sidecar-id]')?.dataset?.sidecarId,
      'context-monitor',
    );
  });

  it('2.38.0 set-tab-title & sidecarViewLink: scopes child set-tab-title to Hangar sub-tabs without posting to window.parent, and relays sidecarViewLink', () => {
    const parentPosted = [];
    const msgListeners = [];
    const tabLabelEl = { textContent: 'Context Monitor' };
    const tabEl = {
      dataset: { sidecarId: 'cm' },
      _sc: { sidecarId: 'cm', displayName: 'Context Monitor' },
      querySelector: (sel) => (sel === '.agy-tab-label' ? tabLabelEl : null),
    };
    const document = {
      createElement: () => ({ ...fakeElement(), contentWindow: {}, addEventListener() {}, remove() {} }),
      querySelectorAll: (sel) => (sel === '.agy-tab[data-sidecar-id]' ? [tabEl] : []),
    };
    const window = {
      innerHeight: 800,
      parent: { postMessage: (d) => parentPosted.push(d) },
      addEventListener: (ev, fn) => {
        if (ev === 'message') msgListeners.push(fn);
      },
    };
    const ctx = vm.createContext({ window, document, URL, setTimeout, clearTimeout });
    for (const rel of ['core.js', 'components/tab-bar.js', 'components/iframe-deck.js']) {
      vm.runInContext(readFileSync(join(UI_DIR, rel), 'utf8'), ctx, { filename: rel });
    }
    window.Hangar.initPostMessageRelayBridge();
    window.Hangar.initPostMessageRelayBridge(); // idempotency check: must not double-register message listener
    const childWin = {};
    document.createElement = () => ({ ...fakeElement(), contentWindow: childWin, addEventListener() {}, remove() {} });
    const els = {
      mainViewport: fakeElement(),
      splitDividerGroup: fakeElement(),
      storeView: fakeElement(),
      emptyTopState: fakeElement(),
      emptyDeckState: fakeElement(),
    };
    window.Hangar.reconcileIframeDeck({
      state: {
        layout: { pinnedTopSidecarId: 'cm', topSplitTabIds: ['cm'] },
        sidecars: [
          {
            sidecarId: 'cm',
            displayName: 'Context Monitor',
            matchesWorkspace: true,
            isRunning: true,
            iframeUrl: 'http://127.0.0.1:51001/',
          },
        ],
      },
      els,
    });

    const emit = (source, data, ...rest) =>
      msgListeners.forEach((fn) => fn({ source, origin: rest.length ? rest[0] : 'http://127.0.0.1:51001', data }));
    emit(childWin, { type: 'set-tab-title', payload: { title: 'Spoofed Undefined' } }, undefined);
    assert.equal(window.Hangar.getChildDynamicTitle('cm'), '');
    emit(childWin, { type: 'set-tab-title', payload: { title: 'CM · 84% Budget' } });
    assert.equal(window.Hangar.getChildDynamicTitle('cm'), 'CM · 84% Budget');
    assert.equal(tabLabelEl.textContent, 'CM · 84% Budget');
    assert.equal(parentPosted.length, 0, 'child set-tab-title must NOT overwrite Hangar Aux Pane tab title');

    emit(childWin, { type: 'set-tab-title', payload: { title: null } });
    assert.equal(window.Hangar.getChildDynamicTitle('cm'), '');
    assert.equal(tabLabelEl.textContent, 'Context Monitor');

    // add-artifact-comment preserves 2.38.0 sidecarViewLink when relayed to window.parent
    emit(childWin, {
      type: 'add-artifact-comment',
      payload: {
        uri: 'file:///spec.md',
        selection: { content: 'section 2' },
        comment: 'check section 2',
        pageTitle: 'Spec',
        sidecarViewLink: 'sidecar://notes/spec',
      },
    });
      assert.deepEqual(JSON.parse(JSON.stringify(parentPosted)), [
      {
        type: 'add-artifact-comment',
        payload: {
          uri: 'file:///spec.md',
          selection: { content: 'section 2' },
          comment: 'check section 2',
          pageTitle: 'Spec',
          sidecarViewLink: 'sidecar://notes/spec',
        },
      },
    ]);
  });

  it('2.38.0 iframe security, tab sync, restart reset, and SafeContentFrame config discovery', () => {
    const parentPosted = [];
    const msgListeners = [];
    const tabLabelEl = { textContent: 'Context Monitor' };
    const overflowTitleEl = { textContent: 'Context Monitor' };
    const tabEl = {
      dataset: { sidecarId: 'cm' },
      title: 'Context Monitor (Running · Global)',
      _sc: { sidecarId: 'cm', displayName: 'Context Monitor', statusBadge: 'RUNNING', isRunning: true, scope: 'global' },
      _item: { id: 'cm', displayName: 'Context Monitor', label: 'Context Monitor', title: 'Context Monitor (Running · Global)' },
      setAttribute(k, v) {
        if (k === 'title') this.title = v;
      },
      querySelector: (sel) => (sel === '.agy-tab-label' ? tabLabelEl : null),
    };
    const overflowEl = {
      dataset: { sidecarId: 'cm' },
      querySelector: (sel) => (sel.includes('.agy-tab-overflow-item-title') ? overflowTitleEl : null),
    };
    const document = {
      createElement: () => ({ ...fakeElement(), contentWindow: {}, addEventListener() {}, remove() {} }),
      querySelectorAll: (sel) => {
        if (sel === '.agy-tab[data-sidecar-id]') return [tabEl];
        if (sel.includes('.agy-tab-overflow-item')) return [overflowEl];
        return [];
      },
      addEventListener() {},
      documentElement: fakeElement(),
      getElementById: () => fakeElement(),
    };
    const window = {
      innerHeight: 800,
      location: { href: 'http://127.0.0.1:52310/', origin: 'http://127.0.0.1:52310', search: '' },
      __ANTIGRAVITY_SIDECAR_CONFIG__: {
        token: 'safe-hangar-tok',
        conversationId: 'conv-hangar-238',
        remoteHost: true,
      },
      parent: { postMessage: (d) => parentPosted.push(d) },
      addEventListener: (ev, fn) => {
        if (ev === 'message') msgListeners.push(fn);
      },
    };
    const ctx = vm.createContext({ window, document, URL, URLSearchParams, setInterval: () => 0, clearInterval() {} });
    for (const rel of ['core.js', 'components/tab-bar.js', 'components/iframe-deck.js']) {
      vm.runInContext(readFileSync(join(UI_DIR, rel), 'utf8'), ctx, { filename: rel });
    }
    assert.equal(window.Hangar.getUiToken(), 'safe-hangar-tok');

    window.Hangar.initPostMessageRelayBridge();
    const childWin = {};
    let createdFrame = null;
    document.createElement = () => {
      createdFrame = { ...fakeElement(), contentWindow: childWin, addEventListener() {}, remove() {} };
      return createdFrame;
    };
    const els = {
      mainViewport: fakeElement(),
      splitDividerGroup: fakeElement(),
      storeView: fakeElement(),
      emptyTopState: fakeElement(),
      emptyDeckState: fakeElement(),
    };
    window.Hangar.reconcileIframeDeck({
      state: {
        layout: { pinnedTopSidecarId: 'cm', topSplitTabIds: ['cm'] },
        sidecars: [
          {
            sidecarId: 'cm',
            displayName: 'Context Monitor',
            matchesWorkspace: true,
            isRunning: true,
            startTimeMs: '1000',
            iframeUrl: 'http://127.0.0.1:51001/',
          },
        ],
      },
      els,
    });

    const emit = (source, origin, data) => msgListeners.forEach((fn) => fn({ source, origin, data }));

    // Cross-origin, missing-origin, or opaque-origin messages from a navigated child frame are rejected
    for (const untrustedOrigin of [undefined, '', 'https://evil.example', 'null', 'http://127.0.0.1:59999']) {
      emit(childWin, untrustedOrigin, { type: 'set-tab-title', payload: { title: 'Spoofed' } });
      emit(childWin, untrustedOrigin, {
        type: 'add-artifact-comment',
        payload: { uri: 'file:///x.md', selection: 'L1', comment: 'spoof' },
      });
    }
    assert.equal(window.Hangar.getChildDynamicTitle('cm'), '');
    assert.equal(parentPosted.length, 0);

    // Matching origin updates label, _item.label, tooltip title, and overflow item
    emit(childWin, 'http://127.0.0.1:51001', { type: 'set-tab-title', payload: { title: 'CM · 91%' } });
    assert.equal(window.Hangar.getChildDynamicTitle('cm'), 'CM · 91%');
    assert.equal(tabLabelEl.textContent, 'CM · 91%');
    assert.equal(tabEl._item.label, 'CM · 91%');
    assert.equal(tabEl.title, 'CM · 91% (Running · Global)');
    assert.equal(overflowTitleEl.textContent, 'CM · 91%');

    // add-artifact-comment forwards selection + sidecarViewLink from matching origin
    emit(childWin, 'http://127.0.0.1:51001', {
      type: 'add-artifact-comment',
      payload: {
        uri: 'file:///spec.md',
        selection: { content: 'lines 10-14' },
        comment: 'verify selection',
        sidecarViewLink: 'sidecar://notes/spec',
      },
    });
    assert.equal(parentPosted.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(parentPosted[0].payload.selection)), { content: 'lines 10-14' });

    // Non-loopback loadedUrl cannot bypass isTrustedSidecarOrigin even when event.origin === expected
    createdFrame.dataset.loadedUrl = 'https://evil.example/ui';
    emit(childWin, 'https://evil.example', {
      type: 'add-artifact-comment',
      payload: { uri: 'file:///evil.md', selection: { content: 'x' }, comment: 'bypass' },
    });
    assert.equal(parentPosted.length, 1, 'non-loopback origin must never be relayed even if loadedUrl matches');
    createdFrame.dataset.loadedUrl = 'http://127.0.0.1:51001/';

    // Same-port restart (startTimeMs changes from 1000 -> 2000) clears dynamic title and reloads iframe
    createdFrame.src = 'about:stale';
    window.Hangar.reconcileIframeDeck({
      state: {
        layout: { pinnedTopSidecarId: 'cm', topSplitTabIds: ['cm'] },
        sidecars: [
          {
            sidecarId: 'cm',
            displayName: 'Context Monitor',
            matchesWorkspace: true,
            isRunning: true,
            startTimeMs: '2000',
            iframeUrl: 'http://127.0.0.1:51001/',
          },
        ],
      },
      els,
    });
    assert.equal(window.Hangar.getChildDynamicTitle('cm'), '');
    assert.equal(overflowTitleEl.textContent, 'Context Monitor');
    assert.equal(createdFrame.src, 'http://127.0.0.1:51001/');

    // app.js resolves hangarConversationId from __ANTIGRAVITY_SIDECAR_CONFIG__ when location.search is empty
    let subscribedConvId = '';
    document.getElementById = () => null;
    window.Hangar.subscribeStateSyncEvents = ({ getConversationId }) => {
      subscribedConvId = getConversationId();
    };
    window.Hangar.apiCall = async () => ({});
    vm.runInContext(readFileSync(join(UI_DIR, 'app.js'), 'utf8'), ctx, { filename: 'app.js' });
    assert.equal(subscribedConvId, 'conv-hangar-238');
  });

  it('2.38.0 pre-publish 1.11.1 /shell.js + Linkedom overflow: SafeContentFrame blob works with bundled shell.js and hidden-tab overflow stamping stays aligned', async () => {
    const { AGY_CLIENT_JS } = await import('antigravity-sidecar-kit/shell');
    const { buildAgyUiJs } = await import('antigravity-sidecar-kit/ui');
    const { parseHTML } = await import('linkedom');

    const html = readFileSync(join(UI_DIR, 'index.html'), 'utf8');
    const { window: win, document: doc } = parseHTML(html);
    Object.defineProperty(win, 'location', {
      value: {
        href: 'blob:https://abc.scf.usercontent.goog/550e8400-e29b-41d4-a716-446655440000',
        origin: 'https://abc.scf.usercontent.goog',
        protocol: 'blob:',
        search: '',
      },
      configurable: true,
    });
    Object.defineProperty(doc, 'readyState', { value: 'complete', configurable: true });
    Object.defineProperty(doc, 'hidden', { value: false, configurable: true });
    Object.defineProperty(win, 'parent', { value: { postMessage() {} }, configurable: true });
    win.__ANTIGRAVITY_SIDECAR_CONFIG__ = {
      token: 'hangar-blob-tok-238',
      conversationId: 'conv-hangar-blob',
      remoteHost: true,
    };
    win.__ANTIGRAVITY_SIDECAR_SEARCH__ = '?urlSync=1&initSubpath=extensions%2Fdiscover';

    const sseUrls = [];
    win.EventSource = class {
      constructor(u) {
        sseUrls.push(u);
      }
      addEventListener() {}
      close() {}
    };
    win.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        sidecars: [
          { sidecarId: 'cm', displayName: 'Context Monitor', statusBadge: 'RUNNING', isRunning: true, matchesWorkspace: true, scope: 'global' },
          { sidecarId: 'porter', displayName: 'Plugin Porter', statusBadge: 'RUNNING', isRunning: true, matchesWorkspace: true, scope: 'global' },
        ],
        layout: {
          closedTabIds: ['porter'],
          workspaceLayouts: {
            'conv:conv-hangar-blob': {
              pinnedTopSidecarId: 'cm',
              topSplitTabIds: ['cm'],
              closedTabIds: ['porter'],
            },
          },
        },
        terminals: [],
        plugins: [],
      }),
    });

    const ctx = vm.createContext({
      window: win,
      document: doc,
      location: win.location,
      URL,
      URLSearchParams,
      EventSource: win.EventSource,
      fetch: win.fetch,
      CustomEvent: win.CustomEvent,
      HTMLElement: win.HTMLElement,
      sessionStorage: { getItem: () => '', setItem() {}, removeItem() {} },
      localStorage: { getItem: () => '', setItem() {}, removeItem() {} },
      setTimeout,
      clearTimeout,
      setInterval: () => 0,
      clearInterval() {},
      requestAnimationFrame: (fn) => fn(),
      console,
    });
    vm.runInContext(AGY_CLIENT_JS, ctx, { filename: 'shell.js' });
    vm.runInContext(buildAgyUiJs('all'), ctx, { filename: 'ui.js' });
    let activeSubTab = 'installed';
    win.Hangar = {
      setExtensionsSubTab: (sub) => { activeSubTab = sub; },
      getExtensionsSubTab: () => activeSubTab,
    };
    for (const rel of ['core.js', 'components/tab-bar.js', 'components/iframe-deck.js', 'components/layout-controller.js', 'app.js']) {
      vm.runInContext(readFileSync(join(UI_DIR, rel), 'utf8'), ctx, { filename: rel });
    }
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(win.Hangar.getUiToken(), 'hangar-blob-tok-238');
    assert.equal(activeSubTab, 'discover', 'createUrlSyncBridge must decode initSubpath from __ANTIGRAVITY_SIDECAR_SEARCH__ even with 1.11.1 /shell.js');
    assert.equal(sseUrls.length, 1, 'subscribeStateSyncEvents must connect in blob: SafeContentFrame even with 1.11.1 /shell.js');
    assert.match(sseUrls[0], /token=hangar-blob-tok-238/);
    assert.match(sseUrls[0], /conversationId=conv-hangar-blob/);

    // Non-overflowing strip with 1 hidden tab ('porter'): clicking #top-overflow-btn stamps 'porter', NOT 'cm'
    const topOverBtn = doc.getElementById('top-overflow-btn');
    const pop = doc.getElementById('tab-overflow-popover');
    topOverBtn.dispatchEvent(new win.Event('click', { bubbles: true }));
    const hiddenBtn = pop.querySelector('.agy-tab-overflow-item.is-hidden-tab');
    assert.ok(hiddenBtn, 'hidden tab rendered in overflow popover');
    assert.equal(hiddenBtn.getAttribute('data-sidecar-id'), 'porter');
    assert.equal(hiddenBtn._fallbackLabel, 'Plugin Porter');

    // notifyAgent falls back to __ANTIGRAVITY_SIDECAR_CONFIG__.conversationId when window.sidecar is absent
    const notifyBodies = [];
    const origFetch = win.fetch;
    win.fetch = async (u, init) => {
      if (String(u).includes('/api/notify')) {
        notifyBodies.push(JSON.parse(init?.body || '{}'));
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return origFetch(u, init);
    };
    ctx.fetch = win.fetch;
    await win.Hangar.notifyAgent('hello from 2.38 blob');
    assert.equal(notifyBodies[0]?.conversationId, 'conv-hangar-blob');

    // PatchedES (readyState === 2) in SafeContentFrame never triggers POST ./api/events/close
    let closePosted = false;
    win.EventSource = function PatchedES() {
      return { readyState: 2, close() {}, addEventListener() {} };
    };
    ctx.EventSource = win.EventSource;
    win.fetch = async (u, init) => {
      if (String(u).includes('/close')) closePosted = true;
      return origFetch(u, init);
    };
    ctx.fetch = win.fetch;
    const deadSub = win.Hangar.subscribeStateSyncEvents({ onStateEvent() {} });
    deadSub.close();
    assert.equal(closePosted, false);
    delete globalThis.Hangar;
    delete globalThis.AgyShell;
    delete globalThis.AgyUI;
  });

  it('VF-23: reconcileIframeDeck prunes orphaned iframes and childDynamicTitles when sidecars disappear from state.sidecars', () => {
    const msgListeners = [];
    const createdFrames = [];
    const document = {
      createElement() {
        const frame = {
          ...fakeElement(),
          contentWindow: { postMessage() {} },
          removed: false,
          addEventListener() {},
          remove() {
            this.removed = true;
          },
        };
        createdFrames.push(frame);
        return frame;
      },
      querySelectorAll: () => [],
    };
    const window = {
      innerHeight: 800,
      location: { origin: 'http://127.0.0.1:51000', href: 'http://127.0.0.1:51000/', search: '' },
      addEventListener: (ev, fn) => {
        if (ev === 'message') msgListeners.push(fn);
      },
    };
    const ctx = vm.createContext({ window, document, URL, setTimeout, clearTimeout });
    for (const rel of ['core.js', 'components/tab-bar.js', 'components/iframe-deck.js']) {
      vm.runInContext(readFileSync(join(UI_DIR, rel), 'utf8'), ctx, { filename: rel });
    }
    window.Hangar.initPostMessageRelayBridge();
    window.Hangar.initPostMessageRelayBridge(); // idempotency check: must not double-register message listener
    const els = {
      mainViewport: fakeElement(),
      splitDividerGroup: fakeElement(),
      storeView: fakeElement(),
      emptyTopState: fakeElement(),
      emptyDeckState: fakeElement(),
    };
    window.Hangar.reconcileIframeDeck({
      state: {
        layout: { pinnedTopSidecarId: 'ephemeral-plug/pane', topSplitTabIds: ['ephemeral-plug/pane'] },
        sidecars: [
          {
            sidecarId: 'ephemeral-plug/pane',
            displayName: 'Ephemeral Pane',
            matchesWorkspace: true,
            isRunning: true,
            iframeUrl: 'http://127.0.0.1:51077/',
          },
          {
            sidecarId: 'keep-alive',
            displayName: 'Keep Alive',
            matchesWorkspace: true,
            isRunning: true,
            iframeUrl: 'http://127.0.0.1:51078/',
          },
        ],
      },
      els,
    });
    assert.equal(createdFrames.length, 2);
    const [ephemeralFrame, keepFrame] = createdFrames;
    msgListeners.forEach((fn) =>
      fn({
        source: ephemeralFrame.contentWindow,
        origin: 'http://127.0.0.1:51077',
        data: { type: 'set-tab-title', payload: { title: 'Ephemeral · Active' } },
      }),
    );
    assert.equal(window.Hangar.getChildDynamicTitle('ephemeral-plug/pane'), 'Ephemeral · Active');

    // Sidecar is uninstalled and disappears completely from state.sidecars
    window.Hangar.reconcileIframeDeck({
      state: {
        layout: { pinnedTopSidecarId: 'keep-alive', topSplitTabIds: ['keep-alive'] },
        sidecars: [
          {
            sidecarId: 'keep-alive',
            displayName: 'Keep Alive',
            matchesWorkspace: true,
            isRunning: true,
            iframeUrl: 'http://127.0.0.1:51078/',
          },
        ],
      },
      els,
    });
    assert.equal(ephemeralFrame.removed, true, 'uninstalled sidecar iframe must be removed from DOM');
    assert.equal(keepFrame.removed, false, 'remaining sidecar iframe stays mounted');
    assert.equal(window.Hangar.getChildDynamicTitle('ephemeral-plug/pane'), '', 'dynamic title must be pruned');
  });

  it('defaults Hangar.subscribeStateSyncEvents to immediate: true when delegating to a 2.38.0 AgyShell implementation', () => {
    const seenOpts = [];
    const window = {
      location: { origin: 'http://127.0.0.1:51000', href: 'http://127.0.0.1:51000/', search: '' },
      AgyShell: {
        setTabTitle: () => true,
        subscribeStateSyncEvents: (optionsOrFn, maybeOpts) => {
          const resolved =
            typeof optionsOrFn === 'function'
              ? { ...maybeOpts, onStateEvent: optionsOrFn }
              : optionsOrFn || {};
          seenOpts.push(resolved);
          return { close() {}, isVisible: () => true };
        },
      },
    };
    const ctx = vm.createContext({ window, document: { querySelectorAll: () => [] }, URL });
    vm.runInContext(readFileSync(join(UI_DIR, 'core.js'), 'utf8'), ctx, { filename: 'core.js' });

    window.Hangar.subscribeStateSyncEvents({ onStateEvent() {} });
    window.Hangar.subscribeStateSyncEvents(() => {}, { pauseWhenHidden: false });
    window.Hangar.subscribeStateSyncEvents({ immediate: false, onStateEvent() {} });

    assert.equal(seenOpts.length, 3);
    assert.equal(seenOpts[0].immediate, true);
    assert.equal(seenOpts[1].immediate, true);
    assert.equal(seenOpts[1].pauseWhenHidden, false);
    assert.equal(seenOpts[2].immediate, false, 'caller-specified immediate: false must still be respected');
  });

  it('2.39.0 iframe-deck relays close-conversation/replace-artifact-comment and broadcasts/replays host-keybindings-change + artifact-comment-removed', () => {
    const msgListeners = [];
    const parentPosts = [];
    const createdFrames = [];
    const hostParent = {
      postMessage: (data) => parentPosts.push(data),
    };
    const document = {
      createElement() {
        const loadListeners = [];
        const childPosts = [];
        const frame = {
          ...fakeElement(),
          childPosts,
          loadListeners,
          contentWindow: { postMessage: (data) => childPosts.push(data) },
          addEventListener(ev, fn) {
            if (ev === 'load') loadListeners.push(fn);
          },
          remove() {},
        };
        createdFrames.push(frame);
        return frame;
      },
      querySelectorAll: () => [],
    };
    const window = {
      parent: hostParent,
      innerHeight: 800,
      location: { origin: 'http://127.0.0.1:51000', href: 'http://127.0.0.1:51000/', search: '' },
      addEventListener: (ev, fn) => {
        if (ev === 'message') msgListeners.push(fn);
      },
    };
    const ctx = vm.createContext({ window, document, URL, setTimeout, clearTimeout });
    for (const rel of ['core.js', 'components/tab-bar.js', 'components/iframe-deck.js']) {
      vm.runInContext(readFileSync(join(UI_DIR, rel), 'utf8'), ctx, { filename: rel });
    }
    window.Hangar.initPostMessageRelayBridge();
    window.Hangar.initPostMessageRelayBridge(); // idempotency check: must not double-register message listener

    // Host sends host-keybindings-change before child mounts -> cached & replayed on child load
    const kbEvent = {
      type: 'host-keybindings-change',
      payload: { chords: [{ key: 'k', ctrl: true, alt: false, shift: false, meta: false }] },
    };
    msgListeners.forEach((fn) => fn({ source: hostParent, origin: 'file://', data: kbEvent }));

    const els = {
      mainViewport: fakeElement(),
      splitDividerGroup: fakeElement(),
      storeView: fakeElement(),
      emptyTopState: fakeElement(),
      emptyDeckState: fakeElement(),
    };
    window.Hangar.reconcileIframeDeck({
      state: {
        layout: { pinnedTopSidecarId: 'antigravity-notes', topSplitTabIds: ['antigravity-notes'] },
        sidecars: [
          {
            sidecarId: 'antigravity-notes',
            displayName: 'Notes',
            matchesWorkspace: true,
            isRunning: true,
            iframeUrl: 'http://127.0.0.1:51099/',
          },
        ],
      },
      els,
    });
    assert.equal(createdFrames.length, 1);
    const notesFrame = createdFrames[0];
    notesFrame.loadListeners.forEach((fn) => fn());
    assert.equal(
      notesFrame.childPosts.some((m) => m.type === 'host-keybindings-change'),
      true,
      'child iframe load must replay cached host-keybindings-change',
    );

    // Host broadcasts artifact-comment-removed to mounted child frames
    msgListeners.forEach((fn) =>
      fn({ source: hostParent, origin: 'file://', data: { type: 'artifact-comment-removed', payload: { id: 'notes:1' } } }),
    );
    assert.equal(
      notesFrame.childPosts.some((m) => m.type === 'artifact-comment-removed' && m.payload?.id === 'notes:1'),
      true,
    );

    // Child relays close-conversation & replace-artifact-comment up to host parent
    for (const msg of [
      { type: 'close-conversation' },
      { type: 'replace-artifact-comment', payload: { id: 'notes:1', uri: 'file:///a.md', comment: 'updated' } },
      { type: 'add-artifact-comment', payload: { id: 'notes:1', uri: 'file:///a.md', comment: 'init', fallbackConversationId: 'conv-1' } },
    ]) {
      msgListeners.forEach((fn) =>
        fn({ source: notesFrame.contentWindow, origin: 'http://127.0.0.1:51099', data: msg }),
      );
    }
    assert.equal(parentPosts.length, 3);
    assert.equal(parentPosts[0].type, 'close-conversation');
    assert.equal(parentPosts[1].type, 'replace-artifact-comment');
    assert.equal(parentPosts[2].payload.fallbackConversationId, 'conv-1');

    // 2.41.3 + M-8/L-1: child relays remove-artifact-comment (untrimmed id + namespaced per child frame),
    // open-external, and connect-plugin with strict payload sanitization, and routes artifact-comment-removed back only to owner
    assert.match(parentPosts[1].payload.id, /^hf\d+:notes:1$/);
    const notesHostId = parentPosts[2].payload.id;
    assert.match(notesHostId, /^hf\d+:notes:1$/);
    notesFrame.childPosts.length = 0;
    msgListeners.forEach((fn) =>
      fn({ source: hostParent, origin: 'file://', data: { type: 'artifact-comment-removed', payload: { id: notesHostId } } }),
    );
    assert.equal(
      notesFrame.childPosts.some((m) => m.type === 'artifact-comment-removed' && m.payload?.id === 'notes:1'),
      true,
      'namespaced host removal must strip prefix and deliver raw id to owning child frame',
    );

    parentPosts.length = 0;
    for (const msg of [
      { type: 'remove-artifact-comment', payload: { id: '  notes:1  ' } },
      { type: 'remove-artifact-comment', payload: { id: '   ' } },
      { type: 'remove-artifact-comment', payload: { id: 'x'.repeat(129) } },
      { type: 'open-external', payload: { url: 'https://example.com/guide?a=1' } },
      { type: 'open-external', payload: { url: 'javascript:alert(1)' } },
      { type: 'open-external', payload: { url: 'https://user:secret@example.com/' } },
      { type: 'connect-plugin', payload: { pluginIds: ['alpha-1', 'alpha-1', 'BAD!', 'beta_2', 'gamma', 'delta', 'epsilon'] } },
      { type: 'connect-plugin', payload: { pluginIds: ['INVALID!'] } },
    ]) {
      msgListeners.forEach((fn) =>
        fn({ source: notesFrame.contentWindow, origin: 'http://127.0.0.1:51099', data: msg }),
      );
    }
    assert.equal(parentPosts.length, 3);
    assert.equal(parentPosts[0].type, 'remove-artifact-comment');
    assert.match(parentPosts[0].payload.id, /^hf\d+:  notes:1  $/);
    assert.deepEqual(JSON.parse(JSON.stringify(parentPosts.slice(1))), [
      { type: 'open-external', payload: { url: 'https://example.com/guide?a=1' } },
      { type: 'connect-plugin', payload: { pluginIds: ['alpha-1', 'beta_2', 'gamma', 'delta'] } },
    ]);

    // 2.42.0: bidirectional open-host-route <-> open-host-route-result relay with per-frame requestId namespacing,
    // 128-char cap protection, cross-tab isolation, and immediate handled:false rejection for hidden/unfocused tabs & bad paths
    window.Hangar.reconcileIframeDeck({
      state: {
        layout: {
          pinnedTopSidecarId: 'antigravity-notes',
          topSplitTabIds: ['antigravity-notes', 'context-monitor'],
        },
        sidecars: [
          {
            sidecarId: 'antigravity-notes',
            displayName: 'Notes',
            matchesWorkspace: true,
            isRunning: true,
            iframeUrl: 'http://127.0.0.1:51099/',
          },
          {
            sidecarId: 'context-monitor',
            displayName: 'Context Monitor',
            matchesWorkspace: true,
            isRunning: true,
            iframeUrl: 'http://127.0.0.1:51100/',
          },
        ],
      },
      els,
    });
    assert.equal(createdFrames.length, 2);
    const cmFrame = createdFrames[1];
    assert.equal(notesFrame.dataset.visible, '1');
    assert.equal(cmFrame.dataset.visible, '0');

    // 1) Hidden background tab (cmFrame) gets immediate handled:false without forwarding to hostParent
    parentPosts.length = 0;
    cmFrame.childPosts.length = 0;
    msgListeners.forEach((fn) =>
      fn({
        source: cmFrame.contentWindow,
        origin: 'http://127.0.0.1:51100',
        data: { type: 'open-host-route', payload: { requestId: 'req-1', path: '/settings' } },
      }),
    );
    assert.equal(parentPosts.length, 0, 'hidden background tab must not forward open-host-route to host');
    assert.deepEqual(JSON.parse(JSON.stringify(cmFrame.childPosts)), [
      { type: 'open-host-route-result', payload: { requestId: 'req-1', handled: false } },
    ]);

    // 2) Invalid paths (incl. ? query) or unfocused document.body on visible tab reply handled:false immediately without forwarding to hostParent
    document.activeElement = document.body;
    notesFrame.childPosts.length = 0;
    msgListeners.forEach((fn) =>
      fn({
        source: notesFrame.contentWindow,
        origin: 'http://127.0.0.1:51099',
        data: { type: 'open-host-route', payload: { requestId: 'unfocused-body', path: '/settings' } },
      }),
    );
    assert.equal(parentPosts.length, 0, 'unfocused visible tab (activeElement=document.body) must not hijack host navigation');
    assert.equal(notesFrame.childPosts[0]?.payload?.handled, false);

    document.activeElement = notesFrame;
    notesFrame.childPosts.length = 0;
    for (const badPath of ['//evil.com', '/foo#bar', '/foo\\bar', '/settings?tab=1', 'settings', '']) {
      msgListeners.forEach((fn) =>
        fn({
          source: notesFrame.contentWindow,
          origin: 'http://127.0.0.1:51099',
          data: { type: 'open-host-route', payload: { requestId: 'bad-req', path: badPath } },
        }),
      );
    }
    assert.equal(parentPosts.length, 0);
    assert.equal(notesFrame.childPosts.length, 6);
    assert.ok(notesFrame.childPosts.every((m) => m.payload.handled === false && m.payload.requestId === 'bad-req'));

    // 3) Split view with two visible tabs: unfocused tab rejected when document.activeElement points to sibling tab;
    //    focused tab with 128-char child requestId compacts to <= 128-char namespaced host requestId and routes reply only to owner
    window.Hangar.reconcileIframeDeck({
      state: {
        layout: {
          splitViewEnabled: true,
          pinnedTopSidecarId: 'antigravity-notes',
          topSplitTabIds: ['antigravity-notes'],
          bottomSplitTabIds: ['context-monitor'],
        },
        bottomActiveTabId: 'context-monitor',
        sidecars: [
          {
            sidecarId: 'antigravity-notes',
            displayName: 'Notes',
            matchesWorkspace: true,
            isRunning: true,
            iframeUrl: 'http://127.0.0.1:51099/',
          },
          {
            sidecarId: 'context-monitor',
            displayName: 'Context Monitor',
            matchesWorkspace: true,
            isRunning: true,
            iframeUrl: 'http://127.0.0.1:51100/',
          },
        ],
      },
      els,
    });
    assert.equal(cmFrame.dataset.visible, '1');
    document.activeElement = notesFrame;
    cmFrame.childPosts.length = 0;
    msgListeners.forEach((fn) =>
      fn({
        source: cmFrame.contentWindow,
        origin: 'http://127.0.0.1:51100',
        data: { type: 'open-host-route', payload: { requestId: 'shared-1', path: '/customizations' } },
      }),
    );
    assert.equal(parentPosts.length, 0, 'unfocused split-pane sibling must not hijack host navigation');
    assert.equal(cmFrame.childPosts[0]?.payload?.handled, false);

    notesFrame.childPosts.length = 0;
    cmFrame.childPosts.length = 0;
    const maxLenChildReqId = 'r'.repeat(128);
    msgListeners.forEach((fn) =>
      fn({
        source: notesFrame.contentWindow,
        origin: 'http://127.0.0.1:51099',
        data: { type: 'open-host-route', payload: { requestId: maxLenChildReqId, path: '/customizations' } },
      }),
    );
    assert.equal(parentPosts.length, 1);
    assert.equal(parentPosts[0].type, 'open-host-route');
    assert.equal(parentPosts[0].payload.path, '/customizations');
    const hostRouteReqId = parentPosts[0].payload.requestId;
    assert.match(hostRouteReqId, /^hf\d+:r\d+$/);
    assert.ok(hostRouteReqId.length <= 128);

    msgListeners.forEach((fn) =>
      fn({
        source: hostParent,
        origin: 'file://',
        data: { type: 'open-host-route-result', payload: { requestId: hostRouteReqId, handled: true } },
      }),
    );
    assert.deepEqual(JSON.parse(JSON.stringify(notesFrame.childPosts)), [
      { type: 'open-host-route-result', payload: { requestId: maxLenChildReqId, handled: true } },
    ]);
    assert.equal(cmFrame.childPosts.length, 0, 'host route result must never leak to sibling frames');

    // 4) Per-frame pending cap (4): a noisy tab flooding 10 requests cannot evict an in-flight request from another tab
    parentPosts.length = 0;
    notesFrame.childPosts.length = 0;
    cmFrame.childPosts.length = 0;
    document.activeElement = notesFrame;
    msgListeners.forEach((fn) =>
      fn({
        source: notesFrame.contentWindow,
        origin: 'http://127.0.0.1:51099',
        data: { type: 'open-host-route', payload: { requestId: 'notes-keep-alive', path: '/settings' } },
      }),
    );
    const notesKeepHostId = parentPosts[0].payload.requestId;

    document.activeElement = cmFrame;
    for (let i = 0; i < 10; i++) {
      msgListeners.forEach((fn) =>
        fn({
          source: cmFrame.contentWindow,
          origin: 'http://127.0.0.1:51100',
          data: { type: 'open-host-route', payload: { requestId: `flood-${i}`, path: '/plugins' } },
        }),
      );
    }
    // 4 forwarded from cmFrame + 1 from notesFrame = 5 parent posts; remaining 6 rejected immediately on cmFrame
    assert.equal(parentPosts.length, 5);
    assert.equal(cmFrame.childPosts.length, 6);
    assert.ok(cmFrame.childPosts.every((m) => m.payload.handled === false));
    assert.equal(notesFrame.childPosts.length, 0, 'sibling flood must not evict notesFrame pending route');

    msgListeners.forEach((fn) =>
      fn({
        source: hostParent,
        origin: 'file://',
        data: { type: 'open-host-route-result', payload: { requestId: notesKeepHostId, handled: true } },
      }),
    );
    assert.deepEqual(JSON.parse(JSON.stringify(notesFrame.childPosts)), [
      { type: 'open-host-route-result', payload: { requestId: 'notes-keep-alive', handled: true } },
    ]);
  });
});
