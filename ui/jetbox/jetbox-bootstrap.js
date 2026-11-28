(() => {
  window.process = window.process || { env: { NODE_ENV: 'production' } };
  if (!window.process.platform) {
    const ua = navigator.userAgent || '';
    if (ua.includes('Windows')) {
      window.process.platform = 'win32';
    } else if (ua.includes('Mac')) {
      window.process.platform = 'darwin';
    } else {
      window.process.platform = 'linux';
    }
  }

  const params = window.__HANGAR_JETBOX_PARAMS__ || {};
  const mode = params.mode || 'terminal';
  const cascadeId = params.cascadeId || '';
  const terminalId = params.terminalId || '';
  const quoteDirUri = params.quoteDirUri || '';
  const uiToken = params.uiToken || '';
  const safeTheme = params.safeTheme === 'light' ? 'light' : 'dark';
  const themeQuery = params.themeQuery || ('hostTheme=' + safeTheme + '&defaultThemeMode=' + safeTheme + '&useWebSocket=false');
  const CHAT_MENDEL_FLAGS = [
    'enable-aux-pane-redesign',
    'enable-split-view',
    'enable-conversation-selection-quoting',
    'enable-conversation-forking',
    'enable-new-themes',
    'enable-plugins',
    'enable-plugin-auth',
    'enable-marketplace-card-status',
    'enable-audio-transcription',
    'enable-sidecars',
    'enable-ui-sidecars',
    'markdown-table-v2',
    'enable-notebook-rendering',
  ];
  const TERM_MENDEL_FLAGS = [
    'enable-jetbox-terminal-v2',
    'enable-aux-pane-redesign',
    'enable-split-view',
    'enable-new-themes',
  ];

  let userFocusAllowed = false;
  ['pointerdown', 'mousedown', 'keydown'].forEach((ev) => {
    window.addEventListener?.(ev, () => {
      userFocusAllowed = true;
    }, true);
  });
  window.addEventListener?.('blur', () => {
    userFocusAllowed = false;
  });

  const canStealFocus = () => {
    try {
      if (window.parent?.document?.querySelector?.('.agy-rename-input')) {
        return false;
      }
      return Boolean(
        userFocusAllowed ||
        document.hasFocus?.() ||
        window.parent?.document?.hasFocus?.()
      );
    } catch {
      return Boolean(userFocusAllowed || document.hasFocus?.());
    }
  };

  if (window.HTMLElement?.prototype?.focus) {
    const origFocus = window.HTMLElement.prototype.focus;
    window.HTMLElement.prototype.focus = function (...args) {
      if (canStealFocus()) {
        return origFocus.apply(this, args);
      }
    };
  }
  if (typeof window.focus === 'function') {
    const origWinFocus = window.focus.bind(window);
    window.focus = function (...args) {
      if (canStealFocus()) {
        return origWinFocus(...args);
      }
    };
  }

  if (uiToken && typeof window.Worker === 'function') {
    const OrigWorker = window.Worker;
    window.Worker = function PatchedWorker(scriptURL, options) {
      let nextUrl = String(scriptURL || '');
      try {
        const u = new URL(nextUrl, window.location.origin);
        const winOrigin = String(window.location.origin || '');
        const customOrigin = u.origin === 'null' ? (u.protocol + '//' + u.host) : u.origin;
        if (u.protocol !== 'blob:' && u.protocol !== 'data:' && customOrigin === winOrigin && !u.searchParams.has('token')) {
          u.searchParams.set('token', uiToken);
          nextUrl = u.pathname + u.search + u.hash;
        }
      } catch {}
      return new OrigWorker(nextUrl, options);
    };
    window.Worker.prototype = OrigWorker.prototype;
  }

  if (typeof window.WebSocket === 'function') {
    const OrigWebSocket = window.WebSocket;
    const makeClosedWebSocketStub = (rawUrl) => {
      const listeners = { open: [], message: [], error: [], close: [] };
      let closed = false;
      const stub = {
        url: String(rawUrl || ''),
        readyState: 0,
        bufferedAmount: 0,
        extensions: '',
        protocol: '',
        binaryType: 'blob',
        CONNECTING: 0,
        OPEN: 1,
        CLOSING: 2,
        CLOSED: 3,
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        addEventListener(type, fn) {
          if (listeners[type] && typeof fn === 'function') {
            listeners[type].push(fn);
          }
        },
        removeEventListener(type, fn) {
          const arr = listeners[type];
          if (!arr) return;
          const idx = arr.indexOf(fn);
          if (idx >= 0) {
            arr.splice(idx, 1);
          }
        },
        dispatchEvent(ev) {
          const type = String(ev?.type || '');
          const handler = stub['on' + type];
          if (typeof handler === 'function') {
            handler.call(stub, ev);
          }
          for (const fn of [...(listeners[type] || [])]) {
            fn.call(stub, ev);
          }
          return true;
        },
        send() {},
        close() {
          closed = true;
          stub.readyState = 3;
        },
      };
      setTimeout(() => {
        if (closed) return;
        closed = true;
        stub.readyState = 3;
        const errEv = { type: 'error', target: stub, currentTarget: stub };
        if (typeof stub.onerror === 'function') {
          try {
            stub.onerror.call(stub, errEv);
          } catch {}
        }
        for (const fn of [...listeners.error]) {
          try {
            fn.call(stub, errEv);
          } catch {}
        }
        const closeEv = {
          type: 'close',
          code: 1006,
          reason: '',
          wasClean: false,
          target: stub,
          currentTarget: stub,
        };
        if (typeof stub.onclose === 'function') {
          try {
            stub.onclose.call(stub, closeEv);
          } catch {}
        }
        for (const fn of [...listeners.close]) {
          try {
            fn.call(stub, closeEv);
          } catch {}
        }
      }, 0);
      return stub;
    };
    const PatchedWebSocket = function WebSocket(url, protocols) {
      const s = String(url || '');
      if (s.includes('/connect-websocket') || window.location?.protocol === 'plugin:') {
        return makeClosedWebSocketStub(s);
      }
      try {
        return protocols !== undefined ? new OrigWebSocket(url, protocols) : new OrigWebSocket(url);
      } catch {
        return makeClosedWebSocketStub(s);
      }
    };
    PatchedWebSocket.CONNECTING = 0;
    PatchedWebSocket.OPEN = 1;
    PatchedWebSocket.CLOSING = 2;
    PatchedWebSocket.CLOSED = 3;
    PatchedWebSocket.prototype = OrigWebSocket.prototype;
    window.WebSocket = PatchedWebSocket;
  }

  let effectiveCascadeId = mode === 'chat'
    ? (cascadeId || 'hangar-sidechat')
    : (terminalId || ((cascadeId && cascadeId !== '_new') ? cascadeId : 'hangar-terminal'));
  const primaryTermId = terminalId ? terminalId.split(',')[0].trim() : '';
  const tabId = primaryTermId ? 'terminal__' + primaryTermId : 'terminal';

  const JETBOX_STATE_OVERLAY_KEY = 'hangar.jetboxStateOverlay.v1';
  let hostLocalStorage = null;

  try {
    const rawLs = window.localStorage;
    hostLocalStorage = rawLs;
    const mem = new Map();
    if (params.hostStorage && typeof params.hostStorage === 'object') {
      for (const [k, v] of Object.entries(params.hostStorage)) {
        if (v !== undefined && v !== null) {
          mem.set(String(k), String(v));
        }
      }
      const rawFontSize = Number(params.hostStorage['jetski.fontSize']);
      if (rawFontSize === 12 || rawFontSize === 16) {
        document.documentElement?.style?.setProperty('--app-font-scale', String(Number((rawFontSize / 14).toFixed(6))));
        document.documentElement?.style?.setProperty('--font-size', `${rawFontSize}px`);
      }
    }
    const isoLs = {
      getItem: (k) => (mem.has(String(k)) ? mem.get(String(k)) : (rawLs?.getItem?.(k) ?? null)),
      setItem: (k, v) => {
        const sk = String(k);
        const sv = String(v);
        mem.set(sk, sv);
        if (sk === JETBOX_STATE_OVERLAY_KEY) {
          try {
            rawLs?.setItem?.(sk, sv);
          } catch {}
        }
      },
      removeItem: (k) => {
        const sk = String(k);
        mem.delete(sk);
        if (sk === JETBOX_STATE_OVERLAY_KEY) {
          try {
            rawLs?.removeItem?.(sk);
          } catch {}
        }
      },
      clear: () => {
        mem.clear();
      },
    };
    Object.defineProperty(window, 'localStorage', { value: isoLs, configurable: true });
    window.localStorage.setItem(
      'jetski.developer.customFlagOverrides',
      JSON.stringify(
        mode === 'chat'
          ? Object.fromEntries(CHAT_MENDEL_FLAGS.map((k) => [k, true]))
          : {
              ...Object.fromEntries(TERM_MENDEL_FLAGS.map((k) => [k, true])),
              'enable-bottom-terminal-panel': false,
            }
      )
    );
    if (mode === 'chat') {
      const v1Chat = {
        isPaneOpen: false,
        activeTabId: '',
        tabs: [],
        persistentTabState: {},
      };
      window.localStorage.setItem(
        'aux-pane-session',
        JSON.stringify({
          conversationPanes: { [effectiveCascadeId]: v1Chat },
          newConversationPanes: {},
          homePane: v1Chat,
          conversationScopeProviders: {},
        })
      );
      window.localStorage.setItem(
        'aux-pane-v2-session',
        JSON.stringify({
          version: 1,
          conversationPanes: { [effectiveCascadeId]: { tabs: [], activeTabId: undefined } },
          newConversationPanes: {},
        })
      );
    } else {
      const v1Pane = {
        isPaneOpen: true,
        activeTabId: 'terminal',
        tabs: [],
        persistentTabState: {
          terminal: {
            conversationId: effectiveCascadeId,
            activeTerminalUuid: primaryTermId || terminalId,
          },
        },
      };
      window.localStorage.setItem(
        'aux-pane-session',
        JSON.stringify({
          conversationPanes: { [effectiveCascadeId]: v1Pane },
          newConversationPanes: {},
          homePane: v1Pane,
          conversationScopeProviders: { [effectiveCascadeId]: ['terminal'] },
        })
      );
      window.localStorage.setItem(
        'aux-pane-v2-session',
        JSON.stringify({
          version: 1,
          conversationPanes: { [effectiveCascadeId]: { tabs: [], activeTabId: tabId } },
          newConversationPanes: {},
        })
      );
    }
  } catch {}

  if (typeof window.ResizeObserver === 'function') {
    const OrigRO = window.ResizeObserver;
    window.ResizeObserver = class extends OrigRO {
      constructor(cb) {
        super((entries, obs) => {
          if ((Number(window.innerWidth) || 0) < 40 || (Number(window.innerHeight) || 0) < 24) {
            return;
          }
          const valid = entries.filter(
            (e) => (e?.contentRect?.width || 0) >= 40 && (e?.contentRect?.height || 0) >= 24
          );
          if (valid.length) {
            cb(valid, obs);
          }
        });
      }
    };
  }

  try {
    const routeSuffix = mode === 'chat'
      ? '?' + themeQuery
      : '?tab=' + encodeURIComponent(tabId) + '&' + themeQuery;
    history.replaceState(null, '', '/c/' + encodeURIComponent(effectiveCascadeId) + routeSuffix);
  } catch {}

  function getPathnameCascadeId(customUrl) {
    let p = String(window.location?.pathname || '');
    if (typeof customUrl === 'string' && customUrl) {
      try {
        p = new URL(customUrl, window.location?.origin || 'http://127.0.0.1').pathname;
      } catch {
        p = customUrl.split('?')[0];
      }
    }
    if (!p.startsWith('/c/')) return '';
    const raw = p.slice(3).split('/')[0] || '';
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }

  if (uiToken) {
    const decorateArtifactSrc = (val) => {
      const s = typeof val === 'string' ? val : '';
      if (!s.startsWith('/static/artifacts/') || /[?&]token=/.test(s)) return val;
      const sep = s.includes('?') ? '&' : '?';
      return s + sep + 'token=' + encodeURIComponent(uiToken);
    };
    if (window.Element?.prototype?.setAttribute) {
      const origSetAttr = window.Element.prototype.setAttribute;
      window.Element.prototype.setAttribute = function patchedSetAttr(name, val) {
        const nextVal = String(name || '').toLowerCase() === 'src' ? decorateArtifactSrc(val) : val;
        return origSetAttr.call(this, name, nextVal);
      };
    }
    if (window.HTMLImageElement?.prototype) {
      const desc = Object.getOwnPropertyDescriptor(window.HTMLImageElement.prototype, 'src');
      if (desc?.set && desc?.get) {
        Object.defineProperty(window.HTMLImageElement.prototype, 'src', {
          configurable: true,
          enumerable: desc.enumerable,
          get: desc.get,
          set(val) {
            desc.set.call(this, decorateArtifactSrc(val));
          },
        });
      }
    }
  }

  if (window.customElements) {
    const origDefine = window.customElements.define;
    window.customElements.define = (n, c, o) => {
      if (!window.customElements.get(n)) {
        origDefine.call(window.customElements, n, c, o);
      }
    };
  }

  let hangarPaneHidden = false;
  let rafFallbackCount = 0;
  const isJetboxHidden = () =>
    Boolean(document.hidden || hangarPaneHidden || (Number(window.innerWidth) || 0) <= 0);
  const isJetboxPaused = () => Boolean(document.hidden || hangarPaneHidden);
  const pollWaiters = new Set();
  function waitForNextPoll(ms) {
    return new Promise((resolve) => {
      let timer = null;
      const wake = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        pollWaiters.delete(wake);
        resolve();
      };
      pollWaiters.add(wake);
      timer = setTimeout(wake, ms);
    });
  }
  function wakePollWaiters() {
    for (const wake of [...pollWaiters]) {
      wake();
    }
  }

  const origRaf = window.requestAnimationFrame?.bind(window);
  const origCaf = window.cancelAnimationFrame?.bind(window);
  if (origRaf) {
    const rafMap = new Map();
    let nextRafId = 0x40000000;
    window.requestAnimationFrame = (cb) => {
      if (!isJetboxHidden() || hangarPaneHidden || rafFallbackCount >= 30) {
        return origRaf(cb);
      }
      rafFallbackCount += 1;
      const id = nextRafId++;
      let done = false;
      const run = (ts) => {
        if (done) return;
        done = true;
        const entry = rafMap.get(id);
        rafMap.delete(id);
        if (entry?.nId && origCaf) {
          origCaf(entry.nId);
        }
        if (entry?.tId) {
          clearTimeout(entry.tId);
        }
        cb(ts);
      };
      const entry = { nId: 0, tId: 0 };
      rafMap.set(id, entry);
      entry.nId = origRaf(run);
      if (!done) {
        entry.tId = setTimeout(() => run(window.performance?.now?.() || Date.now()), 20);
      }
      return id;
    };
    window.cancelAnimationFrame = (id) => {
      const entry = rafMap.get(id);
      if (entry) {
        rafMap.delete(id);
        if (entry.nId && origCaf) {
          origCaf(entry.nId);
        }
        if (entry.tId) {
          clearTimeout(entry.tId);
        }
      } else if (origCaf) {
        origCaf(id);
      }
    };
  }

  let savedThemeVars = null;
  let currentTermTitle = '';
  const clearPreloadFontOverride = () => {
    if (document.body?.hasAttribute?.('data-agy-font') && document.body.style?.fontFamily) {
      document.body.style.fontFamily = '';
    }
  };
  document.addEventListener?.('DOMContentLoaded', () => setTimeout(clearPreloadFontOverride, 0));
  const applySavedTheme = () => {
    clearPreloadFontOverride();
    if (!savedThemeVars || !document.documentElement) return;
    if (document.body?.hasAttribute?.('data-agy-theme')) return;
    for (const [k, v] of Object.entries(savedThemeVars)) {
      if (v) {
        document.documentElement.style.setProperty(k, v);
      }
    }
  };
  const postToParent = (type, payload) => {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type, payload }, '*');
    }
  };
  const matchAuxTabCycleShortcut = (e) => {
    if (!e || typeof e !== 'object') return 0;
    if (e.altKey || e.getModifierState?.('AltGraph')) return 0;
    const key = String(e.key || '');
    const code = String(e.code || '');
    if ((key === 'Tab' || code === 'Tab') && e.ctrlKey && !e.metaKey) {
      return e.shiftKey ? -1 : 1;
    }
    const isMac = window.process?.platform === 'darwin' || /mac|iphone|ipad|ipod/i.test(String(navigator?.platform || navigator?.userAgent || ''));
    const hasPrimaryMod = isMac ? Boolean(e.metaKey) && !e.ctrlKey : Boolean(e.ctrlKey) && !e.metaKey;
    if (hasPrimaryMod && e.shiftKey) {
      if (code === 'Period' || key === '>' || key === '.') return 1;
      if (code === 'Comma' || key === '<' || key === ',') return -1;
    }
    return 0;
  };
  window.addEventListener?.(
    'keydown',
    (e) => {
      if (!window.parent || window.parent === window) return;
      const dir = matchAuxTabCycleShortcut(e);
      if (!dir) return;
      e.preventDefault?.();
      e.stopPropagation?.();
      e.stopImmediatePropagation?.();
      postToParent('agy:shortcut-forwarded', {
        dir,
        repeat: Boolean(e.repeat),
        mode,
        terminalId,
        cascadeId: effectiveCascadeId,
      });
    },
    true,
  );
  const nativeFetch = window.fetch.bind(window);
  const sidecarFetch = () => (url, opts = {}) => {
    const fn = window.sidecar?.fetch || nativeFetch;
    const headers = {
      ...(opts.headers || {}),
      ...(uiToken ? { 'X-Sidecar-Token': uiToken } : {}),
    };
    return fn(url, { ...opts, headers });
  };
  const LS_PREFIX = '/exa.language_server_pb.LanguageServerService/';
  const GRPC_WEB_HEADERS = { 'Content-Type': 'application/grpc-web+json' };
  const hostUserSettings =
    params.userSettings && typeof params.userSettings === 'object' ? params.userSettings : {};
  const STATE_STUB = {
    appState: { agentOnboardingCompleted: 2 },
    userConfig: {
      userSettings: {
        ...hostUserSettings,
        themeMode: safeTheme === 'light' ? 2 : 1,
      },
    },
  };

  function encodeConnectFrame(obj, flags = 0) {
    const text = typeof obj === 'string' ? obj : JSON.stringify(obj ?? {});
    const bytes = new TextEncoder().encode(text);
    const frame = new Uint8Array(5 + bytes.length);
    frame[0] = flags & 0xff;
    new DataView(frame.buffer).setUint32(1, bytes.length, false);
    frame.set(bytes, 5);
    return frame;
  }

  const encodeGrpcTrailer = (status = 0) => encodeConnectFrame('grpc-status: ' + status + '\r\n', 0x80);

  function makeGrpcUnaryResponse(obj) {
    const data = encodeConnectFrame(obj, 0);
    const trailer = encodeGrpcTrailer(0);
    const out = new Uint8Array(data.length + trailer.length);
    out.set(data, 0);
    out.set(trailer, data.length);
    return new window.Response(out, { status: 200, headers: GRPC_WEB_HEADERS });
  }

  const makeGrpcStreamResponse = (initialFrames = []) =>
    new window.Response(
      new ReadableStream({
        start(c) {
          for (const f of initialFrames) {
            c.enqueue(encodeConnectFrame(f, 0));
          }
        },
      }),
      { status: 200, headers: GRPC_WEB_HEADERS }
    );

  function decodeConnectRequest(body) {
    if (!body) return {};
    if (typeof body === 'string') {
      try {
        return JSON.parse(body);
      } catch {
        return {};
      }
    }
    try {
      const u8 = body instanceof Uint8Array
        ? body
        : new Uint8Array(body.buffer || body, body.byteOffset || 0, body.byteLength ?? body.length);
      const jsonSlice = u8.length >= 5 && u8[0] === 0
        ? u8.subarray(5, 5 + new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getUint32(1, false))
        : u8;
      return JSON.parse(new TextDecoder().decode(jsonSlice));
    } catch {
      return {};
    }
  }

  function createTerminalConnectStream(reqTerminalId) {
    let afterSeq = 0;
    let cancelled = false;
    let lastTitle = '';
    let lastCwd = '';
    let idlePolls = 0;
    return new ReadableStream({
      async start(controller) {
        while (!cancelled) {
          if (isJetboxPaused() && afterSeq > 0) {
            await waitForNextPoll(1500);
            continue;
          }
          let hadChunks = false;
          try {
            const res = await sidecarFetch()('/api/terminal/poll', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ terminalId: reqTerminalId, afterSeq }),
            });
            const data = await res.json();
            const chunks = data.chunks || [];
            hadChunks = chunks.length > 0;
            for (const chunk of chunks) {
              afterSeq = Math.max(afterSeq, chunk.seq || 0);
              if (chunk.outputBase64) {
                controller.enqueue(
                  encodeConnectFrame({ output: chunk.outputBase64, isScrollback: Boolean(chunk.isScrollback) }, 0)
                );
              }
              if (chunk.rawFrame?.title && chunk.rawFrame.title !== lastTitle) {
                lastTitle = chunk.rawFrame.title;
                currentTermTitle = lastTitle;
                controller.enqueue(encodeConnectFrame({ title: lastTitle }, 0));
                postToParent('hangar-jetbox-title-changed', { terminalId: reqTerminalId, title: lastTitle });
              }
              if (chunk.rawFrame?.cwd && chunk.rawFrame.cwd !== lastCwd) {
                lastCwd = chunk.rawFrame.cwd;
                controller.enqueue(encodeConnectFrame({ cwd: lastCwd }, 0));
              }
            }
            if (data.title && data.title !== lastTitle) {
              lastTitle = data.title;
              currentTermTitle = lastTitle;
              controller.enqueue(encodeConnectFrame({ title: data.title }, 0));
              postToParent('hangar-jetbox-title-changed', { terminalId: reqTerminalId, title: data.title });
            }
            if (data.cwd && data.cwd !== lastCwd) {
              lastCwd = data.cwd;
              controller.enqueue(encodeConnectFrame({ cwd: data.cwd }, 0));
            }
            if (data.exited) {
              controller.enqueue(encodeConnectFrame({ exitCode: data.exitCode ?? 0 }, 0));
              controller.enqueue(encodeGrpcTrailer(0));
              controller.close();
              break;
            }
          } catch {}
          idlePolls = hadChunks ? 0 : Math.min(10, idlePolls + 1);
          const delayMs = isJetboxHidden() ? 1500 : (idlePolls >= 4 ? 180 : 45);
          await waitForNextPoll(delayMs);
        }
      },
      cancel() {
        cancelled = true;
      },
    });
  }

  let hasReceivedChatTrajectoryChunk = false;

  function createChatConnectStream(reqBody) {
    let afterSeq = 0;
    let cancelled = false;
    let idlePolls = 0;
    const convId = reqBody?.conversationId || effectiveCascadeId;
    const subId = reqBody?.subscriberId || 'sidechat';
    const verbosity = reqBody?.trajectoryVerbosity ?? 'CLIENT_TRAJECTORY_VERBOSITY_PROD_UI';
    const initialStepsPageBounds = reqBody?.initialStepsPageBounds ?? { startIndex: -50 };
    const initialGeneratorMetadatasPageBounds =
      reqBody?.initialGeneratorMetadatasPageBounds ?? { startIndex: -1 };
    const initialExecutorMetadatasPageBounds =
      reqBody?.initialExecutorMetadatasPageBounds ?? { startIndex: 0, endIndexExclusive: 0 };
    return new ReadableStream({
      async start(controller) {
        while (!cancelled) {
          if (isJetboxPaused() && afterSeq > 0) {
            await waitForNextPoll(1500);
            continue;
          }
          let hadChunks = false;
          try {
            const res = await sidecarFetch()('/api/terminal/chat-poll', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                conversationId: convId,
                subscriberId: subId,
                trajectoryVerbosity: verbosity,
                initialStepsPageBounds,
                initialGeneratorMetadatasPageBounds,
                initialExecutorMetadatasPageBounds,
                ...(reqBody?.enableLatencyTelemetry !== undefined
                  ? { enableLatencyTelemetry: reqBody.enableLatencyTelemetry }
                  : {}),
                ...(reqBody?.disableRehydration !== undefined
                  ? { disableRehydration: reqBody.disableRehydration }
                  : {}),
                afterSeq,
              }),
            });
            const data = await res.json();
            const chunks = data.chunks || [];
            hadChunks = chunks.length > 0;
            if (hadChunks) {
              hasReceivedChatTrajectoryChunk = true;
            }
            for (const chunk of chunks) {
              afterSeq = Math.max(afterSeq, chunk.seq || 0);
              const payload = chunk.rawJson ?? chunk.frameData;
              if (payload) {
                controller.enqueue(encodeConnectFrame(payload, 0));
              }
            }
            if (data.closed) {
              controller.enqueue(encodeGrpcTrailer(0));
              controller.close();
              break;
            }
          } catch {}
          idlePolls = hadChunks ? 0 : Math.min(10, idlePolls + 1);
          const delayMs = isJetboxHidden() ? 1500 : (idlePolls >= 4 ? 180 : 45);
          await waitForNextPoll(delayMs);
        }
      },
      cancel() {
        cancelled = true;
      },
    });
  }

  const isRunningSummaryStatus = (st) =>
    st === 2 ||
    st === 3 ||
    st === 4 ||
    st === 'CASCADE_RUN_STATUS_RUNNING' ||
    st === 'CASCADE_RUN_STATUS_BUSY' ||
    st === 'CASCADE_RUN_STATUS_CANCELING';

  function cleanTrajectorySummaryText(raw) {
    if (!raw || typeof raw !== 'string') return raw;
    const withoutTokens = raw
      .replace(/@\[[^\]]+\]/g, '')
      .replace(/\[[^\]]*\]\(terminal;[^)]*\)/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (withoutTokens) return withoutTokens;
    return raw
      .replace(/@\[(?:.*[\\/])?([^\]]+)\]/g, '@$1')
      .replace(/\[([^\]]+)\]\(terminal;[^)]*\)/g, '@$1')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function createSummariesConnectStream() {
    let cancelled = false;
    const prevDigests = new Map();
    return new ReadableStream({
      async start(controller) {
        while (!cancelled) {
          if (!isJetboxPaused()) {
            try {
              let res = await sidecarFetch()('/api/terminal/ls-rpc', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ method: 'GetMergedCascadeTrajectories', body: {} }),
              });
              let data = await res.json().catch(() => ({}));
              if (!res.ok || !data?.trajectorySummaries) {
                res = await sidecarFetch()('/api/terminal/ls-rpc', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ method: 'GetAllCascadeTrajectories', body: {} }),
                });
                data = await res.json().catch(() => ({}));
              }
              const summaries = data?.trajectorySummaries;
              if (summaries && typeof summaries === 'object') {
                const activeParentIds = new Set();
                for (const info of Object.values(summaries)) {
                  if (
                    info &&
                    !info.killed &&
                    (info.notFullyIdle ||
                      isRunningSummaryStatus(info.status) ||
                      (info.waitingSteps?.length ?? 0) > 0 ||
                      (info.backgroundTaskCount ?? 0) > 0)
                  ) {
                    let pid = info.trajectoryMetadata?.parentConversationId;
                    let hops = 0;
                    while (pid && hops < 8) {
                      activeParentIds.add(pid);
                      pid = summaries[pid]?.trajectoryMetadata?.parentConversationId;
                      hops += 1;
                    }
                  }
                }
                const updates = {};
                const deletes = [];
                let changedCount = 0;
                for (const [cid, info] of Object.entries(summaries)) {
                  if (!info || typeof info !== 'object') continue;
                  const hasRunningSubagents = Boolean(info.hasRunningSubagents || activeParentIds.has(cid));
                  const hasActiveChildren = Boolean(info.hasActiveChildren || hasRunningSubagents);
                  const notFullyIdle = Boolean(
                    !info.killed &&
                      (info.notFullyIdle ||
                        isRunningSummaryStatus(info.status) ||
                        (info.waitingSteps?.length ?? 0) > 0 ||
                        (info.backgroundTaskCount ?? 0) > 0 ||
                        hasRunningSubagents)
                  );
                  const cleanedSummary = cleanTrajectorySummaryText(info.summary);
                  const sig = `${info.lastModifiedTime || ''}\0${info.stepCount ?? ''}\0${info.status ?? ''}\0${cleanedSummary || ''}\0${notFullyIdle ? 1 : 0}\0${hasRunningSubagents ? 1 : 0}\0${info.killed ? 1 : 0}\0${info.waitingSteps?.length ?? 0}`;
                  if (prevDigests.get(cid) !== sig) {
                    prevDigests.set(cid, sig);
                    updates[cid] = {
                      ...info,
                      ...(cleanedSummary ? { summary: cleanedSummary } : {}),
                      notFullyIdle,
                      hasRunningSubagents,
                      hasActiveChildren,
                    };
                    changedCount += 1;
                    if (mode === 'chat' && cid === effectiveCascadeId) {
                      postToParent('hangar-sidechat-run-state', {
                        cascadeId: cid,
                        isRunning: notFullyIdle,
                        hasActivity: Boolean(notFullyIdle),
                      });
                    }
                  }
                }
                if (Array.isArray(data?.deletedIds)) {
                  for (const delCid of data.deletedIds) {
                    prevDigests.delete(delCid);
                    if (!deletes.includes(delCid)) deletes.push(delCid);
                  }
                }
                if (data?.persistedComplete === true || data?.persistedComplete === undefined) {
                  for (const oldCid of [...prevDigests.keys()]) {
                    if (!(oldCid in summaries)) {
                      prevDigests.delete(oldCid);
                      if (!deletes.includes(oldCid)) deletes.push(oldCid);
                    }
                  }
                }
                if (changedCount > 0 || deletes.length > 0) {
                  controller.enqueue(encodeConnectFrame({ updates, deletes }, 0));
                }
              }
            } catch {}
          }
          await waitForNextPoll(isJetboxPaused() ? 15000 : 2500);
        }
      },
      cancel() {
        cancelled = true;
      },
    });
  }

  function createAudioConnectStream(reqBody) {
    let cancelled = false;
    let afterSeq = 0;
    const streamKey = 'aud-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    return new window.ReadableStream({
      async start(controller) {
        while (!cancelled) {
          let closed = false;
          let errorCode = 0;
          try {
            const res = await sidecarFetch()('/api/terminal/audio-poll', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                streamKey,
                body: afterSeq === 0 ? reqBody : undefined,
                afterSeq,
              }),
            });
            if (res.ok === false) {
              closed = true;
              errorCode = 2;
            } else {
              const data = await res.json();
              for (const c of data?.chunks || []) {
                if (!c || c.seq <= afterSeq) continue;
                afterSeq = c.seq;
                if (c.data && typeof c.data === 'object') {
                  controller.enqueue(encodeConnectFrame(c.data, 0));
                }
              }
              if (data?.closed) {
                closed = true;
                errorCode = Number(data?.errorCode) || 0;
              }
            }
          } catch {
            closed = true;
            errorCode = 2;
          }
          if (cancelled) break;
          if (closed) {
            try {
              controller.enqueue(encodeGrpcTrailer(errorCode));
              controller.close();
            } catch {}
            return;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
      },
      cancel() {
        cancelled = true;
        sidecarFetch()('/api/terminal/audio-poll', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ streamKey, action: 'close' }),
        }).catch(() => {});
      },
    });
  }

  const VCS_MUTATION_RE = /^(Git|Jj|Fig|Repo|Cog|CheckoutCommit|DiscardFileChanges|RevertToCascadeStep|Acknowledge)/;

  function createVcsConnectStream(reqBody) {
    let cancelled = false;
    let afterSeq = 0;
    let idlePolls = 0;
    const convId = reqBody?.conversationId || effectiveCascadeId;
    const streamKey = 'vcs-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    return new window.ReadableStream({
      async start(controller) {
        while (!cancelled) {
          if (isJetboxPaused() && afterSeq > 0) {
            await waitForNextPoll(5000);
            continue;
          }
          let hadChunks = false;
          let closed = false;
          let errorCode = 0;
          try {
            const res = await sidecarFetch()('/api/terminal/vcs-poll', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                streamKey,
                body: reqBody,
                conversationId: convId,
                afterSeq,
              }),
            });
            if (res.ok === false) {
              closed = true;
              errorCode = 2;
            } else {
              const data = await res.json();
              const chunks = data?.chunks || [];
              hadChunks = chunks.length > 0;
              for (const c of chunks) {
                if (!c || c.seq <= afterSeq) continue;
                afterSeq = c.seq;
                const payload = c.rawJson ?? c.data;
                if (payload) {
                  controller.enqueue(encodeConnectFrame(payload, 0));
                }
              }
              if (data?.closed) {
                closed = true;
                errorCode = Number(data?.errorCode) || 0;
              }
            }
          } catch {
            closed = true;
            errorCode = 2;
          }
          if (cancelled) break;
          if (closed) {
            try {
              controller.enqueue(encodeGrpcTrailer(errorCode));
              controller.close();
            } catch {}
            return;
          }
          idlePolls = hadChunks ? 0 : Math.min(10, idlePolls + 1);
          const delayMs = isJetboxHidden() ? 5000 : (idlePolls >= 3 ? 750 : 120);
          await waitForNextPoll(delayMs);
        }
      },
      cancel() {
        cancelled = true;
        sidecarFetch()('/api/terminal/vcs-poll', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ streamKey, action: 'close' }),
        }).catch(() => {});
      },
    });
  }

  async function fetchSanitizedChatSidecars() {
    try {
      const res = await sidecarFetch()('/api/terminal/ls-rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          method: 'GetSidecars',
          mode: 'chat',
          targetConversationId: effectiveCascadeId,
        }),
      });
      if (res && res.ok !== false) {
        const payload = await res.json().catch(() => ({}));
        if (Array.isArray(payload?.sidecars)) {
          return { sidecars: payload.sidecars };
        }
      }
    } catch {}
    return { sidecars: [] };
  }

  function parseSidecarLinkHref(href) {
    const raw = String(href || '').trim();
    if (!/^sidecar:\/\//i.test(raw)) return null;
    const rest = raw.replace(/^sidecar:\/\/\/?/i, '');
    const qIdx = rest.indexOf('?');
    const pathPart = qIdx >= 0 ? rest.slice(0, qIdx) : rest;
    const segs = pathPart.split('/').filter(Boolean);
    const pluginName = segs[0] || '';
    const subSidecarName = segs[1] || '';
    const isDashboard = pluginName === 'dashboard';
    const compoundId = segs.length >= 2 ? `${pluginName}--${subSidecarName}` : pluginName;
    const slashId = segs.length >= 2 ? `${pluginName}/${subSidecarName}` : pluginName;
    const candidateIds = isDashboard
      ? ['dashboard']
      : [...new Set([compoundId, slashId, pluginName, subSidecarName].filter(Boolean))];
    const tail = segs.slice(1).join('/');
    const viewPath = '/' + tail + (tail && pathPart.endsWith('/') ? '/' : '');
    return {
      href: raw,
      sidecarId: isDashboard ? 'dashboard' : (compoundId || pluginName),
      candidateIds,
      pluginName,
      subSidecarName,
      viewPath,
    };
  }

  function isPlainObj(v) {
    return Boolean(v && typeof v === 'object' && !Array.isArray(v));
  }

  function mergePlainObjects(base, patch) {
    const out = isPlainObj(base) ? { ...base } : {};
    if (!isPlainObj(patch)) return out;
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      out[k] = isPlainObj(v) && isPlainObj(out[k]) ? mergePlainObjects(out[k], v) : v;
    }
    return out;
  }

  function readJetboxStateOverlay() {
    try {
      const raw =
        window.localStorage?.getItem?.(JETBOX_STATE_OVERLAY_KEY) ??
        hostLocalStorage?.getItem?.(JETBOX_STATE_OVERLAY_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      return isPlainObj(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeJetboxStateOverlay(patch) {
    if (!isPlainObj(patch)) return;
    const filtered = {};
    if (isPlainObj(patch.appState)) {
      filtered.appState = patch.appState;
    }
    if (isPlainObj(patch.userConfig)) {
      filtered.userConfig = patch.userConfig;
    }
    if (!Object.keys(filtered).length) return;
    const merged = mergePlainObjects(readJetboxStateOverlay(), filtered);
    try {
      window.localStorage?.setItem?.(JETBOX_STATE_OVERLAY_KEY, JSON.stringify(merged));
    } catch {}
  }

  async function buildHydratedJetboxState() {
    if (mode !== 'chat') return STATE_STUB;
    let upstream = {};
    try {
      const res = await sidecarFetch()('/api/terminal/ls-rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: 'ReadJetboxStateSnapshot', body: {} }),
      });
      if (res && res.ok !== false) {
        const data = await res.json().catch(() => ({}));
        if (isPlainObj(data?.state)) {
          upstream = data.state;
        }
      }
    } catch {}
    const withStub = mergePlainObjects(STATE_STUB, upstream);
    const withHostTheme = mergePlainObjects(withStub, {
      appState: {
        agentOnboardingCompleted: 2,
        migrateConvosIntoProjects: 2,
      },
      userConfig: {
        userSettings: {
          themeMode: safeTheme === 'light' ? 2 : 1,
        },
      },
    });
    return mergePlainObjects(withHostTheme, readJetboxStateOverlay());
  }

  window.fetch = async function patchedFetch(input, init = {}) {
    const rawUrl = typeof input === 'string' ? input : input?.url || '';
    let pathname = rawUrl;
    try {
      pathname = new URL(rawUrl, window.location.origin).pathname;
    } catch {}
    if (pathname.startsWith(LS_PREFIX)) {
      const method = pathname.slice(LS_PREFIX.length);
      if (method === 'GetSidecars') {
        return makeGrpcUnaryResponse(mode === 'chat' ? await fetchSanitizedChatSidecars() : { sidecars: [] });
      }
      if (method === 'HasAuthToken') return makeGrpcUnaryResponse({ hasToken: true });
      if (method === 'SubscribeToSidecars') {
        return makeGrpcStreamResponse([mode === 'chat' ? await fetchSanitizedChatSidecars() : { sidecars: [] }]);
      }
      if (method === 'JetboxWriteState') {
        if (mode === 'chat') {
          writeJetboxStateOverlay(decodeConnectRequest(init.body));
        }
        return makeGrpcUnaryResponse({});
      }
      if (method === 'JetboxReadState') {
        setTimeout(applySavedTheme, 50);
        return makeGrpcUnaryResponse(await buildHydratedJetboxState());
      }
      if (method === 'JetboxSubscribeToState') {
        return makeGrpcStreamResponse([await buildHydratedJetboxState()]);
      }
      if (method === 'StreamTerminalOutput') {
        const reqTermId = decodeConnectRequest(init.body).terminalId || terminalId;
        return new window.Response(createTerminalConnectStream(reqTermId), {
          status: 200,
          headers: GRPC_WEB_HEADERS,
        });
      }
      if (mode === 'chat' && method === 'StreamAgentStateUpdates') {
        const reqBody = decodeConnectRequest(init.body);
        const pathCid = getPathnameCascadeId();
        if (
          reqBody?.conversationId &&
          reqBody.conversationId !== effectiveCascadeId &&
          (!pathCid || pathCid !== effectiveCascadeId)
        ) {
          lastForeignState = true;
          lastForeignCid = reqBody.conversationId;
          if (document.documentElement) {
            document.documentElement.setAttribute('data-hangar-foreign-nav', 'true');
          }
          postToParent('hangar-sidechat-foreign-nav', {
            cascadeId: reqBody.conversationId,
            expectedCascadeId: effectiveCascadeId,
            active: true,
          });
        }
        return new window.Response(createChatConnectStream(reqBody), {
          status: 200,
          headers: GRPC_WEB_HEADERS,
        });
      }
      if (method === 'JetboxSubscribeToSummaries') {
        const reqBody = decodeConnectRequest(init.body);
        if (
          reqBody?.backend &&
          reqBody.backend !== 1 &&
          reqBody.backend !== 'TRAJECTORY_BACKEND_LOCAL'
        ) {
          return makeGrpcStreamResponse([]);
        }
        if (mode !== 'chat') {
          return makeGrpcStreamResponse([{ updates: {}, deletes: [] }]);
        }
        return new window.Response(createSummariesConnectStream(), {
          status: 200,
          headers: GRPC_WEB_HEADERS,
        });
      }
      if (method === 'WatchDirectory') {
        return makeGrpcStreamResponse([{ ready: true }]);
      }
      if (method === 'WatchVersionControlState') {
        if (mode !== 'chat') {
          return makeGrpcStreamResponse([{ state: { vcsType: 0 } }]);
        }
        return new window.Response(createVcsConnectStream(decodeConnectRequest(init.body)), {
          status: 200,
          headers: GRPC_WEB_HEADERS,
        });
      }
      if (method === 'SubscribeToMcpServerStates' || method === 'SubscribeToPlugins') {
        const unaryMethod = method === 'SubscribeToMcpServerStates' ? 'GetMcpServerStates' : 'GetAllPlugins';
        const subRes = await sidecarFetch()('/api/terminal/ls-rpc', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            method: unaryMethod,
            body: decodeConnectRequest(init.body),
            targetTerminalId: terminalId,
            targetConversationId: effectiveCascadeId,
          }),
        }).catch(() => null);
        const subPayload = subRes && subRes.ok !== false
          ? await subRes.json().catch(() => ({}))
          : {};
        return makeGrpcStreamResponse([subPayload && typeof subPayload === 'object' ? subPayload : {}]);
      }
      if (method === 'StreamAudioTranscription') {
        return new window.Response(createAudioConnectStream(decodeConnectRequest(init.body)), {
          status: 200,
          headers: GRPC_WEB_HEADERS,
        });
      }
      if (
        method.startsWith('Stream') ||
        method.startsWith('Subscribe') ||
        method.startsWith('JetboxSubscribe') ||
        method.startsWith('Watch') ||
        method.endsWith('Stream')
      ) {
        return makeGrpcStreamResponse([]);
      }
      const rpcRes = await sidecarFetch()('/api/terminal/ls-rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          method,
          body: decodeConnectRequest(init.body),
          targetTerminalId: terminalId,
          targetConversationId: effectiveCascadeId,
        }),
      });
      let rpcPayload = await rpcRes.json().catch(() => ({}));
      if (rpcRes.ok === false) {
        return new window.Response(encodeGrpcTrailer(2), { status: 200, headers: GRPC_WEB_HEADERS });
      }
      if (mode === 'chat' && VCS_MUTATION_RE.test(method)) {
        wakePollWaiters();
      }
      if (mode === 'chat' && (method === 'SendUserCascadeMessage' || method === 'SendAgentMessage')) {
        postToParent('hangar-sidechat-run-state', {
          cascadeId: effectiveCascadeId,
          isRunning: true,
          hasActivity: true,
        });
      } else if (mode === 'chat' && (method === 'CancelCascadeInvocation' || method === 'ForceStopCascadeTree')) {
        postToParent('hangar-sidechat-run-state', {
          cascadeId: effectiveCascadeId,
          isRunning: false,
        });
      }
      if (method === 'GetMendelFlags') {
        const rawExps = Array.isArray(rpcPayload?.experimentConfig?.experiments)
          ? rpcPayload.experimentConfig.experiments
          : [];
        const exps = rawExps.filter(
          (x) => !(mode !== 'chat' && x?.keyString === 'enable-bottom-terminal-panel')
        );
        if (mode !== 'chat') {
          exps.push({ keyString: 'enable-bottom-terminal-panel', disabled: true });
        }
        const enabledFlags = mode === 'chat' ? CHAT_MENDEL_FLAGS : TERM_MENDEL_FLAGS;
        for (const flagKey of enabledFlags) {
          if (!exps.some((x) => x?.keyString === flagKey)) {
            exps.push({ keyString: flagKey, disabled: false });
          }
        }
        rpcPayload = {
          ...rpcPayload,
          experimentConfig: { ...(rpcPayload?.experimentConfig || {}), experiments: exps },
        };
      }
      return makeGrpcUnaryResponse(rpcPayload);
    }
    if (pathname.startsWith('/static/artifacts/')) {
      return sidecarFetch()(rawUrl, init);
    }
    return nativeFetch(input, init);
  };

  function buildScopePayload(tid, title, selectionContent) {
    const cleanName = String(title || currentTermTitle || 'terminal')
      .replace(/[\[\]()\r\n]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || 'terminal';
    const baseName = cleanName.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'terminal';
    const safeTid = String(tid || terminalId || '')
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 36);
    const safeFile = (safeTid ? baseName + '-' + safeTid : baseName) + '-quote.txt';
    const quoteFileUri = quoteDirUri ? quoteDirUri + '/' + encodeURIComponent(safeFile) : '';
    const termObj = {
      processId: String(tid || terminalId || ''),
      name: cleanName,
      ...(selectionContent ? { selectionContent: String(selectionContent) } : {}),
    };
    const contextScopeJson = JSON.stringify({ terminal: termObj });
    const lexicalJson = JSON.stringify({
      namespace: 'Input',
      nodes: [
        {
          detail: 0,
          format: 0,
          mode: 'segmented',
          style: '',
          text: '',
          trigger: '@',
          value: 'contextScopeItemMention',
          scopeItem: contextScopeJson,
          data: { data: contextScopeJson },
          type: 'contextScopeItemMention',
          version: 1,
        },
        {
          detail: 0,
          format: 0,
          mode: 'normal',
          style: '',
          text: ' ',
          type: 'text',
          version: 1,
        },
      ],
    });
    const selStr = selectionContent ? String(selectionContent) : '';
    const encodedSel = selStr
      ? '?sel=' + encodeURIComponent(selStr).replace(/\(/g, '%28').replace(/\)/g, '%29')
      : '';
    return {
      cleanName,
      contextScopeJson,
      lexicalJson,
      quoteFileUri,
      plainText: '[' + cleanName + '](terminal;' + termObj.processId + encodedSel + ') ',
    };
  }

  function isComposerModelReady(waitAttempt = 0) {
    if (!hasReceivedChatTrajectoryChunk && waitAttempt < 15) return false;
    const trigger = document.querySelector?.('[data-testid="model-selector-trigger"]');
    const btns = trigger ? [trigger] : Array.from(document.querySelectorAll?.('button') || []);
    if (!btns.length && waitAttempt < 15) return false;
    for (const b of btns) {
      const text = String(b?.textContent || '').trim();
      const aria = String(b?.getAttribute?.('aria-label') || '').trim();
      const label = (text + ' ' + aria).trim();
      if ((trigger && !label) || /no model selected|select a model/i.test(label)) return false;
    }
    return true;
  }

  function injectTerminalQuoteIntoComposer(quoteOpts = {}, attempt = 0) {
    const ed = document.querySelector?.('[data-lexical-editor="true"]');
    if (!ed && attempt < 50) {
      setTimeout(() => injectTerminalQuoteIntoComposer(quoteOpts, attempt + 1), 40);
      return false;
    }
    const payload = buildScopePayload(
      quoteOpts.terminalId,
      quoteOpts.title || quoteOpts.cleanName,
      quoteOpts.selectionContent
    );
    let dt = null;
    try {
      dt = new DataTransfer();
    } catch {
      const map = {};
      dt = {
        types: [],
        setData(k, v) {
          map[k] = String(v);
          if (!this.types.includes(k)) {
            this.types.push(k);
          }
        },
        getData(k) {
          return map[k] || '';
        },
      };
    }
    dt.setData('application/context-scope-item', payload.contextScopeJson);
    dt.setData('application/context-scope-item-cider', payload.contextScopeJson);
    dt.setData('application/x-lexical-editor', payload.lexicalJson);
    dt.setData('text/plain', payload.plainText);
    let dropEv = null;
    try {
      dropEv = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
    } catch {
      dropEv = {
        type: 'drop',
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
        preventDefault() {},
        stopPropagation() {},
      };
    }
    if (!dropEv.dataTransfer) {
      try {
        Object.defineProperty(dropEv, 'dataTransfer', { value: dt });
      } catch {}
    }
    const isDomNode = typeof window.Node === 'function' && ed instanceof window.Node;
    if (ed) {
      userFocusAllowed = true;
      if (!isDomNode) {
        try {
          if (!dropEv.target) {
            Object.defineProperty(dropEv, 'target', { value: ed, configurable: true });
          }
        } catch {}
      }
    }
    if (ed && typeof ed.dispatchEvent === 'function') {
      ed.dispatchEvent(dropEv);
      if (!isDomNode) {
        window.dispatchEvent?.(dropEv);
      }
    } else {
      window.dispatchEvent?.(dropEv);
    }
    if (ed) {
      ed.focus?.();
      if (quoteOpts.promptText) {
        setTimeout(() => {
          userFocusAllowed = true;
          ed.focus?.();
          try {
            document.execCommand?.('insertText', false, ' ' + String(quoteOpts.promptText));
          } catch {}
          if (quoteOpts.autoSubmit) {
            const submitWhenReady = (waitAttempt = 0) => {
              if (!isComposerModelReady(waitAttempt) && waitAttempt < 100) {
                setTimeout(() => submitWhenReady(waitAttempt + 1), 40);
                return;
              }
              userFocusAllowed = true;
              ed.focus?.();
              try {
                ed.dispatchEvent?.(
                  new KeyboardEvent('keydown', {
                    key: 'Enter',
                    code: 'Enter',
                    keyCode: 13,
                    which: 13,
                    bubbles: true,
                    cancelable: true,
                  })
                );
              } catch {}
            };
            setTimeout(() => submitWhenReady(0), 60);
          }
        }, 45);
      }
    }
    postToParent('hangar-sidechat-quote-injected', {
      cascadeId: effectiveCascadeId,
      terminalId: quoteOpts.terminalId || '',
      cleanName: payload.cleanName,
    });
    return true;
  }

  let hangarOverviewOpen = false;
  let lastForeignState = false;
  let lastForeignCid = '';

  function readOverviewPanelContext() {
    const ov = document.querySelector?.('[data-testid="overview-panel-host"]');
    const fk = ov && Object.keys(ov).find((k) => k.startsWith('__reactFiber$'));
    for (let f = fk ? ov[fk] : null, d = 0; f && d < 15; d++, f = f.return) {
      const val = f.memoizedProps?.value;
      if (val && typeof val.togglePanel === 'function' && 'isPanelVisible' in val) {
        return val;
      }
    }
    return null;
  }

  function setOverviewPanelOpen(wantOpen) {
    const open = Boolean(wantOpen);
    hangarOverviewOpen = open;
    if (document.documentElement) {
      if (open) {
        document.documentElement.setAttribute('data-hangar-overview', 'open');
      } else {
        document.documentElement.removeAttribute('data-hangar-overview');
      }
    }
    const val = readOverviewPanelContext();
    if (val) {
      const curOpen = val.breakpoint === 'small' ? Boolean(val.overlayOpen) : Boolean(val.isPanelVisible);
      if (curOpen !== open) {
        try {
          val.togglePanel();
        } catch {}
      }
    }
    postToParent('hangar-sidechat-overview-state', { cascadeId: effectiveCascadeId, open });
  }

  function syncOverviewDomState() {
    if (!hangarOverviewOpen) return;
    const val = readOverviewPanelContext();
    if (val) {
      const curOpen = val.breakpoint === 'small' ? Boolean(val.overlayOpen) : Boolean(val.isPanelVisible);
      if (!curOpen) {
        hangarOverviewOpen = false;
        document.documentElement?.removeAttribute?.('data-hangar-overview');
        postToParent('hangar-sidechat-overview-state', { cascadeId: effectiveCascadeId, open: false });
      }
    }
  }

  function syncChatRouteState(customUrl) {
    if (mode !== 'chat') return;
    let rawPathname = String(window.location?.pathname || '');
    if (typeof customUrl === 'string' && customUrl) {
      try {
        rawPathname = new URL(customUrl, window.location?.origin || 'http://127.0.0.1').pathname;
      } catch {
        rawPathname = customUrl.split('?')[0];
      }
    }
    const pathCid = getPathnameCascadeId(customUrl);
    if (!pathCid && rawPathname === '/jetbox-chat') return;
    const isForeign = pathCid ? pathCid !== effectiveCascadeId : true;
    const foreignTarget = pathCid || rawPathname || '/';
    if (document.documentElement) {
      if (isForeign) {
        document.documentElement.setAttribute('data-hangar-foreign-nav', 'true');
      } else {
        document.documentElement.removeAttribute('data-hangar-foreign-nav');
      }
    }
    if (isForeign !== lastForeignState || (isForeign && foreignTarget !== lastForeignCid)) {
      lastForeignState = isForeign;
      lastForeignCid = isForeign ? foreignTarget : '';
      postToParent('hangar-sidechat-foreign-nav', {
        cascadeId: isForeign ? foreignTarget : effectiveCascadeId,
        expectedCascadeId: effectiveCascadeId,
        active: isForeign,
      });
      if (hangarOverviewOpen) {
        setOverviewPanelOpen(false);
      }
    } else {
      setTimeout(syncOverviewDomState, 0);
    }
  }

  if (mode === 'chat' && window.history) {
    const origPushState = window.history.pushState?.bind(window.history);
    const origReplaceState = window.history.replaceState?.bind(window.history);
    if (origPushState) {
      window.history.pushState = function (...args) {
        const r = origPushState(...args);
        syncChatRouteState(args[2]);
        return r;
      };
    }
    if (origReplaceState) {
      window.history.replaceState = function (...args) {
        const r = origReplaceState(...args);
        syncChatRouteState(args[2]);
        return r;
      };
    }
    window.addEventListener?.('popstate', () => syncChatRouteState());
  }

  function focusJetboxTerminal(attempt = 0) {
    if (!canStealFocus()) return;
    try {
      window.focus?.();
    } catch {}
    const ctx = findTerminalContext();
    const ta = document.querySelector?.('.xterm-helper-textarea');
    if (ctx?.xterm?.focus || ta) {
      try {
        ctx.xterm?.focus?.();
      } catch {}
      try {
        ta?.focus?.({ preventScroll: true });
      } catch {}
    } else if (attempt < 25) {
      setTimeout(() => focusJetboxTerminal(attempt + 1), 40);
    }
  }

  window.addEventListener('message', (e) => {
    if (e?.source === null || (e?.source !== undefined && e.source !== window.parent)) return;
    if (e?.origin !== undefined && e.origin !== window.location?.origin) return;
    if (e.data?.type === 'theme-change' && e.data?.payload?.cssVariables) {
      e.stopImmediatePropagation?.();
      savedThemeVars = e.data.payload.cssVariables;
      applySavedTheme();
    } else if (e.data?.type === 'hangar-jetbox-shown') {
      hangarPaneHidden = false;
      rafFallbackCount = 0;
      wakePollWaiters();
      try {
        window.dispatchEvent?.(new Event('resize'));
      } catch {}
      if (e.data?.focus !== false) {
        focusJetboxTerminal();
      }
    } else if (e.data?.type === 'hangar-jetbox-hidden') {
      hangarPaneHidden = true;
    } else if (e.data?.type === 'hangar-jetbox-focus') {
      hangarPaneHidden = false;
      wakePollWaiters();
      focusJetboxTerminal();
    } else if (e.data?.type === 'hangar-clear-selection') {
      const ctx = findTerminalContext();
      try {
        ctx.xterm?.clearSelection?.();
        ctx.dismissPopup?.();
      } catch {}
    } else if (e.data?.type === 'hangar-inject-terminal-quote' && e.data?.payload) {
      if (e.source !== window.parent) return;
      injectTerminalQuoteIntoComposer(e.data.payload);
    } else if (e.data?.type === 'hangar-sidechat-toggle-overview') {
      setOverviewPanelOpen(e.data.open);
    } else if (e.data?.type === 'hangar-sidechat-switch-cascade' && e.data?.payload?.cascadeId) {
      if (e.source !== window.parent) return;
      effectiveCascadeId = String(e.data.payload.cascadeId);
      hasReceivedChatTrajectoryChunk = false;
      try {
        history.pushState(null, '', '/c/' + encodeURIComponent(effectiveCascadeId) + '?' + themeQuery);
        let popEv;
        try {
          popEv = new PopStateEvent('popstate');
        } catch {
          popEv = { type: 'popstate' };
        }
        window.dispatchEvent?.(popEv);
      } catch {}
      if (e.data.payload.quote) {
        setTimeout(() => injectTerminalQuoteIntoComposer(e.data.payload.quote), 60);
      }
    }
  });

  function copyScopePayload(payload) {
    let ok = false;
    let probe = null;
    const onCopy = (e) => {
      if (!e.clipboardData) return;
      e.preventDefault();
      e.stopPropagation();
      e.clipboardData.setData('text/plain', payload.plainText);
      e.clipboardData.setData('application/x-lexical-editor', payload.lexicalJson);
      e.clipboardData.setData('application/context-scope-item', payload.contextScopeJson);
      e.clipboardData.setData('application/context-scope-item-cider', payload.contextScopeJson);
      ok = true;
    };
    document.addEventListener('copy', onCopy, true);
    try {
      const sel = window.getSelection?.();
      if (sel && (!sel.rangeCount || sel.isCollapsed) && typeof document.createRange === 'function' && document.body) {
        probe = document.createElement('span');
        probe.textContent = payload.plainText;
        probe.style.position = 'fixed';
        probe.style.left = '-9999px';
        probe.style.top = '-9999px';
        probe.style.opacity = '0';
        probe.style.pointerEvents = 'none';
        document.body.appendChild(probe);
        const range = document.createRange();
        range.selectNodeContents(probe);
        sel.removeAllRanges?.();
        sel.addRange?.(range);
      }
      document.execCommand('copy');
    } catch {}
    document.removeEventListener('copy', onCopy, true);
    if (probe) {
      try {
        window.getSelection?.()?.removeAllRanges?.();
        probe.remove();
      } catch {}
    }
    return ok;
  }

  let cachedQuoteCtx = null;
  let lastReportedSel = '';
  let isHoldingQuoteBtn = false;
  let isDraggingQuote = false;
  let restoreXtermFn = null;

  function findTerminalContext(startNode) {
    const startEl = startNode?.nodeType === 1 ? startNode : startNode?.parentElement;
    const el =
      startEl?.closest?.('[data-testid="terminal-active"]') ||
      document.querySelector('[data-testid^="terminal-pane-"][data-active="true"] [data-testid="terminal-active"]') ||
      document.querySelector('[data-testid="terminal-active"]');
    let selectionText = '';
    let termTitle = currentTermTitle;
    let termId = terminalId;
    let xterm = null;
    let dismissPopup = null;
    let foundProc = false;
    for (const node of [document.querySelector('.selection-popup'), el]) {
      const fk = node && Object.keys(node).find((k) => k.startsWith('__reactFiber$'));
      for (let f = fk ? node[fk] : null, d = 0; f && d < 18; d++, f = f.return) {
        const p = f.memoizedProps;
        const selTxt = p?.selection?.text || p?.selection?.context?.textSelection;
        const dismiss = p?.onDismiss || p?.dismiss;
        const proc = p?.process || p?.terminal || p?.activeTerminal;
        if (selTxt && !selectionText) {
          selectionText = selTxt;
        }
        if (typeof dismiss === 'function' && !dismissPopup) {
          dismissPopup = dismiss;
        }
        if (proc?.terminalId && !foundProc) {
          termId = proc.terminalId;
          if (proc.title) {
            termTitle = proc.title;
          }
          foundProc = true;
        }
        for (let s = f.memoizedState; s && !xterm; s = s.next) {
          const cand = typeof s.memoizedState?.getSelection === 'function'
            ? s.memoizedState
            : (typeof s.memoizedState?.current?.getSelection === 'function' ? s.memoizedState.current : null);
          if (cand) {
            xterm = cand;
          }
        }
      }
    }
    const isFromPopupBtn = Boolean(
      (startEl || startNode)?.closest?.('.selection-popup button')
    );
    const liveSelection =
      selectionText ||
      xterm?.getSelection?.() ||
      window.getSelection?.()?.toString?.() ||
      '';
    const finalSelection =
      liveSelection ||
      (isFromPopupBtn ? (cachedQuoteCtx?.selectionText || lastReportedSel || '') : '');
    return {
      selectionText: finalSelection,
      termId,
      termTitle,
      xterm,
      dismissPopup,
    };
  }

  if (mode === 'chat') {
    ['pointerdown', 'focusin'].forEach((ev) => {
      window.addEventListener?.(ev, () => {
        postToParent('hangar-jetbox-pane-focused', { terminalId, cascadeId: effectiveCascadeId });
      }, true);
    });
    window.addEventListener?.('click', (e) => {
      const tgt = e.target?.closest ? e.target : e.target?.parentElement;
      const pillEl = tgt?.closest?.('button.inline-pill, a[href^="sidecar://"], a[href^="SIDECAR://"]');
      if (pillEl) {
        let sidecarHref = pillEl.getAttribute?.('href') || '';
        if (!/^sidecar:\/\//i.test(sidecarHref)) {
          const fk = Object.keys(pillEl).find((k) => k.startsWith('__reactFiber$'));
          for (let f = fk ? pillEl[fk] : null, d = 0; f && d < 12; d++, f = f.return) {
            const h = f.memoizedProps?.href;
            if (typeof h === 'string' && /^sidecar:\/\//i.test(h)) {
              sidecarHref = h;
              break;
            }
          }
        }
        const parsedSidecar = parseSidecarLinkHref(sidecarHref);
        if (parsedSidecar) {
          e.preventDefault?.();
          e.stopPropagation?.();
          e.stopImmediatePropagation?.();
          if (!pillEl.disabled) {
            postToParent('hangar-sidechat-open-sidecar', {
              ...parsedSidecar,
              cascadeId: effectiveCascadeId,
            });
          }
          return;
        }
      }
      const forkWrap = tgt?.closest?.('div[title="Open side-by-side view"]');
      if (forkWrap) {
        e.preventDefault?.();
        e.stopPropagation?.();
        e.stopImmediatePropagation?.();
        if (tgt?.closest?.('button')) {
          let parentConversationId = '';
          const fk = Object.keys(forkWrap).find((k) => k.startsWith('__reactFiber$'));
          for (let f = fk ? forkWrap[fk] : null, d = 0; f && d < 12; d++, f = f.return) {
            const cid = f.memoizedProps?.forkReference?.conversationId;
            if (cid) {
              parentConversationId = String(cid);
              break;
            }
          }
          postToParent('hangar-sidechat-open-parent', {
            cascadeId: effectiveCascadeId,
            parentConversationId,
          });
        }
        return;
      }
      if (tgt?.getAttribute?.('data-testid') === 'overview-panel-overlay-backdrop') {
        setOverviewPanelOpen(false);
        return;
      }
      if (tgt?.closest?.('[data-testid="overview-panel-row-terminal"]')) {
        e.preventDefault?.();
        e.stopPropagation?.();
        e.stopImmediatePropagation?.();
        setOverviewPanelOpen(false);
        postToParent('hangar-sidechat-open-terminal', { cascadeId: effectiveCascadeId });
        return;
      }
      if (
        tgt?.closest?.('[data-testid="subagent-tab-open-full-view"]') ||
        (tgt?.closest?.('[data-testid="overview-panel"]') &&
          tgt?.closest?.(
            '[data-testid="subagent-node"], [data-testid="overview-panel-row-review"], [data-testid="overview-panel-row-files"]'
          ))
      ) {
        setOverviewPanelOpen(false);
        return;
      }
      setTimeout(syncOverviewDomState, 0);
    }, true);
    window.addEventListener?.('keydown', (e) => {
      if (e?.key === 'Escape') {
        setTimeout(syncOverviewDomState, 0);
      }
    }, true);
    return;
  }

  const getPopupBtn = (t) => (t?.closest ? t : t?.parentElement)?.closest?.('.selection-popup button');
  const releaseQuoteHold = (clearSel) => {
    isHoldingQuoteBtn = false;
    if (restoreXtermFn) {
      try {
        restoreXtermFn();
      } catch {}
      restoreXtermFn = null;
    }
    if (clearSel && cachedQuoteCtx) {
      try {
        cachedQuoteCtx.xterm?.clearSelection?.();
        cachedQuoteCtx.dismissPopup?.();
      } catch {}
      cachedQuoteCtx = null;
    }
  };

  document.addEventListener?.('selectionchange', (e) => {
    if (isHoldingQuoteBtn) {
      e.stopImmediatePropagation?.();
    }
  }, true);

  const isMac = /Mac|iPhone|iPad/i.test(navigator?.platform || navigator?.userAgent || '');

  function ensureAskButton() {
    const popup = document.querySelector?.('.selection-popup');
    const quoteBtn = popup?.querySelector?.('button:not([data-hangar-ask])');
    if (!popup || !quoteBtn) return;
    if (quoteBtn.getAttribute?.('data-hangar-drag-init') !== 'true' && quoteBtn.dataset?.hangarDragInit !== 'true') {
      quoteBtn.draggable = true;
      quoteBtn.setAttribute?.('draggable', 'true');
      quoteBtn.setAttribute?.('data-hangar-drag-init', 'true');
      if (quoteBtn.dataset) {
        quoteBtn.dataset.hangarDragInit = 'true';
      }
      if (quoteBtn.style && quoteBtn.style.webkitUserDrag !== 'element') {
        quoteBtn.style.webkitUserDrag = 'element';
      }
    }
    if (!popup.querySelector?.('[data-hangar-ask]')) {
      if (quoteBtn.className) {
        quoteBtn.className = quoteBtn.className.replace(/\bflex-1\b/g, '').trim();
      }
      const askBtn = document.createElement('button');
      const row = quoteBtn.parentElement || popup;
      askBtn.type = 'button';
      askBtn.className = ((quoteBtn.className || '') + ' border-l border-border whitespace-nowrap').trim();
      askBtn.setAttribute?.('data-hangar-ask', 'true');
      askBtn.setAttribute?.('aria-keyshortcuts', isMac ? 'Shift+Meta+L' : 'Alt+Shift+L');
      askBtn.title = `Open tool-enabled Side Question with this selection (or send to Main Chat) (${isMac ? '⇧⌘L' : 'Alt+Shift+L'})`;
      askBtn.draggable = false;
      askBtn.setAttribute?.('draggable', 'false');
      askBtn.innerHTML = '<span>Quote &amp; Ask</span>';
      row.appendChild?.(askBtn);
    }
    const vw = Number(window.innerWidth) || document.documentElement?.clientWidth || 0;
    const pRect = popup.offsetParent?.getBoundingClientRect?.();
    const maxR = Math.min(vw > 0 ? vw : Infinity, pRect?.right > 0 ? pRect.right : Infinity) - 8;
    const r = popup.getBoundingClientRect?.();
    if (Number.isFinite(maxR) && r && r.width > 0 && popup.style) {
      const curL = parseFloat(popup.style.left);
      if (r.right > maxR + 0.5 && !Number.isNaN(curL)) {
        const nextL = Math.max(8, Math.round(curL - (r.right - maxR)));
        if (Math.abs(nextL - curL) >= 1) {
          popup.style.left = nextL + 'px';
        }
      } else if (r.left < 7.5 && !Number.isNaN(curL)) {
        const nextL = Math.round(curL + (8 - r.left));
        if (Math.abs(nextL - curL) >= 1) {
          popup.style.left = nextL + 'px';
        }
      }
    }
  }

  if (typeof MutationObserver === 'function' && document.documentElement) {
    new MutationObserver((mutations) => {
      if (
        Array.isArray(mutations) &&
        mutations.length > 0 &&
        mutations.every((m) => m.type === 'attributes' && m.target?.getAttribute?.('data-hangar-drag-init') === 'true')
      ) {
        return;
      }
      ensureAskButton();
    }).observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style'],
    });
  }

  function triggerJetboxQuote(ctx, askAgent = false) {
    if (!ctx?.selectionText?.trim()) return false;
    const copied = copyScopePayload(buildScopePayload(ctx.termId, ctx.termTitle, ctx.selectionText));
    releaseQuoteHold(false);
    try {
      ctx.xterm?.clearSelection?.();
      ctx.dismissPopup?.();
    } catch {}
    postToParent('hangar-jetbox-quote-clicked', {
      terminalId: ctx.termId,
      title: ctx.termTitle,
      selectionContent: ctx.selectionText,
      copied,
      askAgent: Boolean(askAgent),
    });
    return true;
  }

  let lastSavedQuoteKey = '';
  const saveQuoteFile = (ctx) => {
    const text = ctx?.selectionText?.trim() || '';
    if (!text) return;
    const tid = ctx.termId || terminalId;
    const name = ctx.termTitle || currentTermTitle || 'terminal';
    const quoteKey = `${tid}\0${name}\0${text}`;
    if (quoteKey === lastSavedQuoteKey) return;
    lastSavedQuoteKey = quoteKey;
    try {
      sidecarFetch()('/api/terminal/ls-rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          method: 'WriteQuoteFile',
          conversationId: cascadeId,
          terminalId: tid,
          name,
          selectionContent: ctx.selectionText,
        }),
      }).catch(() => {});
    } catch {}
  };

  ['pointerdown', 'focusin'].forEach((ev) => {
    window.addEventListener(ev, (e) => {
      if (getPopupBtn(e.target)) {
        e.stopPropagation();
        return;
      }
      postToParent('hangar-jetbox-pane-focused', { terminalId });
    }, true);
  });

  window.addEventListener('mousedown', (e) => {
    ensureAskButton();
    const btn = getPopupBtn(e.target);
    if (!btn) {
      if (isHoldingQuoteBtn && !isDraggingQuote) {
        releaseQuoteHold(false);
      }
      return;
    }
    cachedQuoteCtx = findTerminalContext(btn);
    saveQuoteFile(cachedQuoteCtx);
    e.stopPropagation();
    if (btn.getAttribute?.('data-hangar-ask') === 'true') {
      e.preventDefault();
      return;
    }
    btn.draggable = true;
    btn.setAttribute?.('draggable', 'true');
    isHoldingQuoteBtn = true;
    isDraggingQuote = false;
    const xt = cachedQuoteCtx?.xterm;
    const lockedTxt = cachedQuoteCtx?.selectionText || '';
    if (xt && lockedTxt && !restoreXtermFn) {
      const origClr = xt.clearSelection;
      const origGet = xt.getSelection;
      xt.clearSelection = () => {};
      xt.getSelection = () => lockedTxt;
      restoreXtermFn = () => {
        xt.clearSelection = origClr;
        xt.getSelection = origGet;
      };
    }
  }, true);

  window.addEventListener('dragstart', (e) => {
    const btn = getPopupBtn(e.target);
    const ctx = btn && e.dataTransfer
      ? (cachedQuoteCtx?.selectionText ? cachedQuoteCtx : findTerminalContext(btn))
      : null;
    if (!ctx?.selectionText?.trim()) return;
    cachedQuoteCtx = ctx;
    isDraggingQuote = true;
    saveQuoteFile(ctx);
    e.stopPropagation?.();
    const payload = buildScopePayload(ctx.termId, ctx.termTitle, ctx.selectionText);
    e.dataTransfer.effectAllowed = 'copyMove';
    e.dataTransfer.setData('application/context-scope-item', payload.contextScopeJson);
    e.dataTransfer.setData('application/context-scope-item-cider', payload.contextScopeJson);
    e.dataTransfer.setData('application/x-lexical-editor', payload.lexicalJson);
    e.dataTransfer.setData('text/plain', payload.plainText);
  }, true);

  ['dragenter', 'dragover', 'dragleave', 'drop'].forEach((ev) => {
    window.addEventListener(ev, (e) => {
      e.stopPropagation?.();
      const hasScopeMime = Array.from(e.dataTransfer?.types || []).some((t) =>
        String(t).includes('context-scope-item')
      );
      if ((ev === 'dragenter' || ev === 'dragover') && (isDraggingQuote || hasScopeMime)) {
        e.preventDefault?.();
        if (e.dataTransfer) {
          e.dataTransfer.dropEffect = 'copy';
        }
      }
    }, true);
  });

  window.addEventListener('dragend', (e) => {
    if (!isDraggingQuote) return;
    const ctx = cachedQuoteCtx;
    const sel = ctx?.selectionText?.trim() || '';
    const tid = ctx?.termId || terminalId;
    const ttl = ctx?.termTitle || currentTermTitle || 'terminal';
    if (sel) {
      copyScopePayload(buildScopePayload(tid, ttl, sel));
      const cx = Number(e?.clientX) || 0;
      const cy = Number(e?.clientY) || 0;
      const vw = Number(window.innerWidth) || 0;
      const vh = Number(window.innerHeight) || 0;
      const outside = (cx < 0 || cy < 0 || (vw > 0 && cx > vw) || (vh > 0 && cy > vh)) && !(cx === 0 && cy === 0);
      postToParent('hangar-jetbox-quote-dragend', {
        terminalId: tid,
        title: ttl,
        selectionContent: sel,
        clientX: cx,
        clientY: cy,
        outsideFrame: outside,
        dropEffect: e?.dataTransfer?.dropEffect || 'none',
      });
      if (outside && (!window.parent || window.parent === window)) {
        const dropEffect = e?.dataTransfer?.dropEffect || 'none';
        try {
          sidecarFetch()('/api/terminal/ls-rpc', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              method: 'InjectQuoteDrop',
              conversationId: cascadeId,
              terminalId: tid,
              name: ttl,
              selectionContent: sel,
            }),
          })
            .then((res) => (res?.json ? res.json() : null))
            .then((r) => {
              if ((r?.reason || r?.hostSync?.reason) === 'no-cdp-port' && dropEffect === 'none' && document.body) {
                const prior = document.body.querySelectorAll?.('[data-hangar-quote-toast]') || [];
                for (const old of prior) {
                  old.remove?.();
                }
                const toast = document.createElement('div');
                toast.setAttribute('role', 'status');
                toast.setAttribute('data-hangar-quote-toast', '1');
                toast.textContent = `Quoted "${ttl}" — press ${isMac ? '⌘V' : 'Ctrl+V'} in chat`;
                Object.assign(toast.style, {
                  position: 'fixed',
                  bottom: '12px',
                  right: '12px',
                  zIndex: '99999',
                  padding: '6px 10px',
                  borderRadius: '8px',
                  fontSize: '12px',
                  background: 'var(--card, #18181b)',
                  color: 'var(--foreground, #fafafa)',
                  border: '1px solid var(--border, #27272a)',
                  boxShadow: '0 4px 12px rgba(0, 0, 0, 0.35)',
                  pointerEvents: 'none',
                });
                document.body.appendChild(toast);
                setTimeout(() => {
                  try {
                    toast.remove();
                  } catch {}
                }, 3200);
              }
            })
            .catch(() => {});
        } catch {}
      }
    }
    isDraggingQuote = false;
    releaseQuoteHold(true);
  }, true);

  window.addEventListener('click', (e) => {
    const btn = getPopupBtn(e.target);
    if (btn) {
      e.preventDefault();
      e.stopPropagation();
      const isAsk = btn.getAttribute?.('data-hangar-ask') === 'true' || btn.dataset?.hangarAsk === 'true';
      const ctx = cachedQuoteCtx?.selectionText ? cachedQuoteCtx : findTerminalContext(btn);
      triggerJetboxQuote(ctx, isAsk);
      cachedQuoteCtx = null;
    }
  }, true);

  window.addEventListener('keydown', (e) => {
    const isAltOnly = e.altKey && !e.ctrlKey && !e.metaKey;
    const isModOnly = (e.metaKey || e.ctrlKey) && !e.altKey;
    const isQuoteKey = (isAltOnly || isModOnly) && e.key?.toLowerCase?.() === 'l';
    const ctx = isQuoteKey ? findTerminalContext(e.target) : null;
    if (ctx?.selectionText?.trim()) {
      e.preventDefault();
      e.stopPropagation();
      triggerJetboxQuote(ctx, Boolean(e.shiftKey));
    }
  }, true);

  const syncSelection = (e) => {
    if (e?.type === 'mouseup' && getPopupBtn(e.target)) {
      e.stopPropagation();
    }
    if (e?.type === 'mouseup' && isHoldingQuoteBtn && !isDraggingQuote) {
      setTimeout(() => {
        if (!isDraggingQuote) {
          releaseQuoteHold(false);
        }
      }, 0);
    }
    if (isHoldingQuoteBtn || isDraggingQuote) return;
    setTimeout(() => {
      if (isHoldingQuoteBtn || isDraggingQuote) return;
      ensureAskButton();
      setTimeout(ensureAskButton, 35);
      const ctx = findTerminalContext(e?.target);
      if (ctx.selectionText?.trim()) {
        cachedQuoteCtx = ctx;
        saveQuoteFile(ctx);
      } else if (!isHoldingQuoteBtn && !isDraggingQuote) {
        cachedQuoteCtx = null;
      }
      if (ctx.selectionText !== lastReportedSel) {
        lastReportedSel = ctx.selectionText;
        postToParent('hangar-jetbox-selection-changed', {
          terminalId: ctx.termId,
          title: ctx.termTitle,
          selectionContent: ctx.selectionText,
        });
      }
    }, 15);
  };

  ['mouseup', 'keyup'].forEach((ev) => {
    window.addEventListener(ev, syncSelection, true);
  });
})();
