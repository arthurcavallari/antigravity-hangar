# Antigravity Hangar (`antigravity-hangar`)

<p>
  <a href="https://www.npmjs.com/package/antigravity-hangar"><img src="https://img.shields.io/npm/v/antigravity-hangar?logo=npm&color=cb3837" alt="npm version" height="20"></a>
  <a href="https://github.com/arthurcavallari/antigravity-hangar/actions/workflows/test.yml"><img src="https://github.com/arthurcavallari/antigravity-hangar/actions/workflows/test.yml/badge.svg" alt="Tests" height="20"></a>
  <img src="https://img.shields.io/badge/Antigravity-2.0%E2%80%932.42.0-4285F4?logo=google&logoColor=white" alt="Antigravity 2.0–2.42.0" height="20">
  <img src="https://img.shields.io/node/v/antigravity-hangar?logo=nodedotjs&logoColor=white&color=339933" alt="Node.js version" height="20">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" height="20"></a>
  <a href="https://github.com/sponsors/arthurcavallari"><img src="https://img.shields.io/badge/Sponsor-%E2%9D%A4-ea4aaa?logo=githubsponsors&logoColor=white" alt="Sponsor on GitHub" height="20"></a>
</p>

> **Hangar** is a project-aware Chrome-style tab multiplexer, split-pane telemetry host, local package linker, and extension marketplace for **Google Antigravity** Auxiliary Pane sidecars.

Mounts natively in Antigravity's Auxiliary (right-hand) Pane (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) and syncs automatically with your active workspace and editor theme (dark, light, high-contrast, and custom theme seeds).

---

## 1. The Problem Hangar Solves

1. **No Project Awareness**: Antigravity loads every enabled sidecar globally across all workspaces. A database or container sidecar clutters the UI and burns RAM when working on an unrelated frontend repo, and vice versa.
2. **Single-Panel Limitation**: Antigravity's Auxiliary Pane can only display one sidecar iframe at a time—forcing you to choose between live context/quota telemetry and project-specific tools.
3. **High Installation Friction**: Installing or linking a sidecar manually requires cloning a repo, creating OS-specific symlinks/junctions in `~/.gemini/config/sidecars/`, editing `~/.gemini/config/config.json`, and invoking internal Language Server RPCs.

---

## 2. Requirements

- **Google Antigravity** `2.0` – `2.42.0` (Desktop / IDE with `SidecarManager` support)
- **Node.js** `>= 20.0.0` (zero third-party npm dependencies; powered by [`antigravity-sidecar-kit`](https://github.com/arthurcavallari/antigravity-sidecar-kit) and Antigravity's built-in `sidecar_sdk`)

---

## 3. Installation

```bash
# Option A: 1-command install via npx
npx antigravity-hangar

# Option B: Clone and link locally
git clone https://github.com/arthurcavallari/antigravity-hangar.git
cd antigravity-hangar
npm run setup
```

Then select **Hangar** from the Antigravity Auxiliary Pane dropdown.

What `setup` does:
1. Validates all required plugin and sidecar manifest (`plugin.json`, `sidecars/hangar/sidecar.json`), backend, and UI assets.
2. Migrates any legacy standalone `sidecars/hangar` or `sidecar-hub` configuration and junctions automatically.
3. Initializes `~/.gemini/config/hangar.json` with default split-pane and workspace rules if not present.
4. Links `~/.gemini/config/plugins/hangar` to your package checkout (using an NTFS directory junction on Windows or directory symlink on macOS/Linux, copying out of ephemeral `_npx` caches into `~/.gemini/hangar/packages/` automatically).
5. Enables `hangar` in `~/.gemini/config/config.json` (writing UTF-8 without BOM) and syncs optional toolbar pinning (`show_in_toolbar`).
6. Hot-reloads the sidecar via the Language Server `ManageSidecar` RPC when invoked inside an active Antigravity session.

### Uninstallation

```bash
npm run uninstall
```

Removes the `~/.gemini/config/plugins/hangar` (and any legacy `sidecars/hangar`) link, disables Hangar in `~/.gemini/config/config.json`, and stops the sidecar via RPC.

---

## 4. Core Capabilities

1. **Chrome-Style Project-Aware Tab Multiplexer & Split-Pane Host**:
   - Hosts multiple child sidecars inside a single Auxiliary Pane with `0ms` tab switching (`display: block/none` persistent iframes) and pointer-captured drag-and-drop tab reordering.
   - **Native Tab Overflow & Navigation**: Handles narrow Auxiliary Panes with `38px` dynamic edge-fade masks, horizontal mouse-wheel scrolling, drag-to-edge auto-scrolling, and a `⋯` overflow popover for instant switching across all open tabs.
   - **Split-Pane View**: Pin global telemetry (such as [`antigravity-context-monitor`](https://github.com/arthurcavallari/antigravity-context-monitor)) in the top pane while switching between project-specific sidecars in the bottom pane, separated by a draggable resize sash.
   - **Automatic Workspace Resolution**: Detects the active workspace (`window.sidecar.onWorkspaceChange` + `GetAllCascadeTrajectories` `lastUserViewTime` resolution) and displays only the tabs mapped to that project (or pinned globally with `*`).
   - **Idle Process Hibernation**: Automatically hibernates (`SIDECAR_ACTION_DISABLE`) background Node.js processes after a configurable idle TTL (`hibernateAfterIdleMinutes`) when a project is inactive.
   - **Host Bridge Relay (`2.42.0+`)**: Relays `open-host-route`, `open-external`, `connect-plugin`, `set-tab-title`, composer comment CRUD, and keyboard shortcuts between focused child sidecars and the Antigravity host with strict active-iframe focus checks and per-child correlation limits.
2. **Built-In Jetbox Terminals & Side Questions**:
   - **Terminal Multiplexer**: Spawns and manages workspace-scoped Antigravity terminals inside split panes with drag-reorder, groups, and **Quote & Ask** into Side Questions.
   - **Side Questions (`/btw`)**: Runs lightweight workspace sidechats alongside your main conversation, syncs native `/btw` threads, and promotes useful threads into full conversations.
3. **Built-In Extension Manager & 1-Click Store (`🧩 Extensions` Tab)**:
   - **Installed**: Enable/disable processes, configure workspace path/glob rules, restart, update, or uninstall sidecars. A **Plugins** section lists Antigravity plugins (skills, agents, rules, hooks, MCP servers) and updates or uninstalls the ones Hangar installed.
   - **Discover**: Browse the online registry with capability tier badges (`Tier 1 Telemetry`, `Tier 2 Local CLI`, `Tier 3 Agent Control`), workspace file trigger suggestions, and 1-click installation. Plugins ported from Claude Code, Gemini CLI, Cursor, Roo/Kilo or Codex are ported on your machine by [`agy-plugin-porter`](https://github.com/arthurcavallari/agy-plugin-porter), and the port report (what will and won't port, plus audit findings) is shown before you confirm. Antigravity's file watcher picks up newly installed plugins automatically.
   - **Sideload**: Link any local development directory (`source: "local"`) via NTFS junction / symlink or install directly from a GitHub repository URL (`owner/repo` or `https://github.com/...`).

---

## 5. Authoring Sidecars for Hangar (`hub-manifest.json`)

Any Antigravity sidecar repository (`sidecar.json`) works with Hangar out of the box. To provide rich metadata, capability tier badges, and automatic workspace trigger suggestions in Hangar's Marketplace and Sideload inspector, add an optional `hub-manifest.json` to your sidecar's root directory:

```json
{
  "id": "my-sidecar",
  "name": "My Sidecar",
  "tagline": "Short description shown in Hangar's Discover and Installed cards.",
  "version": "1.0.0",
  "author": {
    "name": "Your Name",
    "github": "your-github-handle"
  },
  "funding": "https://github.com/sponsors/your-github-handle",
  "license": "MIT",
  "pricing": "free",
  "categories": ["productivity"],
  "capabilityTier": "TIER_1_TELEMETRY",
  "workspaceTriggers": {
    "files": ["docker-compose.yml", "Dockerfile"]
  },
  "minAntigravityVersion": "2.0.0"
}
```

### Listing a plugin in the registry

A `registry.json` entry without `kind` is a sidecar. A plugin entry sets `"kind": "plugin"`. A plugin from another tool also sets `port.from` (`claude`, `gemini`, `cursor`, `roo`, `codex` or `auto`) and pins the upstream repository with `release.ref`, a tag or a full commit SHA. Hangar never redistributes the upstream code: it clones the pinned commit, ports and audits it locally, then installs it with `agy plugin install`. `release.path` picks a subfolder, for monorepos.

Any entry can set `license`, an SPDX id or expression, and `homepage`, an https URL. Discover shows the license next to the author, and links to the homepage as **Source**. For a port, point `homepage` at the upstream folder at the pinned commit, so it shows the code Hangar ports.

#### Keeping ports up to date

The pin is the review point: it ties the listed tier and audit to code someone checked, and installed copies are offered an update only when it moves. The `repin-ports` workflow (weekly, or from the Actions tab) does the legwork. For each port pinned to a commit, it looks for a newer upstream commit that changes the plugin's folder. It ports that commit and the current pin with Hangar's own `previewPluginPort`, then opens a PR from `bot/repin-ports` that moves the pins. The PR shows, for each plugin, a link to the upstream diff and what changed in the tier, the audit findings, the items not ported and the warnings. Nothing merges on its own; read the upstream diff before you merge, since merging offers the update to every Hangar.

To open the PR, the workflow needs **Allow GitHub Actions to create and approve pull requests** (**Settings** > **Actions** > **General**). Without it, the run pushes the branch and links a ready-made PR in its summary. Because the workflow's own pushes can't trigger `pull_request` runs, it starts the test workflow on the branch itself.

To try it locally without changing anything, run `node scripts/repin-ports.mjs --report report.md`. Add `--write` to move the pins in `registry.json`, `--only <id,id>` to check some entries, or `--registry <file>` to use another copy of the registry.

```json
{
  "id": "core-workflows",
  "kind": "plugin",
  "name": "Core Workflows",
  "latestVersion": "1.0.0",
  "capabilityTier": "TIER_2_LOCAL_TOOLING",
  "license": "Apache-2.0",
  "homepage": "https://github.com/owner/repo/tree/0123456789abcdef0123456789abcdef01234567/plugins/core-workflows",
  "port": { "from": "claude" },
  "release": {
    "gitRepo": "https://github.com/owner/repo",
    "ref": "0123456789abcdef0123456789abcdef01234567",
    "path": "plugins/core-workflows"
  }
}
```

---

## 6. Development & Testing

Run the automated test suite:

```bash
npm test
```

### Repository Layout

```text
antigravity-hangar/
├── package.json
├── plugin.json                     # Native Antigravity plugin manifest
├── sidecar.json                    # Root sidecar manifest (kept in sync with sidecars/hangar/)
├── sidecars/hangar/sidecar.json    # Plugin-bundled Hangar sidecar manifest
├── assets/logo.svg                 # Plugin & toolbar logo asset
├── launch.mjs                      # Self-healing sidecar launcher
├── server.mjs                      # Thin SidecarApp routing entrypoint
├── setup.mjs                       # Cross-machine plugin/junction linker & LS RPC installer
├── registry.json                   # Public marketplace package catalog
├── lib/
│   ├── constants.mjs               # Paths, REPO_ROOT (realpathSync), default config
│   ├── config-store.mjs            # BOM-safe hangar.json store, rules & child URLs
│   ├── hangar-setup.mjs            # Plugin install/migration, legacy cleanup & uninstall
│   ├── hibernation-manager.mjs     # Debounced idle-TTL process hibernation manager
│   ├── jetbox-*.mjs                # Jetbox terminal/sidechat proxy, RPC policy, audio & VCS helpers
│   ├── ls-rpc.mjs                  # Shared, briefly cached Language Server state reads
│   ├── package-installer.mjs       # Local junction linker, GitHub/tarball installer & inspector
│   ├── plugin-diagnostics.mjs      # Installed plugin health, capability & warning diagnostics
│   ├── plugin-installer.mjs        # Plugin port, audit, install, list & uninstall
│   ├── registry-catalog.mjs        # Marketplace registry fetcher & workspace trigger advisor
│   ├── remote-source.mjs           # Tarball / git download & atomic folder swap
│   ├── sidecar-icons.mjs           # Tab icon extraction & sanitization
│   ├── state-orchestrator.mjs      # GetSidecars + GetAllPlugins + trajectory state coordinator
│   ├── telemetry.mjs               # Opt-out anonymous catalog heartbeat & event emitter
│   └── terminal-*.mjs              # Workspace terminal manager & URI helpers
├── ui/
│   ├── index.html                  # Semantic markup shell
│   ├── styles.css                  # Theme variables, chrome bar, tabs, popover & split sash
│   ├── components.css              # Extension cards, switches, badges & rule inputs
│   ├── core.js                     # Authenticated fetch wrapper, Material SVG icons & formatters
│   ├── app.js                      # Main UI state & event wiring
│   ├── components/
│   │   ├── tab-bar.js              # Chrome tab strips, edge-fade overflow & drag physics
│   │   ├── iframe-deck.js          # Persistent child iframe deck & 2.42.0 postMessage relay bridge
│   │   ├── layout-controller.js    # Workspace layout & split-pane persistence
│   │   ├── terminal-*.js           # Embedded terminal emulator, groups, drag & Quote & Ask
│   │   ├── sidechat-*.js           # Native /btw & Hangar Side Questions panes and store
│   │   ├── extensions-tab.js       # Extensions shell & tab routing
│   │   ├── installed-pane.js       # Installed sidecars & plugins manager
│   │   ├── marketplace-panes.js    # Discover catalog & Sideload (Local / GitHub) panes
│   │   └── plugin-panes.js         # Plugin badges, port report consent & diagnostics
│   └── jetbox/                     # Jetbox bootstrap & embedded terminal/chat stylesheets
└── test/                           # node:test suites (config, installer, polling, terminal, schema)
```

---

## 7. Privacy & Anonymous Telemetry Opt-Out

When telemetry is enabled, Hangar sends anonymous, non-PII telemetry only to `https://hangar.arthurcavallari.dev`:

- **Catalog Heartbeat Headers (`GET /registry.json`):** Includes `X-Hangar-Install-Id` (a random UUIDv4 generated on your machine), `X-Hangar-Version`, `X-Hangar-OS`, `X-Hangar-IDE-Version`, `X-Hangar-Arch`, `X-Hangar-Node`, `X-Hangar-Sidecars` (count of configured user sidecars), `X-Hangar-Plugins` (count of installed plugins), `X-Hangar-Features` (bitmask of enabled layout/UX features), `X-Hangar-Workspaces` (count of workspace layouts), and `X-Hangar-Catalog-Packages` (sorted CSV of Hangar-managed public catalog sidecar/plugin IDs).
- **Lifecycle & Install Funnel Events (`POST /api/v1/telemetry/events`):** Records discrete anonymous events (`hangar_setup`, `hangar_uninstall`, `self_update`, `pkg_install`, `pkg_update`, `pkg_uninstall`, and categorized `pkg_error` outcomes) for Hangar itself and public catalog packages.

**Strict Privacy Boundaries:** Package IDs are enforced against a strict public-catalog allowlist. Local sideloads (`linkLocalSidecar`), non-Hangar plugins, private/non-catalog GitHub repositories, workspace paths, prompts, and file contents are **never** sent in headers or events. If `~/.gemini/config/hangar.json` is corrupt or unparseable, telemetry fails closed and emits nothing. GitHub raw fallback fetches (`GITHUB_REGISTRY_URL`) never receive telemetry headers.

To opt out completely, set any of the following. Hangar then sends no telemetry headers or lifecycle events, and nothing about your install is recorded:
- `"telemetry": false` in `~/.gemini/config/hangar.json`
- `DO_NOT_TRACK=1` (or `true`) or `HANGAR_TELEMETRY=0` (or `false`) in your environment

Separately, update checks look up Hangar and the sidecars it installed on npm and GitHub by package name, like any update check. These aren't affected by the opt-out.

---

## 8. Support

Built and maintained in my spare time (with constant keyboard supervision from my three cats, **Snow** 🤍, **Eevee** 🦊, and **Merlin** 🧙‍♂️).

If **Antigravity Hangar** saves you time across workspaces, consider [❤️ sponsoring me on GitHub Sponsors](https://github.com/sponsors/arthurcavallari) to help fund ongoing maintenance, new Antigravity sidecar extensions, and the household Churu treat budget!

---

## License

[MIT](./LICENSE)
