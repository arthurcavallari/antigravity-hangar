/** @fileoverview Persistent child sidecar iframes, postMessage relay, and cross-pane tab drag controller. */
(function () {
  const ns = (window.Hangar = window.Hangar || {});
  const deckFrames = new Map();
  const childDynamicTitles = new Map();
  let latestThemeEvent = null;
  let latestWorkspaceEvent = null;
  let latestKeybindingsEvent = null;
  let lastConfigThemeSig = '';
  let hasLiveHostTheme = false;
  ns.getLatestThemeEvent = () => latestThemeEvent;
  ns.getLatestKeybindingsEvent = () => latestKeybindingsEvent;
  ns.getChildDynamicTitle = (sidecarId) => childDynamicTitles.get(sidecarId) || '';
  ns.VISIBILITY_MESSAGE_TYPE = 'sidecar-visibility';

  function broadcastToChildFrames(messageData) {
    if (!messageData) return;
    const extra = typeof document.querySelectorAll === 'function'
      ? document.querySelectorAll('.term-jetbox-frame, .term-sidechat-frame')
      : [];
    for (const frame of [...deckFrames.values(), ...extra]) {
      try {
        frame.contentWindow?.postMessage(messageData, '*');
      } catch {
        /* ignore */
      }
    }
  }

  let lastAppFontScale = '';
  ns.applyThemePayload = function applyThemePayload(payload, fromHostMessage = false) {
    if (!payload || typeof payload.cssVariables !== 'object') return;
    const rootStyle = document.documentElement.style;
    if (!fromHostMessage) {
      const nextScale = payload.cssVariables['--app-font-scale'] || '';
      const nextFontSize = payload.cssVariables['--font-size'] || '';
      if (nextScale) {
        rootStyle.setProperty('--app-font-scale', nextScale);
        if (nextFontSize) rootStyle.setProperty('--font-size', nextFontSize);
      } else {
        rootStyle.removeProperty?.('--app-font-scale');
        rootStyle.removeProperty?.('--font-size');
      }
      if (nextScale !== lastAppFontScale) {
        lastAppFontScale = nextScale;
        if (hasLiveHostTheme && latestThemeEvent?.payload?.cssVariables) {
          if (nextScale) {
            latestThemeEvent.payload.cssVariables['--app-font-scale'] = nextScale;
            if (nextFontSize) latestThemeEvent.payload.cssVariables['--font-size'] = nextFontSize;
          } else {
            delete latestThemeEvent.payload.cssVariables['--app-font-scale'];
            delete latestThemeEvent.payload.cssVariables['--font-size'];
          }
          broadcastToChildFrames(latestThemeEvent);
        }
      }
    }
    if (fromHostMessage) {
      hasLiveHostTheme = true;
      if (lastAppFontScale && !payload.cssVariables['--app-font-scale']) {
        payload.cssVariables['--app-font-scale'] = lastAppFontScale;
      }
    } else {
      if (hasLiveHostTheme) return;
      const sig = JSON.stringify(payload.cssVariables);
      if (sig === lastConfigThemeSig && latestThemeEvent) return;
      lastConfigThemeSig = sig;
    }
    const hasHostFollowVars = Boolean(
      payload.cssVariables['--background'] ||
      payload.cssVariables['--foreground'] ||
      payload.cssVariables['--card'],
    );
    for (const [key, val] of Object.entries(payload.cssVariables)) {
      if (!val) continue;
      if (hasHostFollowVars && key.startsWith('--agy-')) {
        rootStyle.removeProperty?.(key);
      } else {
        rootStyle.setProperty(key, val);
      }
    }
    const isLight = payload.themeType === 'light' || payload.isDark === false;
    if (document.documentElement?.dataset) {
      document.documentElement.dataset.theme = isLight ? 'light' : 'dark';
    }
    rootStyle.colorScheme = isLight ? 'light' : 'dark';
    (ns.applyAgyThemeFromPayload || window.AgyShell?.applyAgyThemeFromPayload)?.(payload);
    if (document.body) {
      document.body.style.fontFamily = payload.cssVariables['--vscode-font-family'] ||
        'var(--font-sans, var(--vscode-font-family, system-ui, sans-serif))';
      document.body.classList.toggle('theme-light', isLight);
      document.body.classList.toggle('theme-dark', !isLight);
    }
    latestThemeEvent = { type: 'theme-change', payload };
    broadcastToChildFrames(latestThemeEvent);
  };

  const CHILD_HOST_RELAY_TYPES = new Set([
    'toggle-aux-pane',
    'toggle-conversation',
    'close-conversation',
    'new-conversation',
    'add-artifact-comment',
    'replace-artifact-comment',
    'remove-artifact-comment',
    'open-external',
    'connect-plugin',
    'open-host-route',
    'sidecar-key-event',
    'request-credential-refresh',
  ]);

  const RELAY_PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
  const RELAY_MAX_URL_LEN = 8192;
  const RELAY_MAX_PLUGINS = 4;
  const RELAY_MAX_COMMENT_ID_LEN = 128;
  const RELAY_MAX_ROUTE_ID_LEN = 128;
  const RELAY_MAX_ROUTE_PATH_LEN = 8192;
  const RELAY_MAX_PENDING_ROUTES = 64;
  const RELAY_MAX_PENDING_ROUTES_PER_FRAME = 4;
  const RELAY_ROUTE_TTL_MS = 1000;
  const initializedRelayWindows = new WeakSet();

  let nextHostRouteSeq = 0;
  const hostRoutePending = new Map(); // hostReqId -> { frame, rawReqId, targetOrigin, timer }

  const normalizeHostRoutePath = (raw) => {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > RELAY_MAX_ROUTE_PATH_LEN) return '';
    if (raw !== raw.trim() || !raw.startsWith('/') || raw.startsWith('//')) return '';
    if (/[?#\\\x00-\x1f\x7f]/.test(raw)) return '';
    return raw;
  };

  const replyHostRouteToChild = (frame, targetOrigin, requestId, handled) => {
    const destOrigin =
      typeof targetOrigin === 'string' && targetOrigin && targetOrigin !== 'null' ? targetOrigin : '*';
    try {
      frame?.contentWindow?.postMessage(
        { type: 'open-host-route-result', payload: { requestId, handled: Boolean(handled) } },
        destOrigin,
      );
    } catch {
      /* frame detached */
    }
  };

  const purgePendingRoutesForFrame = (frame) => {
    if (!frame) return;
    for (const [hostReqId, entry] of [...hostRoutePending.entries()]) {
      if (entry.frame === frame) {
        hostRoutePending.delete(hostReqId);
        if (entry.timer !== null && typeof clearTimeout === 'function') clearTimeout(entry.timer);
      }
    }
  };

  // M-8: Isolate artifact comment IDs per child frame so multiplexed child sidecars cannot collide or spoof each other.
  let nextFrameCommentPrefixSeq = 1;
  let nextCompactCommentSeq = 1;
  const frameCommentPrefix = new WeakMap();
  const frameCommentMap = new WeakMap(); // frame -> Map<rawChildId, hostId>
  const hostCommentOwner = new Map(); // hostId -> { frame, rawId }
  const HANGAR_NAMESPACED_COMMENT_RE = /^hf\d+:/;

  const purgeCommentsForFrame = (frame) => {
    if (!frame) return;
    frameCommentMap.delete(frame);
    for (const [hostId, owner] of [...hostCommentOwner.entries()]) {
      if (owner.frame === frame) hostCommentOwner.delete(hostId);
    }
  };

  const getFramePrefix = (frame) => {
    let prefix = frameCommentPrefix.get(frame);
    if (!prefix) {
      prefix = `hf${nextFrameCommentPrefixSeq++}:`;
      frameCommentPrefix.set(frame, prefix);
    }
    return prefix;
  };

  const getFrameCommentMap = (frame) => {
    let map = frameCommentMap.get(frame);
    if (!map) {
      map = new Map();
      frameCommentMap.set(frame, map);
    }
    return map;
  };

  const namespaceChildCommentId = (frame, rawId, createIfMissing = true) => {
    const map = getFrameCommentMap(frame);
    let hostId = map.get(rawId);
    if (!hostId && createIfMissing) {
      const prefix = getFramePrefix(frame);
      hostId = prefix.length + rawId.length <= RELAY_MAX_COMMENT_ID_LEN
        ? `${prefix}${rawId}`
        : `${prefix}#${nextCompactCommentSeq++}`;
      map.set(rawId, hostId);
      hostCommentOwner.set(hostId, { frame, rawId });
    }
    return hostId || null;
  };

  const sanitizeChildHostRelayMessage = (type, data, childFrame) => {
    const payload = data?.payload;
    if (type === 'add-artifact-comment' || type === 'replace-artifact-comment') {
      if (!payload || typeof payload !== 'object') return data;
      const rawId = payload.id;
      if (rawId === undefined) return data;
      if (typeof rawId !== 'string' || !rawId.trim() || rawId.length > RELAY_MAX_COMMENT_ID_LEN) return null;
      const hostId = namespaceChildCommentId(childFrame, rawId, true);
      return { ...data, payload: { ...payload, id: hostId } };
    }
    if (type === 'remove-artifact-comment') {
      const rawId = payload?.id;
      if (typeof rawId !== 'string' || !rawId.trim() || rawId.length > RELAY_MAX_COMMENT_ID_LEN) return null;
      const map = getFrameCommentMap(childFrame);
      const existingHostId = map.get(rawId);
      const hostId = existingHostId || `${getFramePrefix(childFrame)}${rawId}`;
      if (hostId.length > RELAY_MAX_COMMENT_ID_LEN) return null;
      map.delete(rawId);
      hostCommentOwner.delete(hostId);
      return { type, payload: { id: hostId } };
    }
    if (type === 'open-external') {
      const rawUrl = typeof payload?.url === 'string' ? payload.url.trim() : '';
      if (!rawUrl || rawUrl.length > RELAY_MAX_URL_LEN) return null;
      let parsed;
      try {
        parsed = new URL(rawUrl);
      } catch {
        return null;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      if (parsed.username || parsed.password || parsed.href.length > RELAY_MAX_URL_LEN) return null;
      return { type, payload: { url: parsed.href } };
    }
    if (type === 'connect-plugin') {
      const rawIds = typeof payload?.pluginIds === 'string'
        ? [payload.pluginIds]
        : Array.isArray(payload?.pluginIds)
          ? payload.pluginIds
          : [];
      const seen = new Set();
      const pluginIds = [];
      for (const item of rawIds) {
        if (typeof item !== 'string') continue;
        const clean = item.trim();
        if (!RELAY_PLUGIN_ID_RE.test(clean) || seen.has(clean)) continue;
        seen.add(clean);
        pluginIds.push(clean);
        if (pluginIds.length >= RELAY_MAX_PLUGINS) break;
      }
      return pluginIds.length > 0 ? { type, payload: { pluginIds } } : null;
    }
    return data;
  };

  const findDeckSidecarByWindow = (src) => {
    if (!src) return null;
    for (const [id, frame] of deckFrames.entries()) {
      if (frame.contentWindow === src) return { id, frame };
    }
    return null;
  };

  const findChildFrameByWindow = (src) => {
    if (!src) return null;
    const deckMatch = findDeckSidecarByWindow(src);
    if (deckMatch) return deckMatch.frame;
    const extra = typeof document.querySelectorAll === 'function'
      ? document.querySelectorAll('iframe.child-sidecar-frame, iframe.term-jetbox-frame, iframe.term-sidechat-frame')
      : [];
    return [...extra].find((f) => f.contentWindow === src) || null;
  };

  const isTrustedChildFrameEvent = (event, frame) => {
    const origin = event?.origin;
    if (typeof origin !== 'string' || !origin || origin === 'null') return false;
    if (ns.isTrustedSidecarOrigin && !ns.isTrustedSidecarOrigin(origin)) return false;
    const rawSrc = frame?.dataset?.loadedUrl || frame?.src || frame?.getAttribute?.('src') || '';
    if (rawSrc) {
      try {
        const expected = new URL(rawSrc, window.location?.href || 'http://127.0.0.1').origin;
        if (expected && expected !== 'null') return origin === expected;
      } catch {
        /* fall through to trusted sidecar origin check */
      }
    }
    return Boolean(ns.isTrustedSidecarOrigin ? ns.isTrustedSidecarOrigin(origin) : false);
  };

  const syncSidecarTabDomTitle = (childId, cleanTitle) => {
    let fallbackLabel = childId;
    for (const el of document.querySelectorAll?.('.agy-tab[data-sidecar-id]') || []) {
      const id = el.dataset?.sidecarId || el.getAttribute?.('data-sidecar-id') || '';
      if (id !== childId) continue;
      const sc = el._sc;
      const fallback = sc?.displayName || el._item?.displayName || childId;
      fallbackLabel = fallback;
      const nextLabel = cleanTitle || fallback;
      const lbl = el.querySelector?.('.agy-tab-label');
      if (lbl) lbl.textContent = nextLabel;
      const badgeInfo = sc ? ns.formatStatusBadge?.(sc.statusBadge, sc.isRunning, sc.isErrored) : null;
      const pinSuffix = sc?.isPinned ? ' · Pinned' : '';
      const nextTitle = sc && badgeInfo
        ? `${nextLabel} (${badgeInfo.label} · ${sc.scope === 'global' ? 'Global' : 'Workspace'}${pinSuffix})`
        : nextLabel;
      el.title = nextTitle;
      el.setAttribute?.('title', nextTitle);
      if (el._item && typeof el._item === 'object') {
        el._item.label = nextLabel;
        el._item.title = nextTitle;
      }
    }
    for (const ov of document.querySelectorAll?.('.agy-tab-overflow-item[data-sidecar-id], .agy-tab-overflow-item[data-tab-id]') || []) {
      const ovId = ov.dataset?.sidecarId || ov.dataset?.tabId || ov.getAttribute?.('data-sidecar-id') || ov.getAttribute?.('data-tab-id') || '';
      if (ovId !== childId) continue;
      const ovLbl = ov.querySelector?.('.agy-tab-overflow-item-title, .agy-tab-label');
      if (ovLbl) ovLbl.textContent = cleanTitle || ov._fallbackLabel || fallbackLabel;
    }
  };

  ns.initPostMessageRelayBridge = function initPostMessageRelayBridge() {
    if (typeof window === 'object' && window) {
      if (initializedRelayWindows.has(window)) return;
      initializedRelayWindows.add(window);
    }
    window.addEventListener('message', (event) => {
      const type = event.data?.type;
      if (!type) return;
      if (type === 'set-tab-title') {
        const deckMatch = findDeckSidecarByWindow(event.source);
        if (!deckMatch || !isTrustedChildFrameEvent(event, deckMatch.frame)) return;
        const childId = deckMatch.id;
        const rawTitle = event.data?.payload?.title;
        const cleanTitle = typeof rawTitle === 'string' ? rawTitle.trim().slice(0, 200) : '';
        if (cleanTitle) childDynamicTitles.set(childId, cleanTitle);
        else childDynamicTitles.delete(childId);
        syncSidecarTabDomTitle(childId, cleanTitle);
        return;
      }
      const isChildHostRelay = CHILD_HOST_RELAY_TYPES.has(type);
      let childFrame = null;
      if (isChildHostRelay) {
        childFrame = findChildFrameByWindow(event.source);
        if (!childFrame || !isTrustedChildFrameEvent(event, childFrame)) return;
      } else if (!ns.isHostMessage(event.source)) {
        return;
      }
      if (type === 'theme-change' && event.data?.payload) {
        ns.applyThemePayload(event.data.payload, true);
      } else if (type === 'workspace-change') {
        latestWorkspaceEvent = event.data;
        broadcastToChildFrames(event.data);
      } else if (type === 'host-keybindings-change') {
        latestKeybindingsEvent = event.data;
        broadcastToChildFrames(event.data);
      } else if (type === 'artifact-comment-removed') {
        const hostId = event.data?.payload?.id;
        if (typeof hostId === 'string' && hostCommentOwner.has(hostId)) {
          const owner = hostCommentOwner.get(hostId);
          hostCommentOwner.delete(hostId);
          frameCommentMap.get(owner.frame)?.delete(owner.rawId);
          try {
            owner.frame.contentWindow?.postMessage(
              { type: 'artifact-comment-removed', payload: { id: owner.rawId } },
              '*',
            );
          } catch {
            /* frame detached */
          }
        } else if (typeof hostId !== 'string' || !HANGAR_NAMESPACED_COMMENT_RE.test(hostId)) {
          broadcastToChildFrames(event.data);
        }
      } else if (type === 'open-host-route-result') {
        const hostReqId = event.data?.payload?.requestId;
        if (typeof hostReqId === 'string' && hostRoutePending.has(hostReqId)) {
          const owner = hostRoutePending.get(hostReqId);
          hostRoutePending.delete(hostReqId);
          if (owner.timer !== null && typeof clearTimeout === 'function') clearTimeout(owner.timer);
          replyHostRouteToChild(owner.frame, owner.targetOrigin, owner.rawReqId, event.data?.payload?.handled === true);
        }
      } else if (type === 'open-host-route') {
        const rawReqId = event.data?.payload?.requestId;
        if (typeof rawReqId !== 'string' || !rawReqId.trim() || rawReqId.length > RELAY_MAX_ROUTE_ID_LEN) return;
        const safePath = normalizeHostRoutePath(event.data?.payload?.path);
        const isHiddenTab = Boolean(
          childFrame?.dataset?.visible === '0' ||
          childFrame?.classList?.contains?.('hidden') ||
          childFrame?.closest?.('.hidden'),
        );
        const isFocusedFrame = document.activeElement === childFrame;
        const hasHostParent = Boolean(window.parent && window.parent !== window);
        if (!safePath || isHiddenTab || !isFocusedFrame || !hasHostParent) {
          replyHostRouteToChild(childFrame, event.origin, rawReqId, false);
          return;
        }
        let framePendingCount = 0;
        for (const entry of hostRoutePending.values()) {
          if (entry.frame === childFrame) framePendingCount++;
        }
        if (
          framePendingCount >= RELAY_MAX_PENDING_ROUTES_PER_FRAME ||
          hostRoutePending.size >= RELAY_MAX_PENDING_ROUTES
        ) {
          replyHostRouteToChild(childFrame, event.origin, rawReqId, false);
          return;
        }
        const hostReqId = `${getFramePrefix(childFrame)}r${++nextHostRouteSeq}`;
        const timer = typeof setTimeout === 'function'
          ? setTimeout(() => { hostRoutePending.delete(hostReqId); }, RELAY_ROUTE_TTL_MS)
          : null;
        hostRoutePending.set(hostReqId, {
          frame: childFrame,
          rawReqId,
          targetOrigin: event.origin,
          timer,
        });
        window.parent.postMessage({ type: 'open-host-route', payload: { requestId: hostReqId, path: safePath } }, '*');
      } else if (isChildHostRelay && window.parent && window.parent !== window) {
        const safeMsg = sanitizeChildHostRelayMessage(type, event.data, childFrame);
        if (safeMsg) window.parent.postMessage(safeMsg, '*');
      }
    });
  };

  function postFrameVisibility(frame) {
    try {
      frame.contentWindow?.postMessage(
        { type: ns.VISIBILITY_MESSAGE_TYPE, payload: { visible: frame.dataset.visible === '1' } },
        '*',
      );
    } catch {
      /* ignore */
    }
  }

  function setFrameVisibility(frame, visible) {
    const next = visible ? '1' : '0';
    if (frame.dataset.visible === next) return;
    frame.dataset.visible = next;
    postFrameVisibility(frame);
  }

  ns.syncDeckVisibility = function syncDeckVisibility() {
    const hostHidden = Boolean(ns.isHostHidden?.());
    for (const frame of deckFrames.values()) {
      const inSlot = Boolean(frame.classList?.contains?.('visible'));
      setFrameVisibility(frame, inSlot && !hostHidden);
    }
  };

  function stripConversationParam(rawUrl = '') {
    try {
      const parsed = new URL(rawUrl);
      parsed.searchParams.delete('conversationId');
      return parsed.toString();
    } catch {
      return rawUrl;
    }
  }

  ns.clampSplitHeight = (rawPx) => Math.max(
    80,
    Math.min(Math.max(120, (window.innerHeight || 600) - 150), Math.round(Number(rawPx) || 185)),
  );

  function cleanupAllDragGhosts() {
    Object.assign(ns, { isPointerOnTab: false, pointerTermInstanceId: '', pointerSideChatInstanceId: '' });
    ns.clearAllTermDropIndicators?.();
    document.querySelectorAll?.('.agy-tab-drag-ghost').forEach((el) => el.remove());
    document.querySelectorAll?.('.agy-tab').forEach((el) => {
      el.classList.remove('is-dragging-source', 'merge-drop-target');
      ns.setTabShift?.(el, 0);
    });
    document.body?.classList?.remove('dragging-tab');
    document.querySelectorAll?.('.split-drop-target').forEach((el) => el.classList.remove('split-drop-target'));
  }

  window.addEventListener?.('blur', cleanupAllDragGhosts);

  ns.bindHangarTabDrag = function bindHangarTabDrag(btn, sc) {
    const d = { pane: 'single', beforeId: null, drop: null, timer: null, hoverId: '', previewId: '' };
    const clearHover = () => {
      if (d.timer) clearTimeout(d.timer);
      Object.assign(d, { timer: null, hoverId: '' });
    };
    window.AgyUI?.bindTabDragController?.(btn, {
      tabSelector: '.agy-tab[data-sidecar-id]',
      pinnedRole: 'hub-add-tab',
      onDragStart: () => {
        ns.isPointerOnTab = true;
        Object.assign(d, { pane: btn._opts?.pane || 'single', beforeId: null, drop: null });
      },
      shouldDetach: (e) => {
        const pane = btn._opts?.pane || 'single';
        const splitEnabled = Boolean(btn._opts?.splitEnabled);
        const curId = btn._sc?.sidecarId || sc.sidecarId;
        const handleRect = splitEnabled ? document.getElementById('split-resize-handle')?.getBoundingClientRect() : null;
        const midY = handleRect ? handleRect.top + handleRect.height / 2 : window.innerHeight / 2;
        d.pane = !splitEnabled ? 'single' : (e.clientY < midY ? 'top' : 'bottom');
        d.drop = btn._sc?.isTerminal
          ? ns.inspectHangarPointerOverTerminal?.(e.clientX, e.clientY, curId, d.pane !== pane)
          : null;
        return Boolean(d.drop || d.pane !== pane);
      },
      getMergeSpanFactor: (sib) => (
        btn._sc?.isTerminal && sib?._sc?.isTerminal ? 0.12 : 1.0
      ),
      onOutOfRailMove: (e, dragState) => {
        document.querySelectorAll('.split-drop-target').forEach((el) => el.classList.remove('split-drop-target'));
        if (d.drop) {
          if (d.drop.zone === 'hub-tab' && d.hoverId !== d.drop.targetInstanceTabId) {
            clearHover();
            d.hoverId = d.drop.targetInstanceTabId;
            d.timer = setTimeout(() => {
              Object.assign(d, { timer: null, previewId: d.drop.targetInstanceTabId });
              btn._opts?.onPreviewTerminalSlot?.(d.drop.targetInstanceTabId, d.drop.pane);
            }, 350);
          } else if (d.drop.zone !== 'hub-tab') {
            clearHover();
          }
          return;
        }
        clearHover();
        if (d.previewId) {
          d.previewId = '';
          btn._opts?.onPreviewTerminalSlot?.('', btn._opts?.pane || 'single');
        }
        const tBar = document.getElementById(d.pane === 'top' ? 'chrome-bar' : 'bottom-tab-bar');
        const tRect = tBar?.getBoundingClientRect();
        const inBar = !tRect || !tRect.height || (e.clientY >= tRect.top - 14 && e.clientY <= tRect.bottom + 4);
        const isPin = Boolean(btn._sc?.isPinned);
        d.beforeId = null;
        const targetStrip = document.getElementById(d.pane === 'top' ? 'tab-strip' : 'bottom-tab-strip');
        Array.from(targetStrip?.querySelectorAll('.agy-tab[data-sidecar-id]') || []).forEach((sib) => {
          const sibPin = sib.dataset.pinned === 'true';
          const r = ns.getUnshiftedRect ? ns.getUnshiftedRect(sib) : sib.getBoundingClientRect();
          const sameKind = Boolean(btn._sc?.isTerminal && ns.isTerminalTabId?.(sib.dataset.sidecarId));
          const beforeSib = (isPin && !sibPin) || (isPin === sibPin && e.clientX < r.left + r.width * (sameKind ? 0.12 : 0.5));
          if (inBar && d.beforeId === null && beforeSib) {
            d.beforeId = sib.dataset.sidecarId;
          }
          ns.setTabShift?.(sib, inBar && d.beforeId !== null ? dragState.draggedSlot : 0);
        });
        tBar?.classList.add('split-drop-target');
        if (!inBar) {
          document.querySelector(d.pane === 'top' ? '.slot-top:not(.hidden)' : '.slot-bottom:not(.hidden)')?.classList.add('split-drop-target');
        }
      },
      onClearPreview: () => {
        clearHover();
        cleanupAllDragGhosts();
      },
      onDrop: (_e, dragState, cancelled) => {
        const pane = btn._opts?.pane || 'single';
        const curId = btn._sc?.sidecarId || sc.sidecarId;
        if (cancelled) {
          btn._opts?.onPreviewTerminalSlot?.('', pane);
          return;
        }
        if (d.drop && btn._opts?.onDropIntoTerminal) {
          btn._opts.onDropIntoTerminal({ sourceSidecarId: curId, ...d.drop });
          return;
        }
        if (dragState?.locked) {
          const otherIds = dragState.sourceTabs
            .filter((_, idx) => idx !== dragState.draggedIndex)
            .map((el) => el.dataset.sidecarId);
          const rawDropIdx = dragState.dropIdx ?? dragState.draggedIndex;
          const toIdx = rawDropIdx > dragState.draggedIndex ? rawDropIdx - 1 : rawDropIdx;
          d.beforeId = toIdx < otherIds.length ? otherIds[toIdx] : null;
        }
        btn._opts?.onDropTab?.({ sidecarId: curId, sourcePane: pane, targetPane: d.pane, beforeTabId: d.beforeId });
      },
    });
  };

  ns.reconcileIframeDeck = function reconcileIframeDeck({ state, els, onRefreshState }) {
    const splitEnabled = Boolean(state.layout?.splitViewEnabled);
    const { workspaceTabs, bottomTabs, activeSingleId, activeTopId } = ns.partitionSplitTabs(
      state.sidecars || [],
      state.layout,
      state.terminals || [],
    );
    const openSidecarIds = new Set((workspaceTabs || []).map((t) => t.sidecarId));
    els.mainViewport.classList.toggle('is-split', splitEnabled);
    els.splitDividerGroup?.classList.toggle('hidden', !splitEnabled);
    if (splitEnabled && !state.isResizingSplit) {
      els.mainViewport.style.setProperty('--split-top-height', `${ns.clampSplitHeight(state.layout?.pinnedTopHeightPx)}px`);
    }
    const bottomIds = new Set(bottomTabs.map((s) => s.sidecarId));
    const isSpecialBottom =
      (state.layout?.terminalDisplayMode === 'button' && state.bottomActiveTabId === ns.TERMINAL_TAB_ID && (typeof ns.isMainTerminalOpen === 'function' ? ns.isMainTerminalOpen() : true)) ||
      (state.layout?.extensionsDisplayMode === 'button' && state.bottomActiveTabId === ns.EXTENSIONS_TAB_ID);
    if (splitEnabled && (!state.bottomActiveTabId || (!bottomIds.has(state.bottomActiveTabId) && !isSpecialBottom))) {
      state.bottomActiveTabId = bottomTabs[0]?.sidecarId || '';
    }
    const topSlotId = splitEnabled ? activeTopId : activeSingleId;
    const bottomSlotId = splitEnabled ? state.bottomActiveTabId : '';
    const presentSidecarIds = new Set((state.sidecars || []).map((s) => s.sidecarId));
    for (const [id, frame] of [...deckFrames.entries()]) {
      if (!presentSidecarIds.has(id)) {
        purgePendingRoutesForFrame(frame);
        purgeCommentsForFrame(frame);
        frame?.remove();
        deckFrames.delete(id);
        childDynamicTitles.delete(id);
      }
    }
    for (const id of [...childDynamicTitles.keys()]) {
      if (!presentSidecarIds.has(id)) childDynamicTitles.delete(id);
    }
    for (const sc of state.sidecars || []) {
      if (!openSidecarIds.has(sc.sidecarId) || !sc.isRunning || !sc.iframeUrl) {
        const prevFrame = deckFrames.get(sc.sidecarId);
        purgePendingRoutesForFrame(prevFrame);
        purgeCommentsForFrame(prevFrame);
        prevFrame?.remove();
        deckFrames.delete(sc.sidecarId);
        childDynamicTitles.delete(sc.sidecarId);
        continue;
      }
      const sanitizeFrameUrl = (raw = '') => {
        try {
          const u = new URL(raw);
          if (u.searchParams.get('conversationId') === '_new') u.searchParams.delete('conversationId');
          return u.toString();
        } catch {
          return raw;
        }
      };
      const cleanIframeUrl = sanitizeFrameUrl(sc.iframeUrl);
      const baseKey = stripConversationParam(cleanIframeUrl);
      const restartSig = sc.startTimeMs !== undefined && sc.startTimeMs !== null ? String(sc.startTimeMs) : '';
      const frameTitle = `${sc.displayName || sc.sidecarId} Sidecar`;
      let frame = deckFrames.get(sc.sidecarId);
      if (!frame) {
        frame = Object.assign(document.createElement('iframe'), {
          className: 'child-sidecar-frame',
          src: cleanIframeUrl,
          title: frameTitle,
          allow: ns.SIDECAR_IFRAME_ALLOW || '',
        });
        frame.setAttribute?.('title', frameTitle);
        if (ns.SIDECAR_IFRAME_ALLOW) frame.setAttribute?.('allow', ns.SIDECAR_IFRAME_ALLOW);
        Object.assign(frame.dataset, { sidecarId: sc.sidecarId, baseKey, loadedUrl: cleanIframeUrl, restartSig });
        frame.addEventListener('load', () => {
          purgePendingRoutesForFrame(frame);
          if (latestThemeEvent) frame.contentWindow?.postMessage(latestThemeEvent, '*');
          if (latestWorkspaceEvent) frame.contentWindow?.postMessage(latestWorkspaceEvent, '*');
          if (latestKeybindingsEvent) frame.contentWindow?.postMessage(latestKeybindingsEvent, '*');
          postFrameVisibility(frame);
        });
        els.mainViewport.appendChild(frame);
        deckFrames.set(sc.sidecarId, frame);
      } else {
        if (frame.title !== frameTitle) {
          frame.title = frameTitle;
          frame.setAttribute?.('title', frameTitle);
        }
        const didRestartOnSamePort = Boolean(restartSig && frame.dataset.restartSig && frame.dataset.restartSig !== restartSig);
        if (restartSig && !frame.dataset.restartSig) {
          frame.dataset.restartSig = restartSig;
        }
        if (frame.dataset.baseKey !== baseKey || didRestartOnSamePort) {
          purgePendingRoutesForFrame(frame);
          purgeCommentsForFrame(frame);
          childDynamicTitles.delete(sc.sidecarId);
          syncSidecarTabDomTitle(sc.sidecarId, '');
          Object.assign(frame.dataset, { baseKey, loadedUrl: cleanIframeUrl, restartSig });
          frame.src = cleanIframeUrl;
        } else if (frame.dataset.loadedUrl !== cleanIframeUrl) {
          frame.dataset.loadedUrl = cleanIframeUrl;
          try {
            const convId = new URL(cleanIframeUrl).searchParams.get('conversationId') || '';
            frame.contentWindow?.postMessage({ type: 'conversation-change', payload: { conversationId: convId } }, '*');
          } catch {
            /* ignore */
          }
        }
      }
      const isTop = sc.sidecarId === topSlotId;
      const isBottom = splitEnabled && sc.sidecarId === bottomSlotId;
      frame.classList.toggle('visible', isTop || isBottom);
      frame.classList.toggle('slot-top', isTop);
      frame.classList.toggle('slot-bottom', isBottom);
      setFrameVisibility(frame, (isTop || isBottom) && !ns.isHostHidden?.());
    }
    const storeInTop = topSlotId === ns.EXTENSIONS_TAB_ID;
    const storeInBottom = splitEnabled && bottomSlotId === ns.EXTENSIONS_TAB_ID;
    els.storeView.classList.toggle('hidden', !storeInTop && !storeInBottom);
    els.storeView.classList.toggle('slot-top', storeInTop);
    els.storeView.classList.toggle('slot-bottom', storeInBottom);
    const syncEmpty = (emptyEl, mounted, slotId, label) => {
      if (!emptyEl) return;
      emptyEl.classList.toggle('hidden', Boolean(mounted));
      if (!mounted) {
        const msg = slotId
          ? 'Sidecar is hibernated or stopped — enable it in 🧩 Extensions'
          : `No tab in ${label} — drag a tab here`;
        const sig = `${slotId || ''}::${msg}`;
        if (emptyEl.dataset.msg !== sig) {
          emptyEl.dataset.msg = sig;
          ns.setHtml(emptyEl, ns.html`
            <div class="empty-split-zone">
              <span>${ns.escHtml(msg)}</span>
              ${slotId ? ns.html`
                <button type="button" class="agy-btn agy-btn-primary has-icon" data-role="enable-sidecar" data-sidecar-id="${ns.escHtml(slotId)}">
                  ${ns.iconSvg('play_arrow', 16)}
                  <span>Enable Sidecar</span>
                </button>
              ` : ''}
            </div>
          `);
          const enableBtn = emptyEl.querySelector?.('[data-role="enable-sidecar"]');
          enableBtn?.addEventListener?.('click', async () => {
            if (enableBtn.disabled) return;
            enableBtn.disabled = true;
            try {
              await ns.apiCall?.('/api/sidecar/manage', {
                sidecarId: slotId,
                action: 'SIDECAR_ACTION_ENABLE',
              });
              await onRefreshState?.();
            } finally {
              enableBtn.disabled = false;
            }
          });
        }
      }
    };
    const hasTop = storeInTop ||
      Boolean(ns.isTerminalTabId?.(topSlotId)) ||
      Boolean(ns.isSideChatTabId?.(topSlotId)) ||
      (topSlotId && deckFrames.has(topSlotId));
    const hasBot = !splitEnabled ||
      storeInBottom ||
      Boolean(ns.isTerminalTabId?.(bottomSlotId)) ||
      Boolean(ns.isSideChatTabId?.(bottomSlotId)) ||
      (bottomSlotId && deckFrames.has(bottomSlotId));
    syncEmpty(els.emptyTopState, hasTop, topSlotId, 'Top Split');
    syncEmpty(els.emptyDeckState, hasBot, bottomSlotId, 'Bottom Split');
  };
})();
