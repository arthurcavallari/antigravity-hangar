/** @fileoverview Renders the Discover (Marketplace catalog) and Sideload (Local / GitHub) sub-panes. */
(function () {
  const ns = (window.Hangar = window.Hangar || {});
  let searchQuery = '';
  let activeCategory = 'all';
  let sideloadFeedback = null;
  ns.clearSideloadFeedback = () => {
    sideloadFeedback = null;
  };
  ns.setDiscoverQuery = (query = '') => {
    searchQuery = String(query);
    activeCategory = 'all';
  };
  ns.scannedTierConsentHtml = (tierId, verb = 'Install') => ns.html`<strong>${ns.escHtml(ns.formatCapabilityTier(tierId).label)}:</strong> Hangar's scan of the downloaded code found it needs this access. ${verb} anyway?`;
  const declaredTierConsentHtml = (tierId) => ns.html`<strong>${ns.escHtml(ns.formatCapabilityTier(tierId).label)}:</strong> Grants local CLI or agent cascade access. Proceed?`;
  const PORT_SOURCE_LABELS = {
    claude: 'Claude Code',
    gemini: 'Gemini CLI',
    cursor: 'Cursor',
    roo: 'Roo Code',
    codex: 'Codex',
  };

  function formatPortSource(pkg) {
    const sources = pkg?.portedFrom?.length
      ? pkg.portedFrom
      : (pkg?.port?.from && pkg.port.from !== 'auto' ? [pkg.port.from] : []);
    if (!pkg?.port && !sources.length) return '';
    return sources.map((s) => PORT_SOURCE_LABELS[s] || s).join(' + ') || 'another tool';
  }

  function createDiscoverCard(pkgId, paneEl) {
    const card = Object.assign(document.createElement('div'), { className: 'agy-card' });
    card.dataset.pkgId = pkgId;
    ns.setHtml(card, ns.html`
      <div class="agy-card-header manager-card-top">
        <div class="manager-card-heading">
          <span data-role="pkg-title" class="manager-card-title"></span>
        </div>
        <div class="agy-card-actions">
          <a
            data-role="pkg-sponsor-link"
            href="https://github.com/sponsors/arthurcavallari"
            target="_blank"
            rel="noopener noreferrer"
            class="agy-icon-btn sponsor-link-btn hidden"
            title="Sponsor author"
            aria-label="Sponsor author"
          >
            ${ns.iconSvg('favorite', 16)}
          </a>
          <button type="button" data-role="pkg-install-btn" class="agy-btn agy-btn-xs has-icon"></button>
        </div>
      </div>
      <div data-role="pkg-meta" class="manager-card-meta-line"></div>
      <div data-role="pkg-desc" class="manager-card-desc"></div>
      <div data-role="consent-bar" class="agy-consent-bar hidden">
        <span data-role="consent-text" class="consent-text"></span>
        <div class="consent-actions">
          <button type="button" data-role="consent-cancel" class="agy-btn agy-btn-outline">Cancel</button>
          <button type="button" data-role="consent-confirm" class="agy-btn agy-btn-primary">Confirm Install</button>
        </div>
      </div>
      <div data-role="card-error" class="agy-banner is-error hidden" role="alert"></div>
      <div class="discover-card-footer">
        <div class="discover-footer-left">
          <span data-role="pkg-tier" class="agy-badge" title="Capability Tier"></span>
          <span data-role="pkg-kind" class="badge-group"></span>
        </div>
        <div data-role="pkg-footer-meta" class="discover-footer-right"></div>
      </div>
    `);
    const q = (role) => card.querySelector(`[data-role="${role}"]`);
    const btn = q('pkg-install-btn');
    const consentBar = q('consent-bar');
    const consentText = q('consent-text');
    const errorEl = q('card-error');
    const setBtn = (disabled, state, tpl) => {
      btn.disabled = disabled;
      ns.setHtml(btn, tpl);
      btn.dataset.btnState = state;
    };
    const resetInstallBtn = (label) => setBtn(
      false,
      label === 'Install' ? 'install' : 'retry',
      ns.html`${ns.iconSvg('download', 16)}<span>${label}</span>`,
    );
    const pluginEls = { btn, consentBar, consentText, errorEl, reset: resetInstallBtn };
    const runInstall = async () => {
      if (card._isInstalling || card._isInstalled) return;
      card._isInstalling = true;
      setBtn(true, 'installing', ns.html`<span>Installing…</span>`);
      consentBar.classList.add('hidden');
      errorEl.classList.add('hidden');
      try {
        const curPkg = card._pkg;
        const ctx = paneEl._ctx || {};
        const isGlobalPkg = (curPkg.workspaceTriggers?.files || []).includes('*');
        const res = await ctx.onInstallRemote?.({
          sidecarId: curPkg.id,
          gitRepo: curPkg.release?.gitRepo || '',
          tarballUrl: curPkg.release?.tarballUrl || '',
          sha256: curPkg.release?.sha256 || '',
          version: curPkg.latestVersion || '1.0.0',
          scope: isGlobalPkg ? 'global' : 'project',
          workspaces: isGlobalPkg ? ['*'] : [],
          acceptedTier: card._acceptedTier || curPkg.capabilityTier || 'TIER_1_TELEMETRY',
        });
        card._isInstalling = false;
        if (res?.needsConsent) {
          card._pendingTier = res.scannedTier;
          ns.setHtml(consentText, ns.scannedTierConsentHtml(res.scannedTier));
          consentBar.classList.remove('hidden');
          resetInstallBtn('Install');
          return;
        }
        if (typeof ctx.onOpenSidecar === 'function') {
          await ctx.onOpenSidecar(curPkg.id);
        } else {
          ctx.onSwitchTab?.('installed');
        }
      } catch (err) {
        card._isInstalling = false;
        resetInstallBtn('Retry Install');
        errorEl.textContent = err.message || 'Install failed';
        errorEl.classList.remove('hidden');
      }
    };
    btn.addEventListener('click', () => {
      if (card._isInstalled || card._isInstalling) return;
      if (card._pkg.kind === 'plugin') {
        ns.previewPluginInstall?.(card, pluginEls, paneEl._ctx || {}, card._pkg);
        return;
      }
      Object.assign(card, { _pendingTier: '', _acceptedTier: '' });
      ns.setHtml(consentText, declaredTierConsentHtml(card._pkg.capabilityTier));
      if (card._requiresConsent) {
        consentBar.classList.remove('hidden');
      } else {
        runInstall();
      }
    });
    q('consent-cancel').addEventListener('click', () => {
      card._pendingTier = '';
      consentBar.classList.add('hidden');
    });
    q('consent-confirm').addEventListener('click', () => {
      if (card._pkg.kind === 'plugin') {
        ns.confirmPluginInstall?.(card, pluginEls, paneEl._ctx || {}, card._pkg);
        return;
      }
      card._acceptedTier = card._pendingTier || card._pkg.capabilityTier || 'TIER_1_TELEMETRY';
      runInstall();
    });
    return card;
  }

  ns.sortDiscoverPackages = function sortDiscoverPackages(packages = [], featuredIds = []) {
    if (!Array.isArray(packages) || packages.length <= 1) {
      return Array.isArray(packages) ? [...packages] : [];
    }
    const featuredRank = new Map();
    if (Array.isArray(featuredIds)) {
      for (const rawId of featuredIds) {
        const id = typeof rawId === 'string' ? rawId.trim() : '';
        if (id && !featuredRank.has(id)) {
          featuredRank.set(id, featuredRank.size);
        }
      }
    }
    const rankOf = (pkg) => {
      if (featuredRank.has(pkg?.id)) return featuredRank.get(pkg.id);
      return featuredRank.size + (pkg?.author?.verified === true ? 0 : 1);
    };
    return [...packages].sort((a, b) => rankOf(a) - rankOf(b));
  };

  function reconcileDiscoverList(paneEl) {
    const { sidecars = [], plugins = [], registryPackages = [], featuredIds = [] } = paneEl._ctx || {};
    const listEl = paneEl.querySelector('[data-role="discover-list"]');
    if (!listEl) return;
    const installedIds = new Set([...sidecars.map((s) => s.sidecarId), ...plugins.map((p) => p.pluginId).filter(Boolean)]);
    const q = searchQuery.toLowerCase().trim();
    const ordered = ns.sortDiscoverPackages(registryPackages, featuredIds);
    const filtered = ordered.filter((pkg) => {
      const matchesCat = activeCategory === 'all' || (pkg.categories || []).includes(activeCategory);
      const matchesQuery = !q ||
        pkg.name.toLowerCase().includes(q) ||
        pkg.id.toLowerCase().includes(q) ||
        (pkg.tagline || '').toLowerCase().includes(q);
      return matchesCat && matchesQuery;
    });
    const seenIds = new Set();
    for (let i = 0; i < filtered.length; i++) {
      const pkg = filtered[i];
      seenIds.add(pkg.id);
      const isInstalled = installedIds.has(pkg.id) || Boolean(pkg.isInstalled);
      const tier = ns.formatCapabilityTier(pkg.capabilityTier);
      const requiresConsent = Boolean(pkg.capabilityTier && pkg.capabilityTier !== 'TIER_1_TELEMETRY');
      const card = listEl.querySelector(`.agy-card[data-pkg-id="${CSS.escape(pkg.id)}"]`) || createDiscoverCard(pkg.id, paneEl);
      Object.assign(card, { _pkg: pkg, _isInstalled: isInstalled, _requiresConsent: requiresConsent });
      const isPlugin = pkg.kind === 'plugin';
      const metaSig = JSON.stringify([
        pkg.name,
        pkg.kind || 'sidecar',
        Boolean(pkg.port),
        pkg.port?.from || '',
        (pkg.portedFrom || []).join(','),
        tier.state,
        tier.shortLabel,
        tier.label,
        Boolean(pkg.author?.verified),
        pkg.author?.name || 'Community',
        pkg.latestVersion || '1.0.0',
        (pkg.categories || []).join(', '),
        pkg.tagline || '',
        pkg.funding || '',
        pkg.license || '',
        pkg.homepage ?? '',
        pkg.release?.gitRepo || '',
      ]);
      if (card.dataset.metaSig !== metaSig) {
        card.dataset.metaSig = metaSig;
        const titleEl = card.querySelector('[data-role="pkg-title"]');
        titleEl.textContent = pkg.name;
        titleEl.title = pkg.name || '';
        const sponsorEl = card.querySelector('[data-role="pkg-sponsor-link"]');
        const fundingUrl = ns.sanitizeHttpsUrl ? ns.sanitizeHttpsUrl(pkg.funding) : '';
        if (sponsorEl) {
          sponsorEl.classList.toggle('hidden', !fundingUrl);
          if (fundingUrl) {
            sponsorEl.href = fundingUrl;
            const sponsorTitle = pkg.author?.name ? `Sponsor ${pkg.author.name}` : `Sponsor ${pkg.name}`;
            sponsorEl.title = sponsorTitle;
            sponsorEl.setAttribute('aria-label', sponsorTitle);
          }
        }
        const tierEl = card.querySelector('[data-role="pkg-tier"]');
        tierEl.className = `agy-badge ${tier.state}`;
        tierEl.title = tier.label;
        ns.setHtml(
          tierEl,
          ns.html`${ns.iconSvg('shield', 11)}<span class="label-narrow">${tier.shortLabel}</span><span class="label-wide">${tier.label}</span>`,
        );
        ns.setHtml(
          card.querySelector('[data-role="pkg-kind"]'),
          isPlugin ? ns.html`<span class="agy-badge starting">Plugin</span>` : '',
        );
        const portSource = isPlugin ? formatPortSource(pkg) : '';
        const metaText = `${pkg.author?.name || 'Community'} · v${pkg.latestVersion || '1.0.0'}${portSource ? ` · from ${portSource}` : ''}`;
        ns.setHtml(
          card.querySelector('[data-role="pkg-meta"]'),
          ns.html`${pkg.author?.verified ? ns.iconSvg('verified', 12) : ''}<span>${metaText}</span>`,
        );
        const link = ns.formatHomepageLink
          ? ns.formatHomepageLink(pkg.homepage, pkg.release?.gitRepo || '')
          : null;
        const licenseTpl = pkg.license
          ? ns.html`<span data-role="pkg-license" class="discover-license" title="License">${pkg.license}</span>`
          : '';
        const homepageLabel = link ? `${link.label} — ${pkg.name}` : '';
        const homepageTpl = link
          ? ns.html`<a data-role="pkg-homepage" href="${link.href}" target="_blank" rel="noopener noreferrer" class="discover-ext-link" title="${link.title}" aria-label="${homepageLabel}"><span>${link.label}</span>${ns.iconSvg('open_in_new', 12)}</a>`
          : '';
        ns.setHtml(
          card.querySelector('[data-role="pkg-footer-meta"]'),
          ns.html`${licenseTpl}${homepageTpl}`,
        );
        card.querySelector('[data-role="pkg-desc"]').textContent = pkg.tagline || '';
        if (!isPlugin) {
          ns.setHtml(
            card.querySelector('[data-role="consent-text"]'),
            card._pendingTier ? ns.scannedTierConsentHtml(card._pendingTier) : declaredTierConsentHtml(pkg.capabilityTier),
          );
        }
      }
      if (!card._isInstalling) {
        const btn = card.querySelector('[data-role="pkg-install-btn"]');
        const targetState = isInstalled ? 'installed' : (btn.dataset.btnState === 'retry' ? 'retry' : 'install');
        if (isInstalled) card.querySelector('[data-role="consent-bar"]')?.classList.add('hidden');
        if (btn.dataset.btnState !== targetState) {
          btn.dataset.btnState = targetState;
          Object.assign(btn, {
            className: `agy-btn agy-btn-xs ${isInstalled ? 'agy-btn-outline' : 'agy-btn-primary'} has-icon`,
            disabled: isInstalled,
          });
          ns.setHtml(
            btn,
            ns.html`${ns.iconSvg(isInstalled ? 'check' : 'download', 16)}<span>${isInstalled ? 'Installed' : 'Install'}</span>`,
          );
          if (isInstalled) btn.removeAttribute('title');
        }
      }
      if (listEl.children[i] !== card) listEl.insertBefore(card, listEl.children[i] || null);
    }
    for (const child of Array.from(listEl.querySelectorAll('.agy-card'))) {
      if (!seenIds.has(child.dataset.pkgId)) child.remove();
    }
    let emptyEl = listEl.querySelector('[data-role="discover-empty"]');
    if (filtered.length === 0) {
      if (!emptyEl) {
        emptyEl = document.createElement('div');
        emptyEl.className = 'agy-empty-state';
        emptyEl.setAttribute('role', 'status');
        emptyEl.dataset.role = 'discover-empty';
        listEl.appendChild(emptyEl);
      }
      const msg = q
        ? `No sidecars or plugins match "${searchQuery.trim()}"${activeCategory !== 'all' ? ` in ${activeCategory}` : ''}.`
        : `No sidecars or plugins in ${activeCategory === 'all' ? 'the registry' : activeCategory}.`;
      if (emptyEl.textContent !== msg) emptyEl.textContent = msg;
    } else if (emptyEl) {
      emptyEl.remove();
    }
  }

  ns.renderDiscoverPane = function renderDiscoverPane(paneEl, ctx = {}) {
    if (!paneEl) return;
    paneEl._ctx = ctx;
    const categories = ['all', 'telemetry', 'devops', 'productivity', 'security'];
    const syncCategoryControls = (root) => {
      root.querySelectorAll('[data-cat]').forEach((b) => {
        b.classList.toggle('active', b.dataset.cat === activeCategory);
      });
      const catGroup = root.querySelector('agy-toggle-group');
      if (catGroup) {
        catGroup.value = activeCategory;
        catGroup.sync?.();
      }
      const catSelect = root.querySelector('[data-role="discover-cat-select"]');
      if (catSelect) {
        let matchOpt = null;
        for (const opt of catSelect.querySelectorAll('option')) {
          if (opt.value === activeCategory) {
            matchOpt = opt;
          } else if (opt.selected) {
            opt.selected = false;
          }
        }
        if (matchOpt) matchOpt.selected = true;
      }
    };
    let shell = paneEl.querySelector('[data-role="discover-shell"]');
    if (!shell) {
      const catButtons = categories.map(
        (c) => ns.html`<button type="button" data-cat="${c}" class="agy-toggle-item">${c.charAt(0).toUpperCase() + c.slice(1)}</button>`,
      );
      const catOptions = categories.map(
        (c) => ns.html`<option value="${c}">${c.charAt(0).toUpperCase() + c.slice(1)}</option>`,
      );
      ns.setHtml(paneEl, ns.html`
        <div data-role="discover-shell">
          <div class="discover-toolbar">
            <div class="agy-search-box">
              <span class="agy-search-icon">${ns.iconSvg('search', 16)}</span>
              <input type="search" data-role="discover-search" class="agy-search-input" aria-label="Search sidecars and plugins" placeholder="Search sidecars and plugins…" />
            </div>
            <select data-role="discover-cat-select" class="agy-select discover-cat-select" aria-label="Filter by category">${catOptions}</select>
            <agy-toggle-group class="agy-toggle-group discover-cat-pills" aria-label="Filter by category">${catButtons}</agy-toggle-group>
          </div>
          <div data-role="discover-list" class="catalog-grid"></div>
        </div>
      `);
      shell = paneEl.querySelector('[data-role="discover-shell"]');
      const searchInput = shell.querySelector('[data-role="discover-search"]');
      searchInput.value = searchQuery;
      searchInput.addEventListener('input', (e) => {
        searchQuery = e.target.value;
        reconcileDiscoverList(paneEl);
      });
      shell.querySelectorAll('[data-cat]').forEach((btn) => {
        btn.addEventListener('click', () => {
          activeCategory = btn.dataset.cat;
          syncCategoryControls(shell);
          reconcileDiscoverList(paneEl);
        });
      });
      const catSelect = shell.querySelector('[data-role="discover-cat-select"]');
      catSelect?.addEventListener('change', (e) => {
        const nextCat = e?.target?.value || catSelect.value || 'all';
        activeCategory = categories.includes(nextCat) ? nextCat : 'all';
        syncCategoryControls(shell);
        reconcileDiscoverList(paneEl);
      });
    }
    const searchInput = shell.querySelector('[data-role="discover-search"]');
    if (searchInput && document.activeElement !== searchInput && searchInput.value !== searchQuery) {
      searchInput.value = searchQuery;
    }
    syncCategoryControls(shell);
    reconcileDiscoverList(paneEl);
  };

  function syncSideloadState(paneEl) {
    const shell = paneEl?.querySelector('[data-role="sideload-shell"]');
    if (!shell) return;
    const bannerEl = shell.querySelector('[data-role="sideload-banner"]');
    if (bannerEl) {
      bannerEl.className = sideloadFeedback
        ? `agy-banner ${sideloadFeedback.tone === 'err' ? 'is-error' : 'is-success'}`
        : 'agy-banner hidden';
      bannerEl.textContent = sideloadFeedback ? sideloadFeedback.text : '';
    }
  }

  ns.renderSideloadPane = function renderSideloadPane(paneEl, ctx = {}) {
    if (!paneEl) return;
    paneEl._ctx = ctx;
    let shell = paneEl.querySelector('[data-role="sideload-shell"]');
    if (!shell) {
      ns.setHtml(paneEl, ns.html`
        <div data-role="sideload-shell" class="sideload-shell">
          <div data-role="sideload-banner" class="agy-banner hidden" role="status" aria-live="polite"></div>
          <div class="sideload-grid">
            <div class="agy-card">
              <div class="agy-card-header manager-card-top">
                <div class="manager-card-heading">
                  <span class="manager-card-title" title="Link Local Sidecar Folder">Link Local Sidecar Folder</span>
                </div>
                <span class="agy-badge running">Development</span>
              </div>
              <div class="manager-card-desc">Creates a live NTFS junction / symlink to a local directory containing <code>sidecar.json</code> and opens it in the tab bar.</div>
              <div class="sideload-form-slot">
                <div class="sideload-form">
                  <input type="text" data-role="local-path-input" class="ws-input" aria-label="Local sidecar directory path" placeholder="C:/path/to/my-sidecar" />
                  <div class="sideload-actions">
                    <button type="button" data-role="validate-btn" class="agy-btn agy-btn-outline has-icon">
                      ${ns.iconSvg('shield', 16)}<span>Validate</span>
                    </button>
                    <button type="button" data-role="link-btn" class="agy-btn agy-btn-primary has-icon">
                      ${ns.iconSvg('link', 16)}<span>Link Folder</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
            <div class="agy-card">
              <div class="agy-card-header manager-card-top">
                <div class="manager-card-heading">
                  <span class="manager-card-title" title="Install from GitHub Repository">Install from GitHub Repository</span>
                </div>
                <span class="agy-badge starting">Git Clone</span>
              </div>
              <div class="manager-card-desc">Clones into <code>~/.gemini/hangar/packages/</code> with <code>--ignore-scripts</code> protection.</div>
              <div class="sideload-form-slot">
                <div class="sideload-form">
                  <input type="text" data-role="github-repo-input" class="ws-input" aria-label="GitHub repository URL or owner/repo" placeholder="owner/repo or https://github.com/…" />
                  <div class="sideload-actions">
                    <button type="button" data-role="github-install-btn" class="agy-btn agy-btn-primary has-icon">
                      ${ns.iconSvg('download', 16)}<span>Install</span>
                    </button>
                  </div>
                </div>
              </div>
              <div data-role="gh-consent-bar" class="agy-consent-bar hidden">
                <span data-role="gh-consent-text"></span>
                <div class="consent-actions">
                  <button type="button" data-role="gh-consent-cancel" class="agy-btn agy-btn-outline">Cancel</button>
                  <button type="button" data-role="gh-consent-confirm" class="agy-btn agy-btn-primary">Confirm Install</button>
                </div>
              </div>
            </div>
          </div>
        </div>
      `);
      shell = paneEl.querySelector('[data-role="sideload-shell"]');
      const q = (role) => shell.querySelector(`[data-role="${role}"]`);
      const validateBtn = q('validate-btn');
      const linkBtn = q('link-btn');
      const ghInstallBtn = q('github-install-btn');
      const ghConfirmBtn = q('gh-consent-confirm');
      const actionBtns = [validateBtn, linkBtn, ghInstallBtn, ghConfirmBtn];
      const runSideload = async (fn) => {
        if (shell._busy) return;
        shell._busy = true;
        actionBtns.forEach((b) => {
          if (b) b.disabled = true;
        });
        try {
          await fn(paneEl._ctx || {});
        } catch (err) {
          sideloadFeedback = { tone: 'err', text: err.message };
        } finally {
          shell._busy = false;
          actionBtns.forEach((b) => {
            if (b) b.disabled = false;
          });
        }
        syncSideloadState(paneEl);
      };
      const localInput = q('local-path-input');
      validateBtn.addEventListener('click', () => {
        const folderPath = localInput.value.trim();
        if (!folderPath) return;
        runSideload(async (curCtx) => {
          const res = await curCtx.onInspectLocal?.(folderPath);
          const tier = ns.formatCapabilityTier(res.capabilityTier);
          sideloadFeedback = {
            tone: 'ok',
            text: `Verified "${res.displayName}" (${res.id}@${res.version}) • ${tier.label}${res.hasLifecycleScripts ? ' • ⚠️ Has lifecycle scripts' : ''}`,
          };
        });
      });
      const triggerLinkLocal = () => {
        const folderPath = localInput.value.trim();
        if (!folderPath) return;
        runSideload(async (curCtx) => {
          const res = await curCtx.onLinkLocal?.({
            folderPath,
            scope: 'project',
            workspaces: [],
          });
          localInput.value = '';
          sideloadFeedback = { tone: 'ok', text: `Linked ${res.sidecarId} and enabled via Language Server.` };
          if (res?.sidecarId && typeof curCtx.onOpenSidecar === 'function') {
            await curCtx.onOpenSidecar(res.sidecarId);
          } else {
            curCtx.onSwitchTab?.('installed');
          }
        });
      };
      linkBtn.addEventListener('click', triggerLinkLocal);
      localInput.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        triggerLinkLocal();
      });
      const ghInput = q('github-repo-input');
      const ghConsentBar = q('gh-consent-bar');
      const ghConsentText = q('gh-consent-text');
      let ghPendingTier = '';
      const triggerGhPrompt = () => {
        if (!ghInput.value.trim() || shell._busy) return;
        ghPendingTier = '';
        ns.setHtml(ghConsentText, ns.html`<strong>Unverified GitHub Repo:</strong> Sidecar will run as a local Node.js process. Proceed?`);
        ghConsentBar.classList.remove('hidden');
      };
      ghInstallBtn.addEventListener('click', triggerGhPrompt);
      ghInput.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        triggerGhPrompt();
      });
      q('gh-consent-cancel').addEventListener('click', () => {
        ghPendingTier = '';
        ghConsentBar.classList.add('hidden');
      });
      q('gh-consent-confirm').addEventListener('click', () => {
        const gitRepo = ghInput.value.trim();
        if (!gitRepo) return;
        ghConsentBar.classList.add('hidden');
        runSideload(async (curCtx) => {
          const res = await curCtx.onInstallRemote?.({
            gitRepo,
            scope: 'project',
            workspaces: [],
            acceptedTier: ghPendingTier || 'TIER_1_TELEMETRY',
          });
          if (res?.needsConsent) {
            ghPendingTier = res.scannedTier;
            ns.setHtml(ghConsentText, ns.scannedTierConsentHtml(res.scannedTier));
            ghConsentBar.classList.remove('hidden');
            return;
          }
          ghPendingTier = '';
          ghInput.value = '';
          sideloadFeedback = { tone: 'ok', text: `Installed ${res.sidecarId} from GitHub.` };
          if (res?.sidecarId && typeof curCtx.onOpenSidecar === 'function') {
            await curCtx.onOpenSidecar(res.sidecarId);
          } else {
            curCtx.onSwitchTab?.('installed');
          }
        });
      });
    }
    syncSideloadState(paneEl);
  };
})();
