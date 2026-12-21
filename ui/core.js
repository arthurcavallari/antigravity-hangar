/** @fileoverview Authenticated fetch wrapper, AgyUI/AgyShell delegation, and navigation handler for Hangar. */
(function () {
  const ns = (window.Hangar = window.Hangar || {});
  ns.EXTENSIONS_TAB_ID = '__extensions__';
  ns.TERMINAL_TAB_ID = '__terminal__';
  ns.SIDECHAT_TAB_ID = '__sidechat__';
  ns.normalizeLegacySideChatTabId = (id = '') => (
    String(id || '').startsWith('sidechat__') ? ns.SIDECHAT_TAB_ID : String(id || '')
  );
  ns.normalizeLegacySideChatTabList = (arr) =>
    Array.isArray(arr) ? [...new Set(arr.map(ns.normalizeLegacySideChatTabId).filter(Boolean))] : [];
  ns.SIDECAR_IFRAME_ALLOW = [
    'clipboard-read',
    'clipboard-write',
    'microphone',
    'display-capture',
    'fullscreen',
    'bluetooth',
    'autoplay',
    'publickey-credentials-get *',
    'publickey-credentials-create *',
  ].join('; ');
  const baseNotifyAgent = window.AgyShell?.notifyAgent;
  const baseGetUiToken = window.AgyShell?.getUiToken;
  const baseCreateUrlSyncBridge = window.AgyShell?.createUrlSyncBridge;
  const baseSubscribeStateSyncEvents = window.AgyShell?.subscribeStateSyncEvents;
  const has238Shell = typeof window.AgyShell?.setTabTitle === 'function';
  if (window.AgyShell) {
    Object.entries(window.AgyShell).forEach(([k, v]) => {
      if (ns[k] === undefined) ns[k] = v;
    });
  }
  ns.notifyAgent = async function notifyAgent(message, conversationId = '', title = 'Sidecar State', extraOpts = {}) {
    ns.getUiToken?.();
    const opts = extraOpts && typeof extraOpts === 'object' ? extraOpts : {};
    const rawArgConv = typeof conversationId === 'string' ? conversationId.trim() : '';
    const rawOptConv = typeof opts.conversationId === 'string' ? opts.conversationId.trim() : '';
    const isExplicitNew = rawArgConv === '_new' || (!rawArgConv && rawOptConv === '_new');
    const sidecarConv = typeof window.sidecar?.conversationId === 'string' ? window.sidecar.conversationId.trim() : '';
    const cfgConv =
      typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__?.conversationId === 'string'
        ? window.__ANTIGRAVITY_SIDECAR_CONFIG__.conversationId.trim()
        : '';
    const queryConv = String(ns.getEffectiveSearchParams?.().get('conversationId') || '').trim();
    const fallbackConv = [sidecarConv, cfgConv, queryConv].find((c) => c && c !== '_new') || '';
    const forwardConv = isExplicitNew
      ? '_new'
      : (rawArgConv || (rawOptConv && rawOptConv !== '_new' ? rawOptConv : '') || fallbackConv);
    let ws = opts.workspace || ns.getActiveWorkspacePath?.() || window.sidecar?.workspace || '';
    if (!ws && typeof window.sidecar?.getWorkspaceUris === 'function') {
      try {
        const uris = await window.sidecar.getWorkspaceUris();
        if (Array.isArray(uris) && typeof uris[0] === 'string') {
          ws = uris[0];
        }
      } catch {
        /* ignore */
      }
    }
    const mergedOpts = ws ? { ...opts, workspace: ws } : opts;
    if (typeof baseNotifyAgent === 'function') {
      return baseNotifyAgent(message, forwardConv, title, mergedOpts);
    }
    return ns.apiCall('/api/notify', {
      message,
      ...(forwardConv ? { conversationId: forwardConv } : {}),
      ...(ws ? { workspace: ws } : {}),
      title: opts.title || title,
    });
  };
  const ui = window.AgyUI || {};
  const FAVORITE_PATH =
    'm480-120-58-52q-101-91-167-157T150-447.5Q111-500 95.5-544T80-634q0-94 63-157t157-63q52 0 99 22t81 62' +
    'q34-40 81-62t99-22q94 0 157 63t63 157q0 46-15.5 90T810-447.5Q771-395 705-329T538-172l-58 52Zm0-108' +
    'q96-86 158-147.5t98-107q36-45.5 50-81t14-70.5q0-60-40-100t-100-40q-47 0-87 26.5T518-680h-76' +
    'q-15-41-55-67.5T300-774q-60 0-100 40t-40 100q0 35 14 70.5t50 81q36 45.5 98 107T480-228Zm0-273Z';
  const PROMOTE_TO_CHAT_PATH =
    'M100-118.46V-787.69Q100-818 121-839t51.31-21H787.69Q818-860 839-839t21,51.31v455.38Q860-302 839-281t-51.31,21H241.54L100-118.46Z' +
    'M216-320H787.69q4.62,0 8.46-3.85t3.85-8.46V-787.69q0-4.62-3.85-8.46T787.69-800H172.31q-4.62,0-8.46,3.85T160-787.69v523.08L216-320Z' +
    'M450-413.85V-590.62l-74,74L333.85-560L480-706.15L626.15-560L584-516.62l-74-74v176.77H450Z';
  ui.registerIcons?.({
    favorite: FAVORITE_PATH,
    promote_to_chat: PROMOTE_TO_CHAT_PATH,
  });
  ns.openHostConversation = ns.openHostConversation || ((conversationId) => {
    const cid = String(conversationId || '').trim();
    if (!cid) return;
    if (typeof window.sidecar?.ui?.toggleConversation === 'function') {
      window.sidecar.ui.toggleConversation(cid);
    } else if (typeof window.sidecar?.toggleConversation === 'function') {
      window.sidecar.toggleConversation(cid);
    } else if (window.parent && window.parent !== window) {
      window.parent.postMessage?.({ type: 'toggle-conversation', payload: { conversationId: cid } }, '*');
    }
  });
  ns.DEFAULT_SPONSOR_URL = 'https://github.com/sponsors/arthurcavallari';
  ns.sanitizeHttpsUrl = (raw = '') => {
    const s = String(raw || '').trim();
    return /^https:\/\/[^\s"'<>]+$/i.test(s) ? s : '';
  };
  ns.formatHomepageLink = (rawHomepage, fallbackRepoUrl = '') => {
    const hasExplicit = rawHomepage !== undefined && rawHomepage !== null && String(rawHomepage).trim() !== '';
    const href = hasExplicit
      ? ns.sanitizeHttpsUrl(rawHomepage)
      : ns.sanitizeHttpsUrl(fallbackRepoUrl);
    if (!href) return null;
    try {
      const UrlCtor = typeof URL === 'function' ? URL : window?.URL;
      let host = '';
      if (typeof UrlCtor === 'function') {
        host = new UrlCtor(href).hostname.toLowerCase();
      } else {
        const m = href
          .replace(/\\/g, '/')
          .match(/^https:\/\/(?:[^@/?#]*@)?(\[[^\]]+\]|[^:/?#]+)(?::\d+)?(?:[/?#]|$)/i);
        if (!m || !m[1]) return null;
        host = m[1].toLowerCase();
      }
      if (host === 'github.com' || host.endsWith('.github.com')) {
        return { href, label: 'GitHub', title: 'View on GitHub' };
      }
      if (host === 'gitlab.com' || host.endsWith('.gitlab.com')) {
        return { href, label: 'GitLab', title: 'View on GitLab' };
      }
      return { href, label: 'Website', title: 'Open project website' };
    } catch {
      return null;
    }
  };
  ns.resolveSidecarAssetUrl = (raw = '') => {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (/^https:\/\//i.test(s)) return ns.sanitizeHttpsUrl(s);
    if (!s.startsWith('/api/sidecar/icon?')) return '';
    const tok = ns.getUiToken?.() || '';
    if (!tok || /[?&]token=/i.test(s)) return s;
    return `${s}&token=${encodeURIComponent(tok)}`;
  };
  ns.isSidecarOpenInLayout = function isSidecarOpenInLayout(sc, layout = {}, sidecars = null) {
    if (!sc || sc.isVirtual) return true;
    const id = sc.sidecarId;
    const norm = (rawId) => (
      ns.normalizeContextMonitorTabId
        ? ns.normalizeContextMonitorTabId(rawId, sidecars || [sc])
        : rawId
    );
    const hasId = (arr) => Array.isArray(arr) && arr.some((x) => norm(x) === id);
    if (hasId(layout?.pinnedTabIds)) return true;
    if (hasId(layout?.closedTabIds)) return false;
    if (hasId(layout?.openTabIds)) return true;
    return Boolean(sc.matchesWorkspace);
  };
  const trustedHtml = new Set();
  const rawHtml = (str = '') => {
    const s = String(str ?? '');
    if (/[&<>"']/.test(s)) {
      if (trustedHtml.has(s)) {
        trustedHtml.delete(s);
      } else if (trustedHtml.size >= 10000) {
        trustedHtml.delete(trustedHtml.values().next().value);
      }
      trustedHtml.add(s);
    }
    return s;
  };
  const escapeRaw = (str = '') => String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  ns.rawHtml = ns.rawHtml || rawHtml;
  ns.escHtml = ns.escHtml || ((str = '') => rawHtml(ui.escHtml ? ui.escHtml(str) : escapeRaw(str)));
  const toHtml = (v) => {
    if (Array.isArray(v)) return v.map(toHtml).join('');
    if (v == null || typeof v !== 'object') {
      const s = String(v ?? '');
      return trustedHtml.has(s) ? s : escapeRaw(s);
    }
    return v.outerHTML ?? Array.from(v.childNodes || [], (c) => c.outerHTML ?? escapeRaw(c.textContent ?? '')).join('');
  };
  ns.html = ns.html || ((strings, ...vals) => rawHtml(strings.reduce(
    (a, s, i) => a + s + (i < vals.length ? toHtml(vals[i]) : ''),
    '',
  )));
  ns.setHtml = ns.setHtml || function setHtml(target, content) {
    if (!target) return target;
    if (content && typeof content === 'object' && !Array.isArray(content) && ('nodeType' in content || 'childNodes' in content)) {
      if (typeof target.replaceChildren === 'function') {
        target.replaceChildren(content);
      } else {
        while (target.firstChild) target.removeChild(target.firstChild);
        target.appendChild(content);
      }
      return target;
    }
    target.innerHTML = typeof content === 'string' ? content : toHtml(content ?? '');
    return target;
  };
  ns.el = ns.el || ui.el;
  ns.clear = ns.clear || ui.clear || ((target) => ns.setHtml(target, ''));
  const baseIconSvg = ui.iconSvg || ((name, size = 16, cls = '') => {
    const pathD = name === 'favorite'
      ? FAVORITE_PATH
      : (name === 'promote_to_chat' ? PROMOTE_TO_CHAT_PATH : 'M120-240v-80h720v80H120Z');
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 -960 960 960" fill="currentColor" class="${['agy-icon', cls].filter(Boolean).join(' ')}" aria-hidden="true" data-icon="${name}"><path d="${pathD}"/></svg>`;
  });
  ns.iconSvg = ns.iconSvg || ((name, size = 16, cls = '') => rawHtml(baseIconSvg(name, size, cls)));
  ns.iconEl = ns.iconEl || ui.iconEl || ((name, size = 16, cls = '') => {
    const wrap = Object.assign(document.createElement('span'), { className: 'agy-icon-wrap' });
    return ns.setHtml(wrap, ns.iconSvg(name, size, cls)).firstElementChild;
  });
  ns.getEffectiveSearchParams = ns.getEffectiveSearchParams || (() => {
    const raw =
      typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__
        ? window.__ANTIGRAVITY_SIDECAR_SEARCH__
        : window.location?.search || '';
    const ParamsCtor = typeof URLSearchParams === 'function' ? URLSearchParams : window?.URLSearchParams;
    return typeof ParamsCtor === 'function' ? new ParamsCtor(raw) : { get: () => null };
  });
  const resolveHangarUiToken = () => {
    try {
      const cfgTok = window.__ANTIGRAVITY_SIDECAR_CONFIG__?.token;
      if (typeof cfgTok === 'string' && cfgTok) {
        window.__AGY_TOKEN__ = cfgTok;
        return cfgTok;
      }
      const qTok = ns.getEffectiveSearchParams().get('token');
      if (qTok) {
        window.__AGY_TOKEN__ = qTok;
        return qTok;
      }
      if (window.__AGY_TOKEN__) return window.__AGY_TOKEN__;
      if (typeof baseGetUiToken === 'function') {
        const shellTok = baseGetUiToken();
        if (shellTok) return shellTok;
      }
      for (const el of document?.querySelectorAll?.('script[src*="token="], link[href*="token="]') || []) {
        const rawUrl = el.getAttribute?.('src') || el.getAttribute?.('href') || '';
        const tok = new URL(rawUrl, 'http://127.0.0.1').searchParams.get('token');
        if (tok) {
          window.__AGY_TOKEN__ = tok;
          return tok;
        }
      }
    } catch {
      /* ignore */
    }
    return '';
  };
  if (!ns.getUiToken || typeof baseGetUiToken === 'function') {
    ns.getUiToken = resolveHangarUiToken;
  }
  ns.getUiToken();

  if (!has238Shell && (!ns.createUrlSyncBridge || typeof baseCreateUrlSyncBridge === 'function')) {
    ns.createUrlSyncBridge = function createUrlSyncBridge238(opts = {}) {
      const injectedSearch =
        typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__
          ? window.__ANTIGRAVITY_SIDECAR_SEARCH__
          : '';
      if (!injectedSearch || window.location?.search) {
        return typeof baseCreateUrlSyncBridge === 'function'
          ? baseCreateUrlSyncBridge(opts)
          : { enabled: false, getInitialSubpath: () => '', pushSubpath: () => false, stepHistory: () => false, destroy: () => {} };
      }
      const sanitize = window.AgyShell?.sanitizeSyncSubpath || ns.sanitizeSyncSubpath || ((s) => (typeof s === 'string' ? s.replace(/^\/+|\/+$/g, '') : undefined));
      const params = ns.getEffectiveSearchParams();
      const enabled = params.get('urlSync') === '1';
      const initialSubpath = enabled ? (sanitize(params.get('initSubpath') || '') ?? '') : '';
      let lastSubpath = initialSubpath;
      let applying = false;
      let destroyed = false;
      const postHost = (type, payload) => {
        if (!window.parent || window.parent === window) return false;
        try {
          window.parent.postMessage({ type, payload }, '*');
          return true;
        } catch {
          return false;
        }
      };
      const onMsg = (e) => {
        if (destroyed || e?.data?.type !== 'host-url-change') return;
        if (!window.parent || window.parent === window || e.source !== window.parent) return;
        const next = sanitize(e.data.payload?.subpath);
        if (next === undefined || next === lastSubpath) return;
        lastSubpath = next;
        applying = true;
        try {
          opts?.onSubpathChange?.(next);
        } finally {
          applying = false;
        }
      };
      if (enabled) window.addEventListener?.('message', onMsg);
      return {
        enabled,
        getInitialSubpath: () => initialSubpath,
        pushSubpath: (subpath, pushOpts) => {
          if (!enabled || destroyed || applying) return false;
          const clean = sanitize(subpath);
          if (clean === undefined) return false;
          const sent = postHost('sidecar-url-change', { subpath: clean, replace: Boolean(pushOpts?.replace) });
          if (sent) lastSubpath = clean;
          return sent;
        },
        stepHistory: (delta) => {
          if (!enabled || destroyed) return false;
          const n = Number(delta);
          if (!Number.isFinite(n)) return false;
          const clamped = Math.max(-50, Math.min(50, Math.trunc(n)));
          return clamped ? postHost('sidecar-history-step', { delta: clamped }) : false;
        },
        destroy: () => {
          if (destroyed) return;
          destroyed = true;
          if (enabled) window.removeEventListener?.('message', onMsg);
        },
      };
    };
  } else if (typeof baseCreateUrlSyncBridge === 'function') {
    ns.createUrlSyncBridge = baseCreateUrlSyncBridge;
  }

  if (!has238Shell && (!ns.subscribeStateSyncEvents || typeof baseSubscribeStateSyncEvents === 'function')) {
    ns.subscribeStateSyncEvents = function subscribeStateSyncEvents238(optionsOrFn = {}, maybeOpts = {}) {
      ns.getUiToken();
      if (!/^blob:/i.test(String(window.location?.href || ''))) {
        return typeof baseSubscribeStateSyncEvents === 'function'
          ? baseSubscribeStateSyncEvents(optionsOrFn, maybeOpts)
          : { close() {}, isVisible: () => false };
      }
      const ES = window.EventSource || (typeof EventSource === 'function' ? EventSource : null);
      if (typeof ES !== 'function') return { close() {}, isVisible: () => false };
      const opts = typeof optionsOrFn === 'function' ? { ...maybeOpts, onStateEvent: optionsOrFn } : optionsOrFn || {};
      const baseUrl = opts.url || opts.path || './api/events';
      const ParamsCtor = typeof URLSearchParams === 'function' ? URLSearchParams : window?.URLSearchParams;
      let es = null;
      let activeCid = '';
      let closed = false;
      let sseDisabled = false;
      let hostVis = true;
      let backoffMs = 1000;
      let reconnTimer = null;
      const pauseHidden = opts.pauseWhenHidden !== false;
      const isVis = () => !pauseHidden || (hostVis && !document?.hidden);
      const clearReconn = () => {
        if (reconnTimer !== null) {
          if (typeof clearTimeout === 'function') clearTimeout(reconnTimer);
          reconnTimer = null;
        }
      };
      const notifyDisconnect = (cid) => {
        if (!cid) return;
        const fn = window.sidecar?.fetch || (typeof window.fetch === 'function' ? window.fetch.bind(window) : null);
        if (typeof fn !== 'function') return;
        const qIdx = baseUrl.indexOf('?');
        const closeHref = `${(qIdx >= 0 ? baseUrl.slice(0, qIdx) : baseUrl).replace(/\/+$/, '')}/close${qIdx >= 0 ? baseUrl.slice(qIdx) : ''}`;
        const tok = ns.getUiToken();
        Promise.resolve(
          fn(closeHref, {
            method: 'POST',
            keepalive: true,
            headers: { 'Content-Type': 'application/json', ...(tok ? { 'X-Sidecar-Token': tok } : {}) },
            body: JSON.stringify({ clientId: cid }),
          }),
        ).catch(() => {});
      };
      const disconnect = () => {
        clearReconn();
        backoffMs = 1000;
        if (!es) return;
        const cur = es;
        const cid = activeCid;
        es = null;
        activeCid = '';
        try {
          cur.close?.();
        } catch {
          /* ignore */
        }
        notifyDisconnect(cid);
      };
      const connect = () => {
        clearReconn();
        if (closed || es || sseDisabled || !isVis()) return;
        const tok = ns.getUiToken();
        const cid =
          opts.conversationId ||
          opts.getConversationId?.() ||
          window.sidecar?.conversationId ||
          window.__ANTIGRAVITY_SIDECAR_CONFIG__?.conversationId ||
          '';
        const clientId = `sse-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        const qp = new ParamsCtor();
        if (tok) qp.set('token', tok);
        if (cid && cid !== '_new') {
          qp.set('conversationId', cid);
          qp.set('conversation', cid);
        }
        qp.set('clientId', clientId);
        const qs = qp.toString();
        const targetHref = qs ? `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}${qs}` : baseUrl;
        let nextEs = null;
        try {
          nextEs = new ES(targetHref);
        } catch {
          sseDisabled = true;
          return;
        }
        if (nextEs && nextEs.readyState === 2) {
          sseDisabled = true;
          try {
            nextEs.close?.();
          } catch {
            /* ignore */
          }
          return;
        }
        es = nextEs;
        activeCid = clientId;
        nextEs.onopen = () => {
          backoffMs = 1000;
        };
        const onEv = (ev) => {
          try {
            const d = JSON.parse(ev.data);
            opts.onStateEvent?.(d?.state !== undefined ? d.state : d, d?.version ?? d?._version ?? 0);
          } catch {
            /* ignore */
          }
        };
        nextEs.onmessage = onEv;
        nextEs.addEventListener?.('state', onEv);
        nextEs.addEventListener?.('state_changed', onEv);
        nextEs.onerror = () => {
          if (closed || es !== nextEs || reconnTimer !== null) return;
          es = null;
          activeCid = '';
          try {
            nextEs.close?.();
          } catch {
            /* ignore */
          }
          if (!isVis() || typeof setTimeout !== 'function') return;
          const waitMs = backoffMs;
          reconnTimer = setTimeout(() => {
            reconnTimer = null;
            backoffMs = Math.min(backoffMs * 2, 30000);
            connect();
          }, waitMs);
        };
      };
      const syncVis = () => {
        if (closed) return;
        if (!isVis()) disconnect();
        else if (!es && reconnTimer === null) connect();
      };
      const onVisMsg = (e) => {
        if (e?.data?.type !== 'sidecar-visibility') return;
        if (!e?.source || (window.parent && e.source !== window.parent && e.source !== window)) return;
        const next = typeof e.data?.payload?.visible === 'boolean' ? e.data.payload.visible : e.data?.visible;
        if (typeof next === 'boolean' && next !== hostVis) {
          hostVis = next;
          syncVis();
        }
      };
      if (pauseHidden) {
        window.addEventListener?.('message', onVisMsg);
        document?.addEventListener?.('visibilitychange', syncVis);
      }
      window.addEventListener?.('pagehide', disconnect);
      connect();
      return {
        close() {
          closed = true;
          if (pauseHidden) {
            window.removeEventListener?.('message', onVisMsg);
            document?.removeEventListener?.('visibilitychange', syncVis);
          }
          window.removeEventListener?.('pagehide', disconnect);
          disconnect();
        },
        isVisible: isVis,
      };
    };
  } else if (typeof baseSubscribeStateSyncEvents === 'function') {
    ns.subscribeStateSyncEvents = (optionsOrFn = {}, maybeOpts = {}) =>
      typeof optionsOrFn === 'function'
        ? baseSubscribeStateSyncEvents(optionsOrFn, { immediate: true, ...maybeOpts })
        : baseSubscribeStateSyncEvents({ immediate: true, ...optionsOrFn });
  }
  ns.apiCall = ns.apiCall || (async function apiCall(path, body = {}) {
    const fn = window.sidecar?.fetch || window.fetch.bind(window);
    const urlToken = ns.getUiToken();
    const res = await fn(path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(urlToken ? { 'X-Sidecar-Token': urlToken } : {}),
      },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  });
  ns.formatStatusBadge = ns.formatStatusBadge || ui.formatStatusBadge || ((rawBadge = '', isRunning = false, isErrored = false) => {
    if (isRunning || rawBadge === 'RUNNING') return { label: 'Running', state: 'running' };
    if (isErrored || rawBadge === 'ERRORED') return { label: 'Error', state: 'errored' };
    if (rawBadge === 'HIBERNATED') return { label: 'Hibernated', state: 'hibernated' };
    if (rawBadge === 'STARTING') return { label: 'Starting', state: 'starting' };
    const fallback = rawBadge ? rawBadge.charAt(0).toUpperCase() + rawBadge.slice(1).toLowerCase() : 'Stopped';
    return { label: fallback, state: 'stopped' };
  });
  ns.openTabContextMenu = ns.openTabContextMenu || ui.openContextMenu;
  ns.closeTabContextMenu = ns.closeTabContextMenu || ui.closeContextMenu;
  ns.setupStripScroll = ns.setupStripScroll || ui.setupStripScroll;
  ns.measureStrip = ns.measureStrip || ui.measureStrip;
  ns.setTabShift = ns.setTabShift || ui.setTabShift;
  ns.getUnshiftedRect = ns.getUnshiftedRect || ui.getUnshiftedRect;
  ns.startInlineRename = ns.startInlineRename || ui.startInlineRename;
  ns.formatCapabilityTier = (tier = 'TIER_1_TELEMETRY') => {
    if (tier === 'TIER_3_AGENT_CONTROL') {
      return { label: 'Tier 3 · Agent Control', state: 'errored', shortLabel: 'Tier 3' };
    }
    if (tier === 'TIER_2_LOCAL_TOOLING') {
      return { label: 'Tier 2 · Local CLI', state: 'hibernated', shortLabel: 'Tier 2' };
    }
    return { label: 'Tier 1 · Telemetry', state: 'running', shortLabel: 'Tier 1' };
  };
  ns.isHostMessage = (source) => {
    for (let w = source ? window : null; w; w = w === w.parent ? null : w.parent) {
      if (source === w) return true;
    }
    return false;
  };
  const SAFE_ID_RE = (ns.SAFE_ID_RE = /^[a-zA-Z0-9._@+-]+(?:\/[a-zA-Z0-9._@+-]+)?$/);
  const LOOPBACK_ORIGIN_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;
  const PLUGIN_ORIGIN_RE = (ns.PLUGIN_ORIGIN_RE = /^plugin:\/\/[a-z0-9][a-z0-9._-]*-\d+\/?$/i);
  ns.isTrustedSidecarOrigin = (origin) => (
    typeof origin === 'string' &&
    Boolean(origin) &&
    origin !== 'null' &&
    ((window.location?.origin && window.location.origin !== 'null' && origin === window.location.origin) ||
      LOOPBACK_ORIGIN_RE.test(origin) ||
      PLUGIN_ORIGIN_RE.test(origin))
  );
  const isSafeId = (val) => (
    typeof val === 'string' &&
    SAFE_ID_RE.test(val.trim()) &&
    !val.trim().split('/').some((s) => s === '.' || s === '..')
  );
  let currentNavScrollId = 0;
  function queryVisibleCard(root, selector) {
    if (typeof root?.querySelectorAll === 'function') {
      const list = root.querySelectorAll(selector);
      if (list && typeof list[Symbol.iterator] === 'function') {
        let sawAny = false;
        for (const el of list) {
          sawAny = true;
          if (el && !el.closest?.('.hidden')) return el;
        }
        if (sawAny) return null;
      }
    }
    const el = root?.querySelector?.(selector) || null;
    return el && !el.closest?.('.hidden') ? el : null;
  }
  function cardSelectorsFor(id, targetTab, subTab, preferSidecar) {
    const esc = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(id)
      : String(id).replace(/["\\]/g, '\\$&');
    const sidecarSel = `.agy-card[data-sidecar-id="${esc}"]`;
    const pluginSels = [
      `.agy-card[data-plugin-dir="${esc}"]`,
      `.agy-card[data-plugin-id="${esc}"]`,
      `.agy-card[data-plugin-name="${esc}"]`,
    ];
    const pkgSel = `.agy-card[data-pkg-id="${esc}"]`;
    if (subTab === 'discover' || targetTab === 'discover') {
      return [pkgSel, ...pluginSels, sidecarSel];
    }
    if (preferSidecar) {
      return [sidecarSel, ...pluginSels];
    }
    return [...pluginSels, sidecarSel];
  }
  ns.handleHangarNavigateMessage = function handleHangarNavigateMessage(event) {
    const data = event?.data;
    if (!data || typeof data !== 'object' || data.type !== 'hangar-navigate' || event?.source === null || !ns.isTrustedSidecarOrigin(event.origin)) {
      return false;
    }
    const rawCandidate = (typeof data.pluginId === 'string' && data.pluginId.trim())
      ? data.pluginId
      : ((typeof data.sidecarId === 'string' && data.sidecarId.trim()) ? data.sidecarId : (data.targetId || ''));
    const rawId = String(rawCandidate).trim();
    if (!isSafeId(rawId)) return false;
    const hasExplicitSidecar = isSafeId(data.targetId) || isSafeId(data.sidecarId);
    const effectiveSidecarId = isSafeId(data.targetId)
      ? data.targetId.trim()
      : (isSafeId(data.sidecarId) ? data.sidecarId.trim() : rawId);
    const targetTab = (typeof data.targetTab === 'string' && data.targetTab)
      ? data.targetTab
      : ((typeof data.tab === 'string' && data.tab) ? data.tab : 'plugins');
    const rawSubTab = targetTab === 'plugins' || targetTab === 'sidecars' ? 'installed' : targetTab;
    const VALID_SUBTABS = new Set(['installed', 'discover', 'sideload', 'settings']);
    const subTab = VALID_SUBTABS.has(rawSubTab) ? rawSubTab : 'installed';
    ns.activeNavigatedPluginId = rawId;
    ns.activeNavigationTarget = { targetTab, pluginId: rawId, sidecarId: effectiveSidecarId };
    if (typeof document !== 'undefined') {
      if (ns._clearCardHighlight) ns._clearCardHighlight();
      document.querySelectorAll?.('.agy-card-highlight, .agy-card-highlight-settled')?.forEach?.((el) => {
        el.classList?.remove?.('agy-card-highlight', 'agy-card-highlight-settled');
      });
    }
    ns.setExtensionsSubTab?.(subTab);
    ns.onHangarNavigate?.({ targetTab, pluginId: rawId, sidecarId: effectiveSidecarId });
    if (typeof document !== 'undefined') {
      const storeView = document.getElementById?.('store-view');
      if (!storeView?.classList || storeView.classList.contains?.('hidden')) {
        const extTab = document.querySelector?.('.agy-tab[data-sidecar-id="__extensions__"]');
        if (extTab && !extTab.classList?.contains?.('active')) {
          extTab.click?.();
        } else if (!extTab) {
          document.getElementById?.('extensions-toggle-btn')?.click?.();
        }
      }
      if (typeof storeView?._switchSubTab === 'function') {
        storeView._switchSubTab(subTab);
      } else {
        document.querySelector?.(`[data-subtab="${subTab}"]`)?.click?.();
      }
      const activePane = storeView?.querySelector?.(`[data-role="pane-${subTab}"]`);
      const queryRoot = typeof activePane?.querySelector === 'function'
        ? activePane
        : (typeof storeView?.querySelector === 'function' ? storeView : document);
      for (const id of new Set([effectiveSidecarId, rawId].filter(Boolean))) {
        const preferSidecar = targetTab === 'sidecars' || id.includes('/') || (hasExplicitSidecar && id === effectiveSidecarId);
        let card = null;
        for (const selector of cardSelectorsFor(id, targetTab, subTab, preferSidecar)) {
          card = queryVisibleCard(queryRoot, selector);
          if (card) break;
        }
        if (card) {
          const navScrollId = ++currentNavScrollId;
          let settleTimer = null;
          let scrollIdleTimer = null;
          let didScroll = false;
          const settlePulse = () => {
            if (settleTimer && typeof clearTimeout === 'function') {
              clearTimeout(settleTimer);
              settleTimer = null;
            }
            card.classList?.add?.('agy-card-highlight-settled');
          };
          const startPulse = () => {
            if (settleTimer && typeof clearTimeout === 'function') clearTimeout(settleTimer);
            card.removeEventListener?.('animationend', settlePulse);
            card.classList?.remove?.('agy-card-highlight', 'agy-card-highlight-settled');
            void card.offsetWidth;
            card.classList?.add?.('agy-card-highlight');
            card.addEventListener?.('animationend', settlePulse, { once: true });
            if (typeof setTimeout === 'function') {
              settleTimer = setTimeout(settlePulse, 1500);
              settleTimer?.unref?.();
            }
          };
          const detachScrollListeners = () => {
            if (scrollIdleTimer && typeof clearTimeout === 'function') {
              clearTimeout(scrollIdleTimer);
              scrollIdleTimer = null;
            }
            storeView?.removeEventListener?.('scrollend', onScrollEnd);
            storeView?.removeEventListener?.('scroll', onScroll);
          };
          const onScrollEnd = () => {
            detachScrollListeners();
            if (navScrollId === currentNavScrollId) startPulse();
          };
          const onScroll = () => {
            didScroll = true;
            if (scrollIdleTimer && typeof clearTimeout === 'function') clearTimeout(scrollIdleTimer);
            if (typeof setTimeout === 'function') {
              scrollIdleTimer = setTimeout(() => {
                detachScrollListeners();
                if (didScroll && navScrollId === currentNavScrollId) startPulse();
              }, 120);
              scrollIdleTimer?.unref?.();
            }
          };
          const clearAll = () => {
            ++currentNavScrollId;
            if (settleTimer && typeof clearTimeout === 'function') clearTimeout(settleTimer);
            detachScrollListeners();
            card.removeEventListener?.('animationend', settlePulse);
            document.removeEventListener?.('pointerdown', clearAll, true);
            document.removeEventListener?.('keydown', clearAll, true);
            document.removeEventListener?.('wheel', clearAll, true);
            card.classList?.remove?.('agy-card-highlight', 'agy-card-highlight-settled');
            if (ns._clearCardHighlight === clearAll) ns._clearCardHighlight = null;
          };
          ns._clearCardHighlight = clearAll;
          const scrollResult = card.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
          startPulse();
          if (typeof scrollResult?.then === 'function') {
            scrollResult.then(() => {
              if (navScrollId === currentNavScrollId) startPulse();
            }, () => {});
          } else {
            storeView?.addEventListener?.('scrollend', onScrollEnd, { once: true });
            storeView?.addEventListener?.('scroll', onScroll, { passive: true });
            if (typeof setTimeout === 'function') {
              scrollIdleTimer = setTimeout(detachScrollListeners, 150);
              scrollIdleTimer?.unref?.();
            }
          }
          document.addEventListener?.('pointerdown', clearAll, true);
          document.addEventListener?.('keydown', clearAll, true);
          document.addEventListener?.('wheel', clearAll, { capture: true, passive: true });
          break;
        }
      }
    }
    return true;
  };
  window.addEventListener?.('message', (e) => ns.handleHangarNavigateMessage(e));
})();
