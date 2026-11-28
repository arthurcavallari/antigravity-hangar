# Hangar Responsive UI/UX Overhaul Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Redesign Hangar's Extensions Manager (`Installed`, `Discover`, `Sideload`, `Settings`) with CSS `@container` queries, balanced 2-column wide layouts bounded at `1140px`, clean narrow (`~280–360px`) ergonomics, Split-Pill card hierarchy, and host-aware external links (`GitHub ↗` / `GitLab ↗` / `Website ↗`).

**Architecture:** `#store-view` establishes `container: hangar-store / inline-size` around a centered `.store-shell` (`max-width: 1140px`), while each `.agy-card` establishes `container: hangar-card / inline-size`. All four sub-tabs transition into flush 2-column grids on wide containers (`>= 720px` / `>= 780px`) and collapse into uncrushed 1-column layouts on narrow containers without duplicating interactive DOM controls or regressing `antigravity-sidecar-kit` ARIA/focus/contrast contracts.

**Tech Stack:** Vanilla ES/IIFE browser scripts (`window.Hangar`, `AgyUI`), CSS Container Queries (`@container`), Node.js `node:test` + `linkedom` DOM test suite.

**Spec:** `docs/superpowers/specs/2026-11-28-hangar-responsive-ui-design.md`

## Global Constraints

- Zero external npm dependencies added; upstream `antigravity-sidecar-kit` is not modified.
- `server.mjs` must stay `<= 130` lines (`test/state-sync-hangar.test.mjs`).
- CSS files (`ui/styles.css`, `ui/components.css`) must keep 1 property per line (`< 3` semicolons per line); JS files must contain zero comma-chained `let`/`const` declarations and zero multi-statement lines (`test/state-sync-hangar.test.mjs`).
- Retain `SH-15` & `SH-16` CSS contracts in `ui/components.css`: `.manager-card-title` (`font-size: var(--text-base, 0.875rem);`), `.manager-card-desc` (`font-size: var(--text-sm, 0.75rem);`), and `.workspace-suggestions` / `.hub-shell .agy-card:not(.agy-card-highlight)` (`border: 0.5px solid var(--hub-card-border);` + `background: var(--hub-card);`).
- Every icon inside a `<button>` or button-styled `<a>` (`.agy-btn`, `.agy-icon-btn`, `.has-icon`, `.agy-toggle-item`) must be `>= 16px` (`test/icon-sizes.test.mjs`).
- Preserve deep-link selectors used by `ui/core.js` (`handleHangarNavigateMessage`): `.agy-card[data-sidecar-id]`, `.agy-card[data-plugin-dir]`, `.agy-card[data-plugin-id]`, `.agy-card[data-plugin-name]`, `.agy-card[data-pkg-id]`, `[data-subtab]`, and `[data-role="pane-<tab>"]`.
- Never touch `~/.gemini/config` in tests; stage only task-owned files if committing (working tree has unrelated edits in `lib/ls-rpc.mjs` and `server.mjs`).

## Review Focus

- **Explicit non-HTTPS `homepage` with valid `release.gitRepo` + suffix-spoofed hostnames:** If a package sets `homepage: "javascript:alert(1)"` alongside a valid `release.gitRepo`, `ns.formatHomepageLink` must return `null` rather than masking the invalid `homepage` with `gitRepo`; hostnames like `evilgithub.com` must resolve to `"Website"`, not `"GitHub"` (pinned in Task 1).
- **Stopped built-in sidecars and `plugin:<id>` sources in `meta-sub`:** A stopped built-in sidecar (`builtin: true`, no `webPort`) must render empty `[data-role="meta-sub"]` without a stray `·` separator, a running built-in sidecar (`webPort: 54979`) must render `:54979` without a leading `·`, and `source: "plugin:my-plugin"` must humanize to `"my-plugin"` (pinned in Task 2).
- **Programmatic `ns.setDiscoverQuery` category reset:** Applying an `"install"` workspace suggestion calls `ns.setDiscoverQuery(id)` which resets `activeCategory = 'all'`; re-rendering an already-mounted Discover pane must sync `[data-role="discover-cat-select"].value` back to `'all'` alongside `[data-cat]` buttons (pinned in Task 3).
- **Expanded `Auto-open globs` drawer inside a 2-column grid:** Expanding `[data-role="globs-drawer"]` on one card in a 2-column `.catalog-grid` row must not stretch its closed neighbor's height and push the neighbor's footer down (`.catalog-grid:has(.agy-card.is-scope-open) { align-items: start; }`, pinned in Task 4).
- **Sub-16px icons inside compact footer buttons:** `24px`-tall `agy-btn-xs` footer controls (`global-btn`, `hibernate-btn`, `globs-toggle`) must still render `16px` SVGs so `test/icon-sizes.test.mjs` passes on 1x DPI screens (pinned in Tasks 2 & 4).

---

### Task 1: Host-Aware Homepage Link Helper & Registry Metadata

**Files:**
- Modify: `ui/core.js:79-93`
- Modify: `registry.json:35-48`
- Test: `test/ui-polling-extensions.test.mjs`

**Interfaces:**
- Consumes: `ns.sanitizeHttpsUrl(raw)` in `ui/core.js`
- Produces: `ns.formatHomepageLink(rawHomepage, fallbackRepoUrl = '') -> { href: string, label: 'GitHub' | 'GitLab' | 'Website', title: string } | null` on `window.Hangar`

- [ ] **Step 1: Write the failing unit tests for `ns.formatHomepageLink` and `context-monitor` registry homepage**

Add a test in `test/ui-polling-extensions.test.mjs` asserting:
```js
assert.deepEqual(
  window.Hangar.formatHomepageLink('https://github.com/arthurcavallari/antigravity-notes#readme'),
  {
    href: 'https://github.com/arthurcavallari/antigravity-notes#readme',
    label: 'GitHub',
    title: 'View on GitHub',
  },
);
assert.deepEqual(
  window.Hangar.formatHomepageLink('https://sub.gitlab.com/org/ext'),
  { href: 'https://sub.gitlab.com/org/ext', label: 'GitLab', title: 'View on GitLab' },
);
assert.deepEqual(
  window.Hangar.formatHomepageLink('https://evilgithub.com/org/ext'),
  { href: 'https://evilgithub.com/org/ext', label: 'Website', title: 'Open project website' },
);
assert.deepEqual(
  window.Hangar.formatHomepageLink(undefined, 'https://github.com/arthurcavallari/antigravity-context-monitor'),
  {
    href: 'https://github.com/arthurcavallari/antigravity-context-monitor',
    label: 'GitHub',
    title: 'View on GitHub',
  },
);
assert.equal(
  window.Hangar.formatHomepageLink('javascript:alert(1)', 'https://github.com/acme/repo'),
  null,
);
```

- [ ] **Step 2: Run the test file to confirm it fails**

Run: `node --test test/ui-polling-extensions.test.mjs`
Expected: FAIL (`window.Hangar.formatHomepageLink is not a function`)

- [ ] **Step 3: Implement `ns.formatHomepageLink` in `ui/core.js` and add `homepage` to `context-monitor` in `registry.json`**

In `ui/core.js`:
- If `rawHomepage !== undefined && rawHomepage !== null && String(rawHomepage).trim() !== ''`, sanitize `rawHomepage` via `ns.sanitizeHttpsUrl(rawHomepage)` and return `null` if empty (do not fall back).
- Otherwise sanitize `fallbackRepoUrl` via `ns.sanitizeHttpsUrl(fallbackRepoUrl)` and return `null` if empty.
- Parse `new URL(href).hostname.toLowerCase()` (returning `null` on `URL` parse error):
  - `host === 'github.com' || host.endsWith('.github.com')` -> `{ href, label: 'GitHub', title: 'View on GitHub' }`
  - `host === 'gitlab.com' || host.endsWith('.gitlab.com')` -> `{ href, label: 'GitLab', title: 'View on GitLab' }`
  - Otherwise -> `{ href, label: 'Website', title: 'Open project website' }`

In `registry.json`:
- Add `"license": "MIT"` and `"homepage": "https://github.com/arthurcavallari/antigravity-context-monitor#readme"` to the `context-monitor` entry.

- [ ] **Step 4: Run tests and registry validator**

Run: `node --test test/ui-polling-extensions.test.mjs && npm run validate:registry`
Expected: PASS (`registry.json is valid`)

---

### Task 2: Store Header, 2-Column Settings Markup & Split-Pill Installed Cards

**Files:**
- Modify: `ui/components/extensions-tab.js:155-565`
- Modify: `ui/components/installed-pane.js:106-465`
- Modify: `ui/components/plugin-panes.js:126-305`
- Test: `test/ui-polling-extensions.test.mjs`

**Interfaces:**
- Produces DOM hooks consumed by Task 4 CSS:
  - Shell & Header (`extensions-tab.js`): `.store-shell` on `[data-role="store-shell"]`; `.store-header` containing `.store-header-top` (`UI Extensions` + `[data-role="total-count"]`), `.store-header-meta` (`[data-role="running-count"]` + `[data-role="active-ws-pill"]` + `[data-role="hangar-ver-pill"]`), and `.store-header-nav` (`[data-role="subtab-group"]` + `.store-header-utils` holding `check-updates-btn`, `sponsor-header-link`, `settings-btn`).
  - Settings (`extensions-tab.js`): `.settings-columns` containing two `.settings-col-stack` wrappers (Col 1: `Idle Process Hibernation`, `Automatic Updates`, `Extensions Entrypoint`, `Support Hangar Development`; Col 2: `Interactive Terminal`, `Side Questions`), `.settings-row`, `.settings-subrow`, `.settings-card-desc`, `.settings-sub-title`, `.settings-sub-desc`, `.settings-ttl-row`, `.settings-ttl-input`.
  - Installed Sidecars (`installed-pane.js`): `.catalog-grid` on `[data-role="installed-sidecars"]`; `.manager-card-top` (`.manager-card-heading` + `.agy-card-actions`), `.manager-card-subrow` (`.manager-status-group` with `status-badge` + `builtin-badge` on left, `.manager-card-meta-inline[data-role="meta-sub"]` with `.meta-port` on right), `[data-role="desc"]`, and `.ws-card-footer` with `.agy-btn-xs` scope buttons and `.label-narrow` / `.label-wide` spans.
  - Installed Plugins (`plugin-panes.js`): `.catalog-grid` on `[data-role="plugin-list"]`; `.manager-card-top` (`title` + `.agy-card-actions`), full-width `[data-role="badges"]`, and sans-serif `.manager-card-meta-line` wrapping `[data-role="meta"]` (no leading `extension` SVG icon).

- [ ] **Step 1: Update and add failing DOM assertions in `test/ui-polling-extensions.test.mjs`**

Update `test/ui-polling-extensions.test.mjs` to assert:
- `[data-role="store-shell"]` has class `store-shell`, and `.store-header` contains `.store-header-top`, `.store-header-meta`, `.store-header-nav`, and `.store-header-utils`.
- `[data-role="installed-sidecars"]` has class `catalog-grid` (applied by `renderExtensionsTab` or `reconcileInstalledPane`).
- On `cmCard` (`source: 'local'`, `installedVersion: '1.3.0'`, `latestVersion: '1.4.0'`):
  - `.manager-card-subrow` is a direct child of `.agy-card` (not nested inside `.manager-card-top`).
  - `[data-role="meta-sub"]` renders `'v1.3.0 → v1.4.0 · Local'`.
  - `[data-role="global-btn"]` contains `.label-narrow` (`'Global'`) and `.label-wide` (`'All Workspaces'`); `[data-role="globs-toggle"]` contains `.label-narrow` (`'Globs'`) and `.label-wide` (`'Auto-open globs'`).
- On `pluginCard` (`source: 'plugin:my-plugin'`): `[data-role="meta-sub"].textContent` is `'v1.0.0 · my-plugin'`.
- On `swarmCard` (`builtin: true`, `webPort: 54979`): `[data-role="meta-sub"].textContent` is `':54979'` inside `.meta-port`, and a stopped `builtin: true` sidecar without `webPort` renders `[data-role="meta-sub"].textContent === ''`.
- `[data-role="plugin-list"]` has class `catalog-grid`, and `[data-role="pane-settings"]` renders `.settings-columns` with `2` `.settings-col-stack` children and zero `.agy-card-meta` monospace descriptions.

- [ ] **Step 2: Run the tests to confirm they fail**

Run: `node --test test/ui-polling-extensions.test.mjs`
Expected: FAIL on `.store-shell`, `.manager-card-subrow`, `meta-sub` formatting, and `.settings-columns` assertions.

- [ ] **Step 3: Update `ui/components/extensions-tab.js`, `ui/components/installed-pane.js`, and `ui/components/plugin-panes.js`**

- In `extensions-tab.js`:
  - Update `store-shell` header markup to `.store-header-top`, `.store-header-meta`, and `.store-header-nav > ([data-role="subtab-group"], .store-header-utils)`; put `class="catalog-grid"` on `[data-role="installed-sidecars"]`.
  - Refactor `renderSettingsPane` into `.settings-columns` with two `.settings-col-stack` divs, replacing `.agy-card-meta` with `.settings-card-desc`, splitting sub-row labels into `.settings-sub-title` + `.settings-sub-desc` inside `.settings-subrow`, keeping `[data-role="settings-ttl-badge"]` adjacent to the title, and placing `Custom timeout (1–240 min)` + `.settings-ttl-input` + `Apply` in `.settings-ttl-row`. Preserve every existing `data-role`, `data-ttl`, `data-value`, `aria-label`, and `.sync()` call.
- In `installed-pane.js`:
  - Add `formatSidecarOrigin(sc)` mapping `sc.parentPluginId` or `plugin:<id>` -> `<id>`, `'registry'` -> `'Registry'`, `'github'` -> `'GitHub'`, `'local'` -> `'Local'`.
  - Move `status-badge`, `builtin-badge`, and `meta-sub` out of the header row into `<div class="manager-card-subrow">`. Render `meta-sub` with `ns.html` so non-builtin cards show `${verLabel}${origin ? ` · ${origin}` : ''}` plus `${sc.webPort ? ns.html`<span class="meta-port">${!sc.builtin ? ns.html`<span class="meta-sep"> · </span>` : ''}:${String(sc.webPort)}</span>` : ''}`.
  - Add `agy-btn-xs` to `global-btn` and `hibernate-btn` (keeping `ns.iconSvg(..., 16)` in all buttons!) and add `.label-narrow` / `.label-wide` spans to `global-btn` and `globs-toggle`. Set `q('title').title = sc.displayName || ''`.
- In `plugin-panes.js`:
  - Add `class="catalog-grid"` to `[data-role="plugin-list"]`.
  - Move `[data-role="badges"]` and `[data-role="meta"]` below `.manager-card-top` as full-width rows (`.badge-group` and `.manager-card-meta-line` without the leading `extension` icon), preserving exact `[data-role="meta"].textContent`.

- [ ] **Step 4: Run tests to verify Task 2 passes**

Run: `node --test test/ui-polling-extensions.test.mjs test/icon-sizes.test.mjs test/plugin-panes-ui.test.mjs`
Expected: PASS

---

### Task 3: Discover & Sideload Responsive Markup

**Files:**
- Modify: `ui/components/marketplace-panes.js:17-390`
- Test: `test/ui-polling-extensions.test.mjs`

**Interfaces:**
- Consumes: `ns.formatHomepageLink(rawHomepage, fallbackRepoUrl)` and `ns.formatCapabilityTier(tier)` from `ui/core.js`
- Produces DOM hooks consumed by Task 4 CSS:
  - Discover (`marketplace-panes.js`): `.discover-toolbar` containing `.agy-search-box`, `<select data-role="discover-cat-select" class="agy-select discover-cat-select" aria-label="Filter by category">`, and `<agy-toggle-group class="agy-toggle-group discover-cat-pills" aria-label="Filter by category">`; `[data-role="discover-list"].catalog-grid`; cards with `.manager-card-top`, full-width `[data-role="pkg-meta"]`, `[data-role="pkg-desc"]`, `consent-bar`, `card-error`, and `.discover-card-footer` (`.discover-footer-left` with `pkg-tier` `.label-narrow`/`.label-wide` + `pkg-kind`; `.discover-footer-right` with `pkg-license` + `pkg-homepage`).
  - Sideload (`marketplace-panes.js`): `.sideload-grid`, `.manager-card-top`, `.manager-card-desc` (with `<code>`), `.sideload-form`, and `.sideload-actions`.

- [ ] **Step 1: Write failing tests in `test/ui-polling-extensions.test.mjs` for Discover & Sideload markup**

Add/update assertions in `test/ui-polling-extensions.test.mjs`:
- `[data-role="discover-list"]` has class `catalog-grid`.
- `[data-role="discover-cat-select"]` has 5 `<option>` values (`all`, `telemetry`, `devops`, `productivity`, `security`); changing `discover-cat-select` to `'security'` and dispatching `'change'` filters `[data-role="discover-list"]` to security packages and marks `[data-cat="security"].active === true`.
- Calling `window.Hangar.setDiscoverQuery('docker')` and re-rendering Discover resets `[data-role="discover-cat-select"].value === 'all'`.
- `cmDiscover.querySelector('[data-role="pkg-homepage"]')` has text `'GitHub'` (plus `open_in_new` SVG), `title === 'View on GitHub'`, and sits inside `.discover-card-footer` alongside `[data-role="pkg-license"]` (`'MIT'`) and `[data-role="pkg-tier"]` (containing `.label-narrow` `'Tier 1'` and `.label-wide` `'Tier 1 · Telemetry'`).
- `unfundedDiscover` (`homepage: 'javascript:alert(1)'`) still renders `querySelector('[data-role="pkg-homepage"]') === null`.
- A ported plugin in Discover (`port: { from: 'claude' }`) shows `'from Claude Code'` in `[data-role="pkg-meta"]` and only `'Plugin'` in `[data-role="pkg-kind"]` (no 3rd `'Ported from Claude Code'` pill inside the footer).
- `[data-role="pane-sideload"]` renders `.sideload-grid`, `.sideload-form`, `.sideload-actions`, and zero `.agy-card-meta` elements.

- [ ] **Step 2: Run tests to confirm they fail**

Run: `node --test test/ui-polling-extensions.test.mjs`
Expected: FAIL on `discover-cat-select`, `.discover-card-footer`, `'GitHub'` link label, and `.sideload-grid`.

- [ ] **Step 3: Implement Discover and Sideload markup updates in `ui/components/marketplace-panes.js`**

- In `createDiscoverCard` & `reconcileDiscoverList`:
  - Structure card as `.manager-card-top` (`pkg-title` + `.agy-card-actions` with `pkg-sponsor-link` and `pkg-install-btn`), full-width `[data-role="pkg-meta"]` (`verified` icon + `Author · vX.Y.Z` + optional `· from <Source Tool>`), `[data-role="pkg-desc"]`, `consent-bar`, `card-error`, and `.discover-card-footer` (`.discover-footer-left` holding `pkg-tier` with `.label-narrow`/`.label-wide` + `pkg-kind` `Plugin` badge; `.discover-footer-right` holding optional `pkg-license` + optional `pkg-homepage` resolved via `ns.formatHomepageLink(pkg.homepage, pkg.release?.gitRepo)` with `ns.iconSvg('open_in_new', 12)`).
  - Include `pkg.release?.gitRepo || ''` in `metaSig` so fallback GitHub links reconcile cleanly.
- In `renderDiscoverPane`:
  - Render `<select data-role="discover-cat-select" class="agy-select discover-cat-select" aria-label="Filter by category">` alongside `<agy-toggle-group class="agy-toggle-group discover-cat-pills" aria-label="Filter by category">`, and `class="catalog-grid"` on `[data-role="discover-list"]`.
  - Sync both `discover-cat-select.value`, `[data-cat]` `.active` classes, and `catGroup.value` on `change`, `click`, and external `renderDiscoverPane` calls.
- In `renderSideloadPane`:
  - Wrap both cards in `<div class="sideload-grid">`, place title + badge in `.manager-card-top`, move descriptions to `.manager-card-desc` with inline `<code>` tags, shorten placeholders to `'C:/path/to/my-sidecar'` and `'owner/repo or https://github.com/…'`, and wrap inputs + `.sideload-actions` inside `.sideload-form`.

- [ ] **Step 4: Run tests to verify Task 3 passes**

Run: `node --test test/ui-polling-extensions.test.mjs test/icon-sizes.test.mjs test/plugin-panes-ui.test.mjs`
Expected: PASS

---

### Task 4: Container-Query Responsive Stylesheets & Full Suite Verification

**Files:**
- Modify: `ui/styles.css:161-167`
- Modify: `ui/components.css:1-530`
- Test: `test/state-sync-hangar.test.mjs`
- Test: `test/ui-polling-extensions.test.mjs`

**Interfaces:**
- Consumes: All DOM classes produced in Tasks 2 & 3
- Produces: Complete `@container hangar-store` (`580px`, `640px`, `720px`, `780px`) and `@container hangar-card` (`370px`, `420px`, `430px`) responsive layout rules

- [ ] **Step 1: Add CSS contract & container-query assertions in `test/state-sync-hangar.test.mjs`**

Add assertions in `test/state-sync-hangar.test.mjs` verifying:
- `ui/styles.css` declares `container-name: hangar-store;` and `container-type: inline-size;` on `.store-view`.
- `ui/components.css` declares:
  - `.store-shell` with `max-width: 1140px;` and `margin-inline: auto;`
  - `container-name: hangar-card;` and `container-type: inline-size;` on `.store-shell .agy-card`
  - `@container hangar-store (min-width: 580px)`, `@container hangar-store (min-width: 640px)`, `@container hangar-store (min-width: 720px)`, and `@container hangar-store (min-width: 780px)`
  - `@container hangar-card (min-width: 370px)`, `@container hangar-card (min-width: 420px)`, and `@container hangar-card (min-width: 430px)`
  - `.catalog-grid:has(.agy-card.is-scope-open)` with `align-items: start;` so opening one card's glob drawer does not stretch its row sibling.

- [ ] **Step 2: Run `test/state-sync-hangar.test.mjs` to confirm it fails**

Run: `node --test test/state-sync-hangar.test.mjs`
Expected: FAIL on missing `@container hangar-store` / `@container hangar-card` rules.

- [ ] **Step 3: Implement container-query styles in `ui/styles.css` and `ui/components.css`**

- In `ui/styles.css`:
  - Add `.store-view { container-name: hangar-store; container-type: inline-size; }`.
- In `ui/components.css` (strictly 1 CSS declaration per line, preserving all `SH-15`, `SH-16`, and `@media (forced-colors: active)` rules):
  - `.store-shell`: `max-width: 1140px; margin-inline: auto; width: 100%;`
  - `.store-header`: Narrow default CSS Grid (`grid-template-columns: minmax(0, 1fr) auto; grid-template-areas: "top utils" "meta meta" "tabs tabs"; gap: 8px; padding-bottom: 12px; margin-bottom: 12px; border-bottom: 1px solid var(--hub-border);`) with `.store-header-nav { display: contents; }` and full-width 3-column `[data-role="subtab-group"]`; `@container hangar-store (min-width: 640px)` switches to `"top nav" "meta nav"` with `.store-header-nav { display: flex; align-items: center; gap: 8px; }` and auto-width `[data-role="subtab-group"]`.
  - `.catalog-grid` & `.sideload-grid`: `display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px;` -> `repeat(2, minmax(0, 1fr)); gap: 12px;` at `@container hangar-store (min-width: 720px)`. Add `.catalog-grid:has(.agy-card.is-scope-open) { align-items: start; }` and `:is(.catalog-grid, .sideload-grid, .settings-col-stack) .agy-card { margin-bottom: 0; }`.
  - `.settings-columns`: `display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; align-items: start;` -> `repeat(2, minmax(0, 1fr)); gap: 12px;` at `@container hangar-store (min-width: 780px)`.
  - `.store-shell .agy-card`: `container-name: hangar-card; container-type: inline-size; display: flex; flex-direction: column; min-width: 0;`.
  - Card internals:
    - `.manager-card-top`: `display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0;`
    - `.manager-card-subrow`: `display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 5px; margin-bottom: 6px; min-width: 0;`
    - `.manager-card-meta-inline`, `.manager-card-meta-line`, `[data-role="pkg-meta"]`: sans-serif `var(--hub-font-sans)`, `font-size: var(--text-sm, 0.75rem)`, `font-variant-numeric: tabular-nums`, `color: var(--hub-muted)`.
    - `.label-wide`, `.meta-port`: `display: none;` by default; `display: inline;` at `@container hangar-card (min-width: 370px)` while `.label-narrow { display: none; }`.
    - `.ws-card-footer` & `.discover-card-footer`: `margin-top: auto; padding-top: 8px; border-top: 1px solid var(--hub-border); display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px;`. Keep `.ws-globs-toggle` compact (`justify-content: flex-start; gap: 4px;`).
    - `.discover-cat-pills { display: none; }` default; `@container hangar-store (min-width: 580px)` hides `.discover-cat-select` and shows `.discover-cat-pills`.
    - `.sideload-form` & `.sideload-actions`: stacked full-width column below `430px` card width; horizontal row at `@container hangar-card (min-width: 430px)`.
    - `.settings-row` & `.settings-subrow`: stacked full-width column with full-width grid `<agy-toggle-group>` below `420px` card width; horizontal `space-between` row with `inline-flex` `<agy-toggle-group>` at `@container hangar-card (min-width: 420px)`. `.settings-ttl-input` fixed `width: 68px; text-align: center;`.

- [ ] **Step 4: Run the entire test suite and registry validation**

Run: `npm test && npm run validate:registry`
Expected: PASS across all test files (`0` failures) and `registry.json is valid`.
