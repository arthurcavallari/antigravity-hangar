/** @fileoverview Workspace layout persistence, tab ordering, split/merge orchestration, and context menu actions. */
(function () {
  const ns = (window.Hangar = window.Hangar || {});
  const ACTIVE_TAB_KEY = 'hangar.activeTabId';
  const WS_LAYOUT_DEFAULTS = {
    pinnedTopSidecarId: 'context-monitor',
    topSplitTabIds: ['context-monitor'],
    openTabIds: [],
    tabOrder: [],
    closedTabIds: [],
    pinnedTabIds: [],
    splitViewEnabled: false,
  };
  const WS_LAYOUT_KEYS = Object.keys(WS_LAYOUT_DEFAULTS);

  function pickNextTabAfterClose(beforeList = [], afterList = [], curActiveId = '', removedIds = []) {
    const [beforeIds, afterIds] = [beforeList, afterList].map(
      (l) => l.map((t) => (typeof t === 'string' ? t : t.sidecarId)).filter(Boolean),
    );
    const afterSet = new Set(afterIds);
    const rmSet = new Set(removedIds);
    if (!afterIds.length || (curActiveId && afterSet.has(curActiveId) && !rmSet.has(curActiveId))) {
      return afterIds.length ? curActiveId : '';
    }
    const anchor = curActiveId && beforeIds.includes(curActiveId)
      ? curActiveId
      : beforeIds.find((id) => rmSet.has(id) || !afterSet.has(id));
    const idx = beforeIds.indexOf(anchor);
    return idx >= 0
      ? (beforeIds.slice(idx + 1).find((id) => afterSet.has(id)) || afterIds.at(-1) || '')
      : (afterIds[0] || '');
  }

  function cleanTabList(arr, removedId, replaced) {
    if (!Array.isArray(arr)) return [];
    const { from, to } = replaced || {};
    const next = from && to
      ? arr.filter((id) => id !== to).map((id) => (id === from ? to : id))
      : [...arr];
    return removedId && removedId !== to ? next.filter((id) => id !== removedId) : next;
  }

  const normLegacyScTabId = (id = '') => ns.normalizeLegacySideChatTabId
    ? ns.normalizeLegacySideChatTabId(id)
    : (String(id || '').startsWith('sidechat__') ? (ns.SIDECHAT_TAB_ID || '__sidechat__') : String(id || ''));
  const normLegacyScTabList = (arr) => ns.normalizeLegacySideChatTabList
    ? ns.normalizeLegacySideChatTabList(arr)
    : (Array.isArray(arr) ? [...new Set(arr.map(normLegacyScTabId).filter(Boolean))] : []);
    const sanitizeLegacySideChatLayout = (layout = {}) => {
      const out = { ...layout };
      if (typeof out.pinnedTopSidecarId === 'string') {
        if (out.pinnedTopSidecarId.startsWith('sidechat__')) {
          out._legacyPinnedSideChatTabId = out.pinnedTopSidecarId;
        }
        out.pinnedTopSidecarId = normLegacyScTabId(out.pinnedTopSidecarId);
      }
      if (Array.isArray(out.tabOrder)) out.tabOrder = normLegacyScTabList(out.tabOrder);
      if (Array.isArray(out.topSplitTabIds)) out.topSplitTabIds = normLegacyScTabList(out.topSplitTabIds);
      if (Array.isArray(out.pinnedTabIds)) out.pinnedTabIds = normLegacyScTabList(out.pinnedTabIds);
      if (Array.isArray(out.closedTabIds)) {
        out.closedTabIds = out.closedTabIds.filter((id) => !String(id || '').startsWith('sidechat__'));
      }
      return out;
    };

  ns.createLayoutController = function createLayoutController(ctx) {
    const { state, els, hangarConversationId, bumpLayoutSeq, getRenderedLists, renderAll, refreshHangarState } = ctx;
    const part = () => ns.partitionSplitTabs(state.sidecars, state.layout, state.terminals);
    const convId = () => state.activeWorkspace?.conversationId || (hangarConversationId !== '_new' ? hangarConversationId : '');
    const getWsStateKey = (wsPath = state.activeWorkspace?.workspacePath) => (
      String(wsPath || '').trim().replace(/\\/g, '/').toLowerCase()
    );
    const getScopeStateKey = (wsKey = getWsStateKey()) => {
      const effConv = state.activeWorkspace?.conversationId || hangarConversationId;
      return wsKey || (effConv ? `conv:${effConv}` : '');
    };
    const getActiveTabStorageKey = (wsKey = getWsStateKey()) => (
      wsKey ? `${ACTIVE_TAB_KEY}:${wsKey}` : (hangarConversationId ? `${ACTIVE_TAB_KEY}:conv:${hangarConversationId}` : ACTIVE_TAB_KEY)
    );
    const scrubOrder = (removedId = '', replaced = null) => {
      if (Array.isArray(state.layout.tabOrder)) {
        state.layout.tabOrder = cleanTabList(state.layout.tabOrder, removedId, replaced);
      }
      if (Array.isArray(state.layout.topSplitTabIds)) {
        state.layout.topSplitTabIds = cleanTabList(state.layout.topSplitTabIds, removedId, replaced);
      }
    };
    const buildSideChatLayoutPatch = (scStateObj = ns.serializeSideChatState?.()) => {
      const scopeKey = getScopeStateKey();
      const patch = {
        sideChatState: scStateObj,
        sideChatStateByWorkspace: {
          ...(state.layout.sideChatStateByWorkspace || {}),
          ...(scopeKey ? { [scopeKey]: scStateObj } : {}),
        },
      };
      Object.assign(state.layout, patch);
      return patch;
    };

    function saveLayoutUpdate(patch = {}) {
      const scopeKey = getScopeStateKey();
      if (!scopeKey || !WS_LAYOUT_KEYS.some((k) => patch[k] !== undefined)) {
        return ns.apiCall?.('/api/layout/update', { ...patch });
      }
      const prevMap = state.layout.workspaceLayouts && typeof state.layout.workspaceLayouts === 'object'
        ? state.layout.workspaceLayouts
        : {};
      const prevScoped = prevMap[scopeKey] ? normalizeLayoutContextMonitorIds(prevMap[scopeKey]) : {};
      const snap = Object.fromEntries(
        WS_LAYOUT_KEYS.map((k) => [
          k,
          patch[k] !== undefined ? patch[k] : (prevScoped[k] ?? state.layout[k] ?? WS_LAYOUT_DEFAULTS[k]),
        ]),
      );
      const wsPath = state.activeWorkspace?.workspacePath || prevMap[scopeKey]?.workspacePath || '';
      state.layout.workspaceLayouts = {
        ...prevMap,
        [scopeKey]: {
          ...WS_LAYOUT_DEFAULTS,
          ...prevScoped,
          ...snap,
          ...(wsPath ? { workspacePath: wsPath } : {}),
        },
      };
      return ns.apiCall?.('/api/layout/update', { ...patch, workspaceLayouts: state.layout.workspaceLayouts });
    }

    const normCmTabId = (rawId = '') => {
      const n = normLegacyScTabId(rawId);
      return ns.normalizeContextMonitorTabId
        ? ns.normalizeContextMonitorTabId(n, state.sidecars)
        : n;
    };
    const normCmTabList = (arr) => (
      Array.isArray(arr) ? [...new Set(arr.map(normCmTabId).filter(Boolean))] : []
    );
    const normalizeLayoutContextMonitorIds = (layout = {}) => {
      const activeCmId = ns.resolveActiveContextMonitorId
        ? ns.resolveActiveContextMonitorId(state.sidecars)
        : 'context-monitor';
      if (activeCmId === 'context-monitor') return layout;
      const out = { ...layout };
      if (typeof out.pinnedTopSidecarId === 'string') out.pinnedTopSidecarId = normCmTabId(out.pinnedTopSidecarId);
      if (Array.isArray(out.tabOrder)) out.tabOrder = normCmTabList(out.tabOrder);
      if (Array.isArray(out.topSplitTabIds)) out.topSplitTabIds = normCmTabList(out.topSplitTabIds);
      if (Array.isArray(out.pinnedTabIds)) out.pinnedTabIds = normCmTabList(out.pinnedTabIds);
      if (Array.isArray(out.openTabIds)) out.openTabIds = normCmTabList(out.openTabIds);
      if (Array.isArray(out.closedTabIds)) {
        const pinnedSet = new Set(Array.isArray(out.pinnedTabIds) ? out.pinnedTabIds : []);
        out.closedTabIds = normCmTabList(out.closedTabIds).filter((id) => !pinnedSet.has(id));
      }
      return out;
    };

    const isTabValidForWindow = (rawId, layoutObj = state.layout) => {
      const id = normCmTabId(rawId);
      const termPrefix = ns.TERMINAL_TAB_PREFIX || 'terminal__';
      if (!id || (id === ns.SIDECHAT_TAB_ID && !ns.getSideChatState?.()?.isOpen)) return false;
      if (String(id).startsWith(termPrefix)) {
        const termId = String(id).slice(termPrefix.length);
        return Boolean(
          ns.getPoppedTerminalIds?.()?.has(termId) &&
          state.terminals.some((t) => t.terminalId === termId),
        );
      }
      if (id === ns.TERMINAL_TAB_ID) return Boolean(ns.isMainTerminalOpen?.());
      if (id === ns.EXTENSIONS_TAB_ID) return true;
      const sc = (state.sidecars || []).find((s) => s.sidecarId === id);
      if (sc) {
        return ns.isSidecarOpenInLayout
          ? ns.isSidecarOpenInLayout(sc, layoutObj, state.sidecars)
          : Boolean(sc.matchesWorkspace);
      }
      return true;
    };

    const rememberWindowActiveTab = (rawId, wsKey = getWsStateKey()) => {
      const id = normCmTabId(rawId);
      if (!id) return;
      try {
        sessionStorage[isTabValidForWindow(id) ? 'setItem' : 'removeItem'](getActiveTabStorageKey(wsKey), id);
      } catch {
        /* ignore */
      }
    };

    const applyWorkspaceLayout = (raw = {}, wsKey = getWsStateKey()) => {
      const scopeKey = getScopeStateKey(wsKey);
      const hasScopedMaps = Boolean(raw?.workspaceLayouts || raw?.sideChatStateByWorkspace);
      if (!scopeKey && !hasScopedMaps) return normalizeLayoutContextMonitorIds(sanitizeLegacySideChatLayout(raw));
      const wsLayout = (scopeKey && raw?.workspaceLayouts?.[scopeKey]) || {};
      const merged = sanitizeLegacySideChatLayout({ ...raw, ...WS_LAYOUT_DEFAULTS, ...wsLayout });
      const wsSc = scopeKey ? raw?.sideChatStateByWorkspace?.[scopeKey] : null;
      if (
        wsSc?.isOpen &&
        Array.isArray(merged.closedTabIds) &&
        merged.pinnedTopSidecarId === ns.SIDECHAT_TAB_ID
      ) {
        merged.closedTabIds = merged.closedTabIds.filter((id) => id !== ns.SIDECHAT_TAB_ID);
      }
      const normalized = normalizeLayoutContextMonitorIds(merged);
      if (scopeKey && normalized.workspaceLayouts?.[scopeKey]) {
        normalized.workspaceLayouts = {
          ...normalized.workspaceLayouts,
          [scopeKey]: normalizeLayoutContextMonitorIds(normalized.workspaceLayouts[scopeKey]),
        };
      }
      return normalized;
    };

    const withWindowActiveTab = (layout, wsKey = getWsStateKey()) => {
      let w = '';
      try {
        w = normCmTabId(sessionStorage.getItem(getActiveTabStorageKey(wsKey)) || '');
        if (!w && wsKey) {
          const fallbackW = normCmTabId(sessionStorage.getItem(getActiveTabStorageKey('')) || '');
          if (fallbackW && isTabValidForWindow(fallbackW, layout)) {
            w = fallbackW;
            sessionStorage.setItem(getActiveTabStorageKey(wsKey), fallbackW);
          }
        }
      } catch {
        /* ignore */
      }
      if (isTabValidForWindow(w, layout)) return { ...layout, pinnedTopSidecarId: w };
      const curPinned = normCmTabId(layout?.pinnedTopSidecarId || '');
      if (curPinned && !isTabValidForWindow(curPinned, layout)) {
        const fallbackCm = ns.resolveActiveContextMonitorId
          ? ns.resolveActiveContextMonitorId(state.sidecars)
          : 'context-monitor';
        return { ...layout, pinnedTopSidecarId: fallbackCm };
      }
      return curPinned !== layout?.pinnedTopSidecarId ? { ...layout, pinnedTopSidecarId: curPinned } : layout;
    };

    function insertTabIntoOrder(sidecarId, { beforeTabId = '', afterTabId = '' } = {}) {
      const currentIds = part().workspaceTabs.map((t) => t.sidecarId);
      const base = [
        ...currentIds,
        ...(state.layout.tabOrder || []).filter((id) => !currentIds.includes(id)),
      ].filter((id) => id !== sidecarId);
      if (beforeTabId && base.includes(beforeTabId)) {
        base.splice(base.indexOf(beforeTabId), 0, sidecarId);
      } else if (afterTabId && base.includes(afterTabId)) {
        base.splice(base.indexOf(afterTabId) + 1, 0, sidecarId);
      } else {
        base.push(sidecarId);
      }
      state.layout.tabOrder = base;
    }

    function activateTabInPane(targetTabId, pane) {
      if (state.layout.splitViewEnabled && pane === 'bottom') {
        state.bottomActiveTabId = targetTabId;
      } else {
        state.layout.pinnedTopSidecarId = targetTabId;
      }
      if (!state.layout.splitViewEnabled || !targetTabId) return;
      const top = (state.layout.topSplitTabIds || []).filter((id) => id !== targetTabId);
      state.layout.topSplitTabIds = pane === 'bottom' ? top : [...top, targetTabId];
    }

    const saveFullLayout = (extra = {}) => saveLayoutUpdate({
      openTabIds: state.layout.openTabIds || [],
      closedTabIds: state.layout.closedTabIds,
      tabOrder: state.layout.tabOrder,
      topSplitTabIds: state.layout.topSplitTabIds,
      pinnedTopSidecarId: state.layout.pinnedTopSidecarId,
      terminalState: ns.serializeTerminalState?.(),
      ...buildSideChatLayoutPatch(),
      ...extra,
    });

    const renderAndSave = (patch = {}) => {
      renderAll();
      return saveLayoutUpdate(patch);
    };

    const renderAndSaveFull = (extra = {}) => renderAndSave({
      openTabIds: state.layout.openTabIds || [],
      closedTabIds: state.layout.closedTabIds,
      tabOrder: state.layout.tabOrder,
      topSplitTabIds: state.layout.topSplitTabIds,
      pinnedTopSidecarId: state.layout.pinnedTopSidecarId,
      terminalState: ns.serializeTerminalState?.(),
      ...buildSideChatLayoutPatch(),
      ...extra,
    });

    const pickPaneNext = (isBot, removedId) => {
      const { workspaceTabs, topTabs, bottomTabs } = part();
      const { singleIds, topIds, bottomIds } = getRenderedLists();
      const before = isBot ? bottomIds : (state.layout.splitViewEnabled ? topIds : singleIds);
      const after = isBot ? bottomTabs : (state.layout.splitViewEnabled ? topTabs : workspaceTabs);
      const active = (isBot ? state.bottomActiveTabId : state.layout.pinnedTopSidecarId) || removedId || '';
      return pickNextTabAfterClose(before, after, active, [removedId]);
    };

    async function createWorkspaceTerminal() {
      const created = await ns.apiCall?.('/api/terminal/create', {
        workspacePath: state.activeWorkspace?.workspacePath || '',
        conversationId: hangarConversationId,
        hideHangarTerminals: state.layout?.hideHangarTerminals !== false,
      });
      if (created?.terminalId) {
        const formattedTitle = ns.formatTermTitle?.(created.title || 'pwsh') || created.title || 'pwsh';
        state.terminals = [
          ...state.terminals.filter((t) => t.terminalId !== created.terminalId),
          Object.assign(created, { title: formattedTitle }),
        ];
      }
      return created;
    }

    const reopenClosed = async (id) => {
      if (!state.layout.closedTabIds?.includes(id)) return;
      state.layout.closedTabIds = state.layout.closedTabIds.filter((x) => x !== id);
      await saveLayoutUpdate({ closedTabIds: state.layout.closedTabIds });
    };

    async function openSidecar(sidecarId, pane = 'single') {
      if (!sidecarId) return;
      bumpLayoutSeq();
      const beforeTabs = part().workspaceTabs;
      const wasOpen = beforeTabs.some((t) => t.sidecarId === sidecarId);
      const sc = (state.sidecars || []).find((s) => s.sidecarId === sidecarId);
      state.layout.closedTabIds = (state.layout.closedTabIds || []).filter((id) => id !== sidecarId);
      if (!sc || sc.scope !== 'global') {
        state.layout.openTabIds = [...new Set([...(state.layout.openTabIds || []), sidecarId])];
      }
      if (!wasOpen) {
        const firstVirtual = beforeTabs.find((t) => t.isVirtual || t.isTerminal || t.isSideChat);
        insertTabIntoOrder(sidecarId, firstVirtual ? { beforeTabId: firstVirtual.sidecarId } : {});
      }
      activateTabInPane(sidecarId, pane);
      if (state.layout.splitViewEnabled) {
        state.layout.pinnedTopSidecarId = part().activeTopId;
      }
      await renderAndSaveFull();
      if (sc && !sc.isRunning) {
        await ns.apiCall?.('/api/sidecar/manage', { sidecarId, action: 'SIDECAR_ACTION_ENABLE' });
        await refreshHangarState();
      }
    }

    async function handleDropTab({ sidecarId, replacedSidecarId, targetPane, beforeTabId, afterTabId }) {
      bumpLayoutSeq();
      if (replacedSidecarId?.from && replacedSidecarId?.to) scrubOrder('', replacedSidecarId);
      insertTabIntoOrder(sidecarId, { beforeTabId, afterTabId });
      activateTabInPane(sidecarId, targetPane);
      if (state.layout.splitViewEnabled) state.layout.pinnedTopSidecarId = part().activeTopId;
      await renderAndSaveFull();
    }

    async function applyTerminalMergeLayout({ removedSidecarId, replacedSidecarId, targetInstanceTabId, targetPane }) {
      bumpLayoutSeq();
      state.layout.topSplitTabIds = Array.isArray(state.layout.topSplitTabIds)
        ? state.layout.topSplitTabIds
        : (state.layout.pinnedTopSidecarId ? [state.layout.pinnedTopSidecarId] : []);
      state.layout.tabOrder = Array.isArray(state.layout.tabOrder) ? state.layout.tabOrder : [];
      scrubOrder(removedSidecarId, replacedSidecarId);
      if (targetInstanceTabId && Array.isArray(state.layout.closedTabIds)) {
        state.layout.closedTabIds = state.layout.closedTabIds.filter((id) => id !== targetInstanceTabId);
      }
      if (replacedSidecarId?.from && replacedSidecarId?.to) {
        if (state.layout.pinnedTopSidecarId === replacedSidecarId.from) state.layout.pinnedTopSidecarId = replacedSidecarId.to;
        if (state.bottomActiveTabId === replacedSidecarId.from) state.bottomActiveTabId = replacedSidecarId.to;
      }
      const { bottomTabs, activeSingleId, activeTopId } = part();
      const isBottom = state.layout.splitViewEnabled && targetPane === 'bottom';
      const fallback = removedSidecarId
        ? pickPaneNext(isBottom, removedSidecarId)
        : (isBottom ? (bottomTabs[0]?.sidecarId || '') : (state.layout.splitViewEnabled ? activeTopId : activeSingleId));
      activateTabInPane(targetInstanceTabId || fallback, targetPane);
      if (state.layout.splitViewEnabled) state.layout.pinnedTopSidecarId = part().activeTopId;
      await renderAndSaveFull();
    }

    const getVisibleTerminals = () =>
      state.layout.showExternalTerminals === false
        ? (state.terminals || []).filter((t) => !t?.isExternal)
        : (state.terminals || []);

    async function handleSideChatDock(scState) {
      const targetTabId = scState?.targetTabId || ns.SIDECHAT_TAB_ID;
      const removedId = scState?.removedSidecarId || scState?.closedSidecarId || '';
      if (scState?.openTerminal) {
        const toBot = (scState.pane || 'top') !== 'bottom';
        const srcId = scState.sourceTabId || ns.SIDECHAT_TAB_ID;
        if (!(ns.getInstanceTerminals?.(getVisibleTerminals(), '') || []).length) {
          const created = await createWorkspaceTerminal().catch(() => null);
          if (created?.terminalId) ns.setActiveGroupId?.(ns.TERMINAL_TAB_ID, created.terminalId);
        }
        bumpLayoutSeq();
        const scPatch = buildSideChatLayoutPatch(scState?.sideChatState);
        ns.setMainTerminalOpen?.(true);
        const topSet = new Set(
          Array.isArray(state.layout.topSplitTabIds)
            ? state.layout.topSplitTabIds
            : (state.layout.pinnedTopSidecarId ? [state.layout.pinnedTopSidecarId] : []),
        );
        topSet.add(toBot ? srcId : ns.TERMINAL_TAB_ID);
        topSet.delete(toBot ? ns.TERMINAL_TAB_ID : srcId);
        Object.assign(state.layout, {
          splitViewEnabled: true,
          closedTabIds: (state.layout.closedTabIds || []).filter((id) => id !== ns.TERMINAL_TAB_ID && id !== srcId),
          pinnedTopSidecarId: toBot ? srcId : ns.TERMINAL_TAB_ID,
          topSplitTabIds: [...topSet],
        });
        state.bottomActiveTabId = toBot ? ns.TERMINAL_TAB_ID : srcId;
        await renderAndSaveFull({ splitViewEnabled: true, ...scPatch });
        return;
      }
      const scPatch = buildSideChatLayoutPatch(scState?.sideChatState);
      if (scState?.activateTab || scState?.closedTab || scState?.closedSidecarId || !scState?.isOpen) {
        bumpLayoutSeq();
        const isAct = Boolean(scState?.activateTab);
        const closingId = isAct
          ? removedId
          : (scState?.closedSidecarId || (scState?.closedTab || !scState?.isOpen ? ns.SIDECHAT_TAB_ID : ''));
        state.layout.closedTabIds = (state.layout.closedTabIds || []).filter(
          (id) => id !== closingId && (!isAct || id !== targetTabId),
        );
        scrubOrder(closingId, isAct ? scState?.replacedSidecarId : null);
        if (isAct && scState.afterTabId) insertTabIntoOrder(targetTabId, { afterTabId: scState.afterTabId });
        if (isAct) {
          activateTabInPane(targetTabId, scState.pane);
        } else {
          state.layout.pinnedTopSidecarId = pickPaneNext(false, closingId);
          if (state.bottomActiveTabId === closingId) state.bottomActiveTabId = pickPaneNext(true, closingId);
        }
        await renderAndSave({
          tabOrder: state.layout.tabOrder,
          closedTabIds: state.layout.closedTabIds,
          ...((!isAct || state.layout.splitViewEnabled) ? { topSplitTabIds: state.layout.topSplitTabIds } : {}),
          pinnedTopSidecarId: state.layout.pinnedTopSidecarId,
          ...scPatch,
        });
        return;
      }
      await renderAndSave(scPatch);
    }

    async function handleTabContextAction({ action, sidecarId, targetIds = [], keepSidecarId = '', pane = 'single' }) {
      bumpLayoutSeq();
      const pinned = new Set(normCmTabList(state.layout.pinnedTabIds || []));
      const closed = new Set(normCmTabList(state.layout.closedTabIds || []).filter((id) => !pinned.has(id)));
      if (action === 'toggle-pin' || action === 'reopen') {
        if (!sidecarId) return;
        if (action === 'toggle-pin') {
          if (pinned.has(sidecarId)) {
            pinned.delete(sidecarId);
            closed.delete(sidecarId);
          } else {
            closed.delete(sidecarId);
            pinned.add(sidecarId);
            if (sidecarId === ns.TERMINAL_TAB_ID) ns.setMainTerminalOpen?.(true);
            if (sidecarId === ns.SIDECHAT_TAB_ID && ns._sc) ns._sc.isOpen = true;
          }
          Object.assign(state.layout, { pinnedTabIds: [...pinned], closedTabIds: [...closed] });
          await renderAndSave({
            pinnedTabIds: state.layout.pinnedTabIds,
            closedTabIds: state.layout.closedTabIds,
          });
          return;
        }
        closed.delete(sidecarId);
        Object.assign(state.layout, { pinnedTabIds: [...pinned], closedTabIds: [...closed] });
        if (sidecarId === ns.TERMINAL_TAB_ID) {
          ns.setMainTerminalOpen?.(true);
          const mainTerms = ns.getInstanceTerminals?.(getVisibleTerminals(), '') || [];
          if (!mainTerms.length) {
            const created = await createWorkspaceTerminal();
            if (created?.terminalId) ns.setActiveGroupId?.(ns.TERMINAL_TAB_ID, created.terminalId);
          }
        }
        if (sidecarId === ns.SIDECHAT_TAB_ID) {
          if (ns._sc) ns._sc.isOpen = true;
          const scList = ns.getInstanceSideChats?.() || [];
          if (!scList.length) {
            ns.openTerminalQuoteComposer?.(els.mainViewport, {}, { conversationId: convId(), skipActivate: true });
          }
        }
        activateTabInPane(sidecarId, pane);
        if (state.layout.splitViewEnabled) {
          state.layout.pinnedTopSidecarId = part().activeTopId;
        }
        await renderAndSaveFull({ pinnedTabIds: state.layout.pinnedTabIds });
        return;
      }
      if (action === 'open-sidecar') {
        await openSidecar(sidecarId, pane);
        return;
      }
      if (action === 'browse-extensions') {
        closed.delete(ns.EXTENSIONS_TAB_ID);
        state.layout.closedTabIds = [...closed];
        activateTabInPane(ns.EXTENSIONS_TAB_ID, pane);
        if (state.layout.splitViewEnabled) {
          state.layout.pinnedTopSidecarId = part().activeTopId;
        }
        await renderAndSaveFull();
        return;
      }
      if (action === 'toggle-global') {
        const sc = state.sidecars.find((s) => s.sidecarId === sidecarId);
        if (!sc) return;
        const isGlobal = sc.scope === 'global' || (sc.workspaces || []).includes('*');
        if (isGlobal) {
          closed.delete(sidecarId);
          state.layout.closedTabIds = [...closed];
          state.layout.openTabIds = [...new Set([...(state.layout.openTabIds || []), sidecarId])];
          await saveLayoutUpdate({
            openTabIds: state.layout.openTabIds,
            closedTabIds: state.layout.closedTabIds,
          });
          await ns.apiCall?.('/api/rules/update', {
            sidecarId,
            scope: 'project',
            restoreSavedGlobs: true,
          });
        } else {
          closed.delete(sidecarId);
          state.layout.closedTabIds = [...closed];
          await saveLayoutUpdate({ closedTabIds: state.layout.closedTabIds });
          await ns.apiCall?.('/api/rules/update', {
            sidecarId,
            scope: 'global',
            workspaces: ['*'],
          });
        }
        await refreshHangarState();
        return;
      }
      if (action === 'delete-sidechat') {
        const scList = ns.getInstanceSideChats?.() || [];
        if (scList.some((t) => ns.isSideChatNonEmpty?.(t))) {
          if (ns._sc) ns._sc.isOpen = true;
          closed.delete(ns.SIDECHAT_TAB_ID);
          state.layout.closedTabIds = [...closed];
          activateTabInPane(ns.SIDECHAT_TAB_ID, pane);
          renderAll();
          ns.requestDeleteSideChats?.(
            scList.map((t) => t.cascadeId),
            { deleteAll: true },
          );
          return;
        }
        ns.closeSideChatDrawer?.({ deleteAll: true, notify: true });
        return;
      }
      if (action === 'new-sidechat') {
        const scList = ns.getInstanceSideChats?.() || [];
        const wasOpen = Boolean(ns.getSideChatState?.()?.isOpen && !closed.has(ns.SIDECHAT_TAB_ID) && scList.length > 0);
        ns.openTerminalQuoteComposer?.(els.mainViewport, {}, {
          conversationId: convId(),
          forceNewThread: Boolean(wasOpen || !scList.length),
          pane,
        });
        return;
      }
      if (action === 'new-terminal') {
        const mainTerms = ns.getInstanceTerminals?.(getVisibleTerminals(), '') || [];
        const wasMainOpen = Boolean(ns.isMainTerminalOpen?.() && !closed.has(ns.TERMINAL_TAB_ID));
        ns.setMainTerminalOpen?.(true);
        let targetTabId = ns.TERMINAL_TAB_ID;
        if (wasMainOpen || !mainTerms.length) {
          const created = await createWorkspaceTerminal();
          if (created?.terminalId && wasMainOpen && mainTerms.length > 0) {
            ns.setPoppedTerminalIds?.(new Set([...(ns.getPoppedTerminalIds?.() || []), created.terminalId]));
            targetTabId = `${ns.TERMINAL_TAB_PREFIX || 'terminal__'}${created.terminalId}`;
            ns.saveTabGroups?.(targetTabId, [
              { groupId: created.terminalId, paneIds: [created.terminalId], focusedPaneId: created.terminalId },
            ]);
          }
          if (created?.terminalId) ns.setActiveGroupId?.(targetTabId, created.terminalId);
        }
        closed.delete(targetTabId);
        state.layout.closedTabIds = [...closed];
        if (targetTabId !== ns.TERMINAL_TAB_ID) {
          insertTabIntoOrder(targetTabId, { afterTabId: sidecarId || ns.TERMINAL_TAB_ID });
        }
        activateTabInPane(targetTabId, pane);
        await renderAndSaveFull();
        await refreshHangarState();
        return;
      }
      const ids = action === 'close' ? targetIds.filter((id) => id && !pinned.has(id)) : [];
      if (!ids.length) return;
      const beforePart = part();
      const beforeTopIds = (state.layout.splitViewEnabled ? beforePart.topTabs : beforePart.workspaceTabs).map((t) => t.sidecarId);
      const beforeBottomIds = beforePart.bottomTabs.map((t) => t.sidecarId);
      const prevTopAct = state.layout.splitViewEnabled ? beforePart.activeTopId : beforePart.activeSingleId;
      state.layout.openTabIds = (state.layout.openTabIds || []).filter((id) => !ids.includes(id));
      let closedTerm = false;
      for (const id of ids) {
        if (id === ns.SIDECHAT_TAB_ID) {
          ns.closeSideChatDrawer?.({ deleteAll: false, notify: false });
        } else if (id === ns.TERMINAL_TAB_ID) {
          ns.setMainTerminalOpen?.(false);
        } else if (id.startsWith('terminal__')) {
          closedTerm = true;
          await ns.closeTerminalInstance?.(id, state.terminals);
        }
        const sc = (state.sidecars || []).find((s) => s.sidecarId === id);
        const isAdHocSidecar = Boolean(sc && !sc.matchesWorkspace);
        const shouldDeleteClosed = isAdHocSidecar ||
          id.startsWith('terminal__') ||
          (id === ns.TERMINAL_TAB_ID && !(ns.getInstanceTerminals?.(state.terminals, '') || []).length);
        closed[shouldDeleteClosed ? 'delete' : 'add'](id);
      }
      state.layout.closedTabIds = [...closed];
      const removedPopped = new Set(ids.filter((id) => id.startsWith('terminal__')));
      if (removedPopped.size && Array.isArray(state.layout.tabOrder)) {
        state.layout.tabOrder = state.layout.tabOrder.filter((id) => !removedPopped.has(id));
      }
      if (Array.isArray(state.layout.topSplitTabIds)) {
        state.layout.topSplitTabIds = state.layout.topSplitTabIds.filter((id) => !removedPopped.has(id) && !ids.includes(id));
      }
      const { workspaceTabs, topTabs, bottomTabs } = part();
      if (pane === 'bottom' && state.layout.splitViewEnabled) {
        state.bottomActiveTabId = keepSidecarId && !closed.has(keepSidecarId)
          ? keepSidecarId
          : pickNextTabAfterClose(beforeBottomIds, bottomTabs, state.bottomActiveTabId, ids);
      } else {
        state.layout.pinnedTopSidecarId = keepSidecarId && !closed.has(keepSidecarId)
          ? keepSidecarId
          : pickNextTabAfterClose(beforeTopIds, state.layout.splitViewEnabled ? topTabs : workspaceTabs, prevTopAct, ids);
      }
      await renderAndSaveFull();
      if (closedTerm) await refreshHangarState();
    }

    async function handleDropIntoTerminal({ sourceSidecarId, targetInstanceTabId, zone, index, targetPaneId, side, pane }) {
      const ok = ns.demoteHangarTabIntoInstance?.(sourceSidecarId, { targetInstanceTabId, zone, index, targetPaneId, side });
      if (!ok) {
        renderAll();
        return;
      }
      const mainId = ns.TERMINAL_TAB_ID;
      const isMain = sourceSidecarId === mainId;
      await applyTerminalMergeLayout({
        removedSidecarId: isMain ? targetInstanceTabId : sourceSidecarId,
        replacedSidecarId: isMain ? { from: targetInstanceTabId, to: mainId } : null,
        targetInstanceTabId: isMain ? mainId : targetInstanceTabId,
        targetPane: pane,
      });
    }

    ns.onPrunePromotedWorkspaceThread = (wsKey, cid) => {
      if (!wsKey || !cid) return;
      const map = state.layout.sideChatStateByWorkspace;
      const prev = map && typeof map === 'object' ? map[wsKey] : null;
      if (!prev || typeof prev !== 'object') return;
      const nextThreads = Array.isArray(prev.threads) ? prev.threads.filter((t) => t?.cascadeId !== cid) : [];
      const nextClosed = Array.isArray(prev.closedThreads) ? prev.closedThreads.filter((t) => t?.cascadeId !== cid) : [];
      const nextHangarIds = Array.isArray(prev.hangarCascadeIds) ? prev.hangarCascadeIds.filter((id) => id !== cid) : [];
      const nextState = {
        ...prev,
        threads: nextThreads,
        closedThreads: nextClosed,
        hangarCascadeIds: nextHangarIds,
        activeCascadeId: prev.activeCascadeId === cid ? (nextThreads[0]?.cascadeId || '') : prev.activeCascadeId,
        isOpen: nextThreads.length > 0 || nextClosed.length > 0 ? prev.isOpen : false,
      };
      state.layout.sideChatStateByWorkspace = { ...(map || {}), [wsKey]: nextState };
      saveLayoutUpdate({ sideChatStateByWorkspace: { [wsKey]: nextState } });
    };

    return {
      getWsStateKey,
      buildSideChatLayoutPatch,
      saveLayoutUpdate,
      saveFullLayout,
      rememberWindowActiveTab,
      normalizeLayoutContextMonitorIds,
      applyWorkspaceLayout,
      withWindowActiveTab,
      insertTabIntoOrder,
      activateTabInPane,
      createWorkspaceTerminal,
      handleDropTab,
      applyTerminalMergeLayout,
      handleDropIntoTerminal,
      handleSideChatDock,
      handleTabContextAction,
      openSidecar,
      reopenClosed,
    };
  };
})();
