# Project Audit Invariants: Antigravity Hangar (`antigravity-sidecar-hub`)

This file is the repository-specific **Phase 3 & Phase 4 extension hook** for `adversarial-code-audit`. Enforce every rule below alongside `references/node-dom-sidecars.md`.

---

## 1. Live Hangar State, Installed Plugins & Terminal Safety Mandate (Phase 4 Gate)

1. **Live Hangar Profile, Installed Sidecars & Plugins are Strictly Read-Only During Audits:**
   - `~/.gemini/config/config.json`, `~/.gemini/config/hangar.json`, `~/.gemini/config/sidecars/`, `~/.gemini/config/plugins/`, and `~/.gemini/config/hangar/` (`packages/`, `import_manifest.json`, `runtime.json`) hold the user's live installed extensions and permissions.
   - **NEVER** run live `installSidecar`, `uninstallSidecar`, `selfUpdateHangar`, `installPlugin`, `uninstallPlugin`, `DeletePlugin`, or `ManageSidecar` against `~/.gemini/config` during an audit.
   - Phase 4 reproducers must use isolated `mkdtempSync` directories and mock RPC transports, or write exclusively to `<ArtifactDir>/scratch/`.
2. **Live Hangar Daemon (`127.0.0.1:52310`), PTYs & Sibling Repo Isolation:**
   - Do **NOT** kill the user's running Hangar daemon, close live user PTY terminals (`TerminateTerminal`), or modify sibling repositories (`antigravity-sidecar-kit`, `agy-plugin-porter`) unless explicitly instructed.

---

## 2. Recommended 3-Subagent Partition (Whole-Repository Audits `> 15` Files)

When auditing the full repository (`54` runtime and test files), partition Phase 2 & Phase 3 across **3 disjoint `research` subagents**:

1. **Subagent 1 — Language Server RPCs, Connect Streams, State Orchestrator, Hibernation & Config Store:**
   - `launch.mjs`, `server.mjs`, `setup.mjs`, `sidecar.json`, `registry.json`, `scripts/{validate-registry,repin-ports}.mjs`
   - `lib/{constants,ls-rpc,config-store,hibernation-manager,state-orchestrator,sidecar-icons}.mjs`
   - `test/{ls-rpc,config-store,hibernation-manager,registry-schema,repin-ports,sidecar-tabs-and-icons,state-sync-hangar}.test.mjs`
2. **Subagent 2 — Sidecar/Plugin Installers, Capability Tier Scanner, Porter Pipeline & Diagnostics:**
   - `lib/{package-installer,plugin-installer,plugin-diagnostics,registry-catalog,remote-source}.mjs`
   - `test/{package-installer,plugin-installer,plugin-panes-diagnostics,plugin-panes-discovery,plugin-panes-ui,registry-catalog,update-indicator}.test.mjs`
3. **Subagent 3 — Jetbox Proxy/PTY/SideChat/VCS/Audio & Frontend Iframe Deck / Terminal Emulator:**
   - `lib/{terminal-manager,terminal-uris,jetbox-proxy,jetbox-rpc-policy,jetbox-sidechat,jetbox-vcs,jetbox-audio}.mjs`
   - `ui/{index.html,styles.css,components.css,core.js,app.js}`, `ui/jetbox/*`, `ui/components/*.js`
   - `test/{terminal-manager,terminal-uris,icon-sizes,ui-polling-extensions,ui-polling-layout,ui-polling-sidechat,ui-polling-state}.test.mjs`

---

## 3. Domain-Specific Phase 3 Invariant Matrix

| Category | Invariant | Common Failure Mode | Inspection Target |
| :--- | :--- | :--- | :--- |
| **LS Stream & Event-Loop Safety** | Persistent `JetboxSubscribeToSummaries` & Async `/_sidecar/*` | Aborting `JetboxSubscribeToSummaries` on every `/api/state` poll (churning `language_server.exe` streams), writing stale pre-invalidation summaries back over `Cancel`/`SendUserCascadeMessage`, or blocking the HTTP loop on synchronous `SidecarApp` `/_sidecar/*` `execFileSync` routes. | Verify `getOrStartLiveJetboxStream` in `lib/ls-rpc.mjs` reuses an idle-bounded (`45s` `.unref()`'d) stream per LS address, guards against pre-invalidation write-back, and `installAsyncSidecarAgentRoutes` replaces sync `/_sidecar/*` handlers in `server.mjs`. |
| **Installer & Consent Security** | Capability Tier Escalation, SHA-256 Pinning & Symlink/Path Containment | Installing or auto-updating a sidecar/plugin when scanned capability tier or audit flags exceed user-accepted `acceptedTier`/`acceptedFlags`, accepting mismatched tarball SHA-256 (`TARBALL_HASH_MISMATCH`), allowing `--option` git ref injection or `../` / symlink escapes in `sidecars/` or `plugins/`, or overwriting user-owned (non-Hangar) folders. | Verify `package-installer.mjs`, `plugin-installer.mjs`, and `remote-source.mjs` validate IDs, refs, hashes, ownership receipts (`.hangar-receipt.json`), and re-audit after `lintPluginOrSidecar` autofix before linking or enabling. |
| **Built-in & Plugin Sidecar Lifecycle** | Built-in Protection, Single-Root Plugin Guard & Windows Junctions | Allowing disable/uninstall mutations on built-in sidecars (`swarm/swarm_board`), hibernating a plugin-bundled sidecar (which disables the entire parent plugin via `JetboxWriteState`), failing when `ManageSidecar(ENABLE)` returns `"project name already exists"`, or deleting real directories instead of junctions. | Verify `SH-01`, `SH-19`, `HGR-AUD-04`, and `removeLinkOrDir` invariants across `config-store.mjs`, `hibernation-manager.mjs`, `state-orchestrator.mjs`, and `plugin-installer.mjs`. |
| **Auth, Jetbox Proxy & Origin Policy** | Gateway Token, `plugin://` Origin & RPC Allowlist | Serving `/api/state`, `/api/plugins/diagnostics`, PTY streams, or Jetbox proxy routes without `isAuthorizedSidecarRequest` (`X-Sidecar-Token` + loopback/`plugin://` origin), or exposing unrestricted LS RPC methods through `jetbox-proxy.mjs`. | Verify token + origin enforcement across all HTTP/Connect proxy routes, `jetbox-rpc-policy.mjs` allowlists, and `SAFE_ID_RE` + origin validation on `hangar-navigate` `postMessage` handlers. |
| **Config & Manifest Integrity** | Atomic No-BOM Writes, Corrupt-File Refusal & Lockfile Parity | Overwriting an unparseable `hangar.json` with blank defaults (destroying user rules), writing UTF-8 BOMs, leaving `server.mjs > 130` lines, or drifting versions across `package.json`, `registry.json`, and `package-lock.json`. | Verify `server.mjs <= 130` lines, readable multi-line JS/CSS formatting (`test/state-sync-hangar.test.mjs`), `HANGAR_REQUIRED_FILES` completeness, and `node scripts/validate-registry.mjs` parity. |
