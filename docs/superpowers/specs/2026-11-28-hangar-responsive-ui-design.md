# Antigravity Hangar Responsive UI/UX Overhaul Design

## 1. Intent & Why

Hangar's Extensions Manager (`#store-view`: `Installed`, `Discover`, `Sideload`, and `Settings`) runs inside Antigravity's Auxiliary Pane, which users resize from narrow sidebars (`~280–340px`) to medium panes (`~480px`), split panes, and maximized full-window views (`1000–1600px+` via `Ctrl+Shift+M`).

In `v1.7.0`, `#store-view` has no CSS container queries or outer width bound, causing defects at both extremes and hurting everyday scannability:

1. **Wide / Maximized Panes (`900–1600px+`):**
   - Every card in `Installed`, `Discover`, `Sideload`, and `Settings` stretches full-bleed across the viewport, creating a 1,000px+ empty horizontal gap between left-aligned titles/labels and right-aligned switches, segmented toggles, or `Install` buttons.
   - Custom numeric inputs (such as the 2-digit idle hibernation timeout `"10"`) stretch across the entire width of the card.
2. **Narrow Panes (`280–360px`):**
   - `.store-header` wraps `Hangar v1.7.0` awkwardly and orphans the `Running` badge onto a 4th row.
   - `.discover-toolbar` clips or wraps category pills awkwardly (`Security` cut off or orphaned alone on a second row).
   - `.agy-card-header` keeps right-hand controls inline with nested metadata/badges, crushing titles and forcing narrow multi-line columns in `Installed`, `Discover`, and `Settings`.
   - `.ws-add-row` in `Sideload` keeps `Validate` + `Link Folder` non-wrapping beside the path input, squishing the input to ~130px and clipping placeholders mid-word.
3. **Visual Hierarchy, Typography & Link Naming:**
   - `Installed` and `Discover` cards suffer from "pill soup" and inverted visual hierarchy: technical metadata, port numbers (`:51040`), category strings, and multiple colored badges sit between the card title and its human description, mixing proportional sans-serif with wide monospace on the same line.
   - `Sideload` and `Settings` place prose descriptions inside `.agy-card-meta`, inheriting `antigravity-sidecar-kit`'s `11px` monospace font instead of sans-serif body text, and `Settings` crams helper notes into parentheticals inside `.manager-section-label`.
   - `Discover` labels external `homepage` links `"Source"`, which collides with Hangar's install-origin terminology (`local`, `registry`, `Ported from…`) and lacks an external-link cue; additionally, `context-monitor` in `registry.json` omits `homepage`.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Container-Query Responsive Architecture:** Make `#store-view` (`container: hangar-store / inline-size`) and `.agy-card` (`container: hangar-card / inline-size`) adapt cleanly across `280px` to `1600px+` based on actual pane width, bounded by a centered `max-width: 1140px` `.store-shell`.
- **Flush Wide-Pane Multi-Column Layouts Across All Four Sub-Tabs:** Flow `Installed` (sidecars and plugins), `Discover`, `Sideload`, and `Settings` into balanced 2-column grids on wide containers (`>= 720px` for catalogs/sideload, `>= 780px` for settings) so switching tabs never shifts the outer frame width and controls remain close to their labels.
- **Restructured Card Hierarchy (`Title + Controls` → `Full-Width Subtitle` → `Description` → `Grounded 1-Row Footer`):**
  - Use the **Split Pill ↔ Meta** subtitle layout on `Installed` sidecar cards (`[● Running]` badge on the left, clean sans-serif `v1.7.0 · Registry` on the right, hiding `:port` below `370px` card width).
  - Lead `Discover` cards with `Author · Version` and description, anchoring capability tier + kind badges (`Left`) and `License · GitHub ↗` (`Right`) in a grounded card footer.
- **Narrow-Screen Ergonomics:** Single-row `Search + Category <select>` in narrow `Discover` (`< 580px`), full-width stacked `Validate` + `Link Folder` buttons in narrow `Sideload` (`< 430px` card width), full-width segmented toggles in narrow `Settings` (`< 420px` card width), and compact 1-row `Installed` card footers (`Global`, `Auto-Sleep`, `▸ Globs N`).
- **Clear External Link Naming:** Replace `"Source"` with a host-aware external link (`GitHub ↗`, `GitLab ↗`, or `Website ↗` fallback) and add `homepage` to `context-monitor` in `registry.json`.

### Non-Goals
- Changing Hangar backend routes, RPC handlers, installers, or state schemas (`lib/*`, `server.mjs`).
- Changing Chrome Bar tab-strip multiplexing, split-sash behavior, Terminal views, or Side Questions views.
- Modifying upstream `antigravity-sidecar-kit`.

### Anti-Goals
- Using `@media` viewport queries where `@container` queries apply (though `#store-view` fills the iframe width, `@container hangar-store` and `@container hangar-card` allow per-card width adaptation inside 1-col and 2-col grids alike).
- Breaking existing accessibility invariants (`role="switch"`, `aria-pressed`, `aria-expanded`, `aria-label`s, `:focus-visible` outlines, `@media (forced-colors: active)`, and `>= 16px` button icons enforced by `test/icon-sizes.test.mjs`).
- Packing multiple CSS declarations or JS statements onto single lines (`test/state-sync-hangar.test.mjs`).

---

## 3. Constraints

1. **Test & Audit Invariants:**
   - `server.mjs` must stay `<= 130` lines (`test/state-sync-hangar.test.mjs`).
   - All CSS files (`ui/styles.css`, `ui/components.css`) must use 1 property per line (`< 3` semicolons per line), and all JS files must avoid comma-chained `let`/`const` declarations and multi-statement lines (`test/state-sync-hangar.test.mjs`).
   - Preserve required token & selector contracts checked by `test/state-sync-hangar.test.mjs`:
     - `.manager-card-title` retains `font-size: var(--text-base, 0.875rem);`
     - `.manager-card-desc` retains `font-size: var(--text-sm, 0.75rem);`
     - `.workspace-suggestions` and `.hub-shell .agy-card:not(.agy-card-highlight)` retain `border: 0.5px solid var(--hub-card-border);` and `background: var(--hub-card);`
   - Every icon inside a `<button>` or button-styled `<a>` (`.agy-btn`, `.agy-icon-btn`, `.has-icon`, `.agy-toggle-item`) must be `>= 16px` (`test/icon-sizes.test.mjs`).
   - Deep-link navigation in `ui/core.js` (`handleHangarNavigateMessage`) relies on `.agy-card[data-sidecar-id]`, `.agy-card[data-plugin-dir]`, `.agy-card[data-plugin-id]`, `.agy-card[data-plugin-name]`, `.agy-card[data-pkg-id]`, `[data-subtab]`, and `[data-role="pane-<tab>"]` — all must remain intact.
2. **Live Profile Isolation:** Never mutate `~/.gemini/config` during test verification; run `npm test` and `npm run validate:registry` only.

---

## 4. Approaches Considered

### Approach A (Selected): Unified `1140px` Container + `@container` 2-Column Grids Across All Sub-Tabs + Split-Pill Card Hierarchy
- **How it works:**
  - `#store-view` sets `container: hangar-store / inline-size`. Its inner `[data-role="store-shell"]` (`.store-shell`) uses `max-width: 1140px; margin-inline: auto`.
  - Above `720px` (`780px` for `Settings`), all four sub-tabs (`Installed` sidecars & plugins, `Discover`, `Sideload`, and `Settings`) transition from 1 column to balanced 2-column grids aligned flush with `.store-header`.
  - Each `.agy-card` sets `container: hangar-card / inline-size` so card internals (compact vs full footer labels, `:port` visibility, short vs full capability tier label, Sideload form stacking, Settings toggle stacking) adapt directly to the card's own width (`~280px` in a narrow pane vs `~540px` in a wide 2-col cell).
- **Tradeoffs:** Slightly more CSS rules in `ui/components.css`, in exchange for consistent outer edges across tab switches, double catalog density on wide panes, close label-to-toggle proximity in `Settings`, and uncrushed narrow layouts down to `280px`.

### Approach B (Rejected): Single Bounded Column (`740px`) Across All Sub-Tabs
- **Tradeoffs:** Simpler CSS, but leaves wide side margins empty on maximized panes and halves visible extensions above the fold in `Installed` and `Discover`.

### Hybrid Variant (Rejected in Mockup Iteration): 2-Column Catalog (`1140px`) + Left-Aligned Bounded `Sideload`/`Settings` (`740px`)
- **Tradeoffs:** Left a lopsided 400px empty void on the right side beneath `.store-header` when switching to `Sideload` or `Settings`, and shifted content width across sub-tab switches.

---

## 5. Detailed Design

### 5.1 Shell & Store Header (`ui/styles.css`, `ui/components.css`, `ui/components/extensions-tab.js`)
- `#store-view` adds `container: hangar-store / inline-size`.
- `[data-role="store-shell"]` gets class `store-shell` (`max-width: 1140px; margin-inline: auto; width: 100%`).
- `.store-header` layout:
  - **DOM structure:**
    1. `.store-header-top`: `UI Extensions` + `[data-role="total-count"]` pill on the left.
    2. `.store-header-meta`: `[data-role="running-count"]` (compact dot + `N Running`) · `[data-role="active-ws-pill"]` (folder icon + truncating workspace name) · `[data-role="hangar-ver-pill"]` (`Hangar vX.Y.Z` / `vX.Y.Z` with full `title`).
    3. `.store-header-nav`: `<agy-toggle-group data-role="subtab-group">` (`Installed | Discover | Sideload`) + `.store-header-utils` (`[data-role="check-updates-btn"]`, `[data-role="sponsor-header-link"]`, `[data-role="settings-btn"]`).
  - **Narrow (`< 640px`):** CSS Grid (`grid-template-columns: minmax(0, 1fr) auto; grid-template-areas: "top utils" "meta meta" "tabs tabs"`) using `display: contents` on `.store-header-nav` so utility buttons (`↻ ♡ ⚙`) sit top-right on Row 1 beside `UI Extensions 9`, `.store-header-meta` forms a single compact Row 2, and `subtab-group` stretches full-width (`grid-template-columns: repeat(3, minmax(0, 1fr))`) on Row 3—zero duplicate DOM nodes required!
  - **Wide (`>= 640px`):** CSS Grid (`grid-template-columns: minmax(0, 1fr) auto; grid-template-areas: "top nav" "meta nav"`), restoring `.store-header-nav` to `display: flex; align-items: center; gap: 8px` with auto-width `subtab-group` + `.store-header-utils` on the right.

### 5.2 Installed Sidecars & Plugins (`ui/components/installed-pane.js`, `ui/components/plugin-panes.js`, `ui/components.css`)
- Both `[data-role="installed-sidecars"]` and `[data-role="plugin-list"]` use `.catalog-grid` (`display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px`, stepping up to `grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px` at `@container hangar-store (min-width: 720px)`). Remove `.hub-shell .agy-card { margin-bottom: 12px }` inside grid containers (`margin-bottom: 0`) so grid `gap` governs spacing cleanly.
- **Installed Sidecar Card (`createInstalledCard` & `reconcileInstalledPane`):**
  1. **Row 1 (`.manager-card-top`):**
     - Left (`.manager-card-heading`): `<img data-role="card-logo">` + `<span data-role="title" class="manager-card-title">` (with `title` attribute set to `sc.displayName` for hover reveal when truncated).
     - Right (`.agy-card-actions`): `fix-agent-btn`, `update-btn`, `restart-btn`, `uninstall-btn`, `proc-btn` (`<agy-switch>`). On narrow cards (`< 370px`), `fix-agent-btn` and `update-btn` keep their `16px` icon and use compact padding so they do not starve `.manager-card-title`.
  2. **Row 2 (`.manager-card-subrow` — Split Pill ↔ Meta, full `100%` card width):**
     - Left (`.manager-status-group`): `<span data-role="status-badge" class="agy-badge ...">` + `<span data-role="builtin-badge" class="agy-badge stopped hidden">Built-in</span>`.
     - Right (`[data-role="meta-sub"]`, sans-serif `tabular-nums`, `0.75rem`, muted):
       - Humanizes `sc.source` via helper (`plugin:<id>` or `sc.parentPluginId` → plugin id; `'registry'` → `'Registry'`; `'github'` → `'GitHub'`; `'local'` → `'Local'`).
       - Renders non-builtin `verLabel` + humanized source separated by `·`, plus `<span class="meta-port"><span class="meta-sep">·</span>:${sc.webPort}</span>` when `sc.webPort` is set (for `builtin` sidecars with only `webPort`, renders `<span class="meta-port">:${sc.webPort}</span>`). `.meta-port` is hidden below `370px` card width and shown (`display: inline`) at `@container hangar-card (min-width: 370px)`.
  3. **Banners (`uninstall-confirm`, `update-confirm`, `card-error`):** Full width, `flex-wrap: wrap`.
  4. **Row 3 (`[data-role="desc"]`):** `.manager-card-desc` (`0.75rem` sans-serif, `line-height: 1.48`).
  5. **Row 4 (`.ws-card-footer`, `margin-top: auto`):**
     - Left (`.manager-scope-actions`): Compact `24px`-tall (`agy-btn-xs`, `16px` icons) buttons:
       - `[data-role="global-btn"]`: `<span class="label-narrow">Global</span><span class="label-wide">All Workspaces</span>`
       - `[data-role="hibernate-btn"]`: `Auto-Sleep`
     - Right (`[data-role="globs-toggle"]`): `16px` chevron + `<span class="label-narrow">Globs</span><span class="label-wide">Auto-open globs</span>` + `[data-role="globs-count"]` kept immediately adjacent (`justify-content: flex-start`).
     - `.label-narrow` displays below `370px` card width; `.label-wide` displays at `@container hangar-card (min-width: 370px)`.
- **Installed Plugin Card (`createPluginCard` & `syncPluginCard`):**
  - Row 1 (`.manager-card-top`): `[data-role="title"]` on left ↔ `update-btn` + `uninstall-btn` on right.
  - Row 2: `[data-role="badges"]` (`.badge-group`, full width when non-empty) + `[data-role="meta"]` (sans-serif `tabular-nums` full width, preserving exact text content format `'cloudflare • v1.0.4 • 22 skills, 1 MCP server'`).

### 5.3 Discover Tab & Host-Aware Homepage Link (`ui/components/marketplace-panes.js`, `ui/core.js`, `registry.json`)
- **Host-Aware Link Helper (`ns.formatHomepageLink` in `ui/core.js`):**
  - Accepts `(rawHomepage, fallbackRepoUrl = '')`.
  - If `rawHomepage !== undefined && rawHomepage !== null && String(rawHomepage).trim() !== ''`, validates strictly `ns.sanitizeHttpsUrl(rawHomepage)` (never falling back when an explicit invalid URL such as `'javascript:alert(1)'` was supplied). Only when `rawHomepage` is absent/empty does it check `ns.sanitizeHttpsUrl(fallbackRepoUrl)`.
  - Parses hostname via `new URL(href).hostname.toLowerCase()`:
    - `github.com` or `*.github.com` → `{ href, label: 'GitHub', title: 'View on GitHub' }`
    - `gitlab.com` or `*.gitlab.com` → `{ href, label: 'GitLab', title: 'View on GitLab' }`
    - Any other host → `{ href, label: 'Website', title: 'Open project website' }`
- **`registry.json`:** Add `"homepage": "https://github.com/arthurcavallari/antigravity-context-monitor#readme"` to `context-monitor` so first-party catalog entries are consistent.
- **Discover Toolbar (`.discover-toolbar`):**
  - `[data-role="discover-search"]` inside `.agy-search-box` (`flex: 1; min-width: 0; border-radius: var(--radius-lg, 0.5rem)`).
  - Narrow (`< 580px`): `<select data-role="discover-cat-select" class="agy-select discover-cat-select" aria-label="Filter by category">` with the 5 category options (`All`, `Telemetry`, `Devops`, `Productivity`, `Security`).
  - Wide (`>= 580px`): `<agy-toggle-group class="agy-toggle-group discover-cat-pills" aria-label="Filter by category">` with the 5 `[data-cat]` buttons.
  - Clicking a `[data-cat]` button or changing `discover-cat-select` updates `activeCategory` and syncs both controls.
- **Discover Card (`createDiscoverCard` & `reconcileDiscoverList`):**
  1. **Row 1 (`.manager-card-top`):** `[data-role="pkg-title"]` (left) ↔ `[data-role="pkg-sponsor-link"]` + `[data-role="pkg-install-btn"]` (right).
  2. **Row 2 (`[data-role="pkg-meta"]` — full card width, sans-serif `tabular-nums`):**
     `✓ Author · vX.Y.Z` + optional `· from <Source Tool>` when `pkg.port` / `pkg.portedFrom` is present.
  3. **Row 3 (`[data-role="pkg-desc"]`):** `.manager-card-desc` (`pkg.tagline`).
  4. **Consent & Error Bars (`consent-bar`, `card-error`):** Full card width above footer.
  5. **Row 4 (`.discover-card-footer`, `margin-top: auto`):**
     - Left: `[data-role="pkg-tier"]` (`11px` shield + `<span class="label-narrow">${tier.shortLabel}</span><span class="label-wide">${tier.label}</span>`) + `[data-role="pkg-kind"]` (`<span class="agy-badge starting">Plugin</span>` when `isPlugin`).
     - Right: `<span data-role="pkg-license">${pkg.license}</span>` (when `pkg.license` is set) + `<a data-role="pkg-homepage" href="${link.href}" target="_blank" rel="noopener noreferrer" class="discover-ext-link" title="${link.title}"><span>${link.label}</span>${ns.iconSvg('open_in_new', 12)}</a>` (when `link` is valid).

### 5.4 Sideload Tab (`ui/components/marketplace-panes.js`, `ui/components.css`)
- `[data-role="sideload-shell"]` places `[data-role="sideload-banner"]` full-width above `.sideload-grid` (`1fr` default; `2` columns at `@container hangar-store (min-width: 720px)`).
- Each Sideload card:
  - `.manager-card-top`: `.manager-card-title` on left ↔ `.agy-badge` (`Development` / `Git Clone`) on right.
  - Description uses `.manager-card-desc` (sans-serif, with `<code>` around `sidecar.json`, `~/.gemini/hangar/packages/`, and `--ignore-scripts`).
  - `.sideload-form` (`margin-top: auto`):
    - `.ws-input` (`border-radius: var(--radius-lg, 0.5rem)`, concise placeholders `C:/path/to/my-sidecar` and `owner/repo or https://github.com/…`, preserving `aria-label`s).
    - `.sideload-actions`: On narrow cards (`< 430px`), `flex-direction: column; width: 100%` with full-width `Validate` (`agy-btn-outline`) above full-width `Link Folder` / `Install` (`agy-btn-primary`, `border-radius: var(--radius-lg, 0.5rem)`). At `@container hangar-card (min-width: 430px)`, `.sideload-form` switches to `flex-direction: row; align-items: center` with inline auto-width buttons.

### 5.5 Settings Pane (`ui/components/extensions-tab.js`, `ui/components.css`)
- `[data-role="settings-shell"]` places `[data-role="settings-banner"]` full-width above `.settings-columns` (`1fr` default; `2` equal columns with `align-items: start` at `@container hangar-store (min-width: 780px)`):
  - Column 1 (`.settings-col-stack`): `Idle Process Hibernation`, `Automatic Updates`, `Extensions Entrypoint`, `Support Hangar Development`.
  - Column 2 (`.settings-col-stack`): `Interactive Terminal` (main entrypoint row + 3 sub-rows: `Terminal Engine`, `External Workspace Terminals`, `Hangar Terminals in Antigravity`), `Side Questions` (header + 2 sub-rows: `External Side Questions`, `Hangar Side Questions in Antigravity`).
- Card internals:
  - Replace `.agy-card-meta` (monospace) with sans-serif `.settings-card-desc` (`0.75rem`, `color: var(--hub-muted)`).
  - Split parenthetical explanations out of `.manager-section-label` into `.settings-sub-title` (`0.75rem`, medium weight, `var(--hub-fg)`) + `.settings-sub-desc` (`0.75rem`, `var(--hub-muted)`), separated by hairline `border-top: 1px solid var(--hub-border)` (`.settings-subrow`).
  - `Idle Process Hibernation`: Keep `[data-role="settings-ttl-badge"]` (`10m TTL`) immediately next to the title, and place custom TTL in a compact footer row: `Custom timeout (1–240 min)` label on left ↔ `68px`-wide `[data-role="settings-ttl-input"]` + `[data-role="settings-ttl-save"]` (`Apply`) on right.
  - Responsive toggle rows (`.settings-row` & `.settings-subrow`): Below `420px` card width, stack vertically (`flex-direction: column; align-items: stretch`) with full-width equal-segment `<agy-toggle-group>`; at `@container hangar-card (min-width: 420px)`, align horizontally (`flex-direction: row; align-items: center; justify-content: space-between`) with auto-width `<agy-toggle-group>`. (`Support Hangar Development` keeps its compact `Sponsor` button right-aligned or wrapped cleanly.)

---

## 6. What Is Left to the Builder

- **Builder Calls:**
  1. Exact CSS class names for internal wrapper elements (`.manager-card-top`, `.manager-card-subrow`, `.discover-card-footer`, `.sideload-form`, `.settings-columns`, `.settings-row`, `.settings-subrow`), provided all `data-role`, `data-subtab`, `data-cat`, `data-sidecar-id`, `data-pkg-id`, `data-plugin-dir`, and test-asserted classes (`.manager-card-title`, `.manager-card-desc`, `.workspace-suggestions`, `.agy-card`) are preserved.
  2. Updating `test/ui-polling-extensions.test.mjs` where `[data-role="meta-sub"]` previously asserted `'swarm/swarm_board • :54979'` (now `':54979'` under the Split Pill ↔ Meta design that omits redundant `sidecarId` prefix) and adding assertions for `ns.formatHomepageLink`, the synced narrow category `<select>`, and responsive container classes.
  3. Whether `ui/components/extensions-tab.js` remains one file or extracts `renderSettingsPane` into a helper, provided formatting rules and `UI_SCRIPTS` / `HANGAR_REQUIRED_FILES` / `setup.mjs` parity are maintained.
