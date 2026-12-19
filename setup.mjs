#!/usr/bin/env node
/**
 * @fileoverview Cross-machine setup, legacy sidecar-hub migration, and Language Server
 * registration script for Antigravity Hangar, backed by antigravity-sidecar-kit/setup.
 */

import { cpSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readJsonSafe, writeJsonNoBom } from 'antigravity-sidecar-kit/config';
import { manageSidecar } from 'antigravity-sidecar-kit/rpc';
import { removeLinkOrDir, runSidecarSetup } from 'antigravity-sidecar-kit/setup';
import {
  CONFIG_JSON_PATH,
  GLOBAL_SIDECARS_DIR,
  HANGAR_CONFIG_PATH,
  HANGAR_DATA_DIR,
  HANGAR_REQUIRED_FILES,
  HANGAR_VERSION,
  LEGACY_HUB_CONFIG_PATH,
  LEGACY_HUB_DATA_DIR,
  LEGACY_SIDECAR_ID,
  REPO_ROOT,
  SIDECAR_ID,
} from './lib/constants.mjs';
import { loadHangarConfig, syncHangarToolbarPin } from './lib/config-store.mjs';
import { reportCliLifecycleEvent } from './lib/telemetry.mjs';

const LEGACY_JUNCTION_PATH = join(GLOBAL_SIDECARS_DIR, LEGACY_SIDECAR_ID);

async function migrateLegacySidecarHub() {
  if (!existsSync(HANGAR_CONFIG_PATH) && existsSync(LEGACY_HUB_CONFIG_PATH)) {
    const migrated = loadHangarConfig(LEGACY_HUB_CONFIG_PATH);
    writeJsonNoBom(HANGAR_CONFIG_PATH, migrated);
    removeLinkOrDir(LEGACY_HUB_CONFIG_PATH);
    console.log(`[${SIDECAR_ID}] Migrated ${LEGACY_HUB_CONFIG_PATH} -> ${HANGAR_CONFIG_PATH}`);
  } else if (existsSync(HANGAR_CONFIG_PATH) && existsSync(LEGACY_HUB_CONFIG_PATH)) {
    removeLinkOrDir(LEGACY_HUB_CONFIG_PATH);
  }

  if (!existsSync(HANGAR_DATA_DIR) && existsSync(LEGACY_HUB_DATA_DIR)) {
    cpSync(LEGACY_HUB_DATA_DIR, HANGAR_DATA_DIR, { recursive: true });
    removeLinkOrDir(LEGACY_HUB_DATA_DIR);
    console.log(`[${SIDECAR_ID}] Migrated ${LEGACY_HUB_DATA_DIR} -> ${HANGAR_DATA_DIR}`);
  }

  if (existsSync(LEGACY_JUNCTION_PATH)) {
    await manageSidecar(LEGACY_SIDECAR_ID, 'SIDECAR_ACTION_DISABLE', { sidecarId: SIDECAR_ID }).catch(() => {});
    removeLinkOrDir(LEGACY_JUNCTION_PATH);
    console.log(`[${SIDECAR_ID}] Removed legacy junction ${LEGACY_JUNCTION_PATH}`);
  }

  if (existsSync(CONFIG_JSON_PATH)) {
    const cfg = readJsonSafe(CONFIG_JSON_PATH, {});
    if (cfg.sidecars && typeof cfg.sidecars === 'object') {
      const legacyEntry = cfg.sidecars[LEGACY_SIDECAR_ID];
      if (legacyEntry) {
        cfg.sidecars[SIDECAR_ID] = {
          ...legacyEntry,
          ...(cfg.sidecars[SIDECAR_ID] || {}),
          enabled: true,
        };
        delete cfg.sidecars[LEGACY_SIDECAR_ID];
        writeJsonNoBom(CONFIG_JSON_PATH, cfg);
        console.log(
          `[${SIDECAR_ID}] Migrated config.json sidecars.${LEGACY_SIDECAR_ID} -> sidecars.${SIDECAR_ID}`
        );
      }
    }
  }
}

// Sync local sibling antigravity-sidecar-kit checkout when present, and bundle agy-plugin-porter for npx installs.
function syncLocalSidecarKit() {
  if (process.env.ANTIGRAVITY_DEV_SYNC_KIT !== '1') return;
  const siblingKitLib = join(REPO_ROOT, '..', 'antigravity-sidecar-kit', 'lib');
  const localKitLib = join(REPO_ROOT, 'node_modules', 'antigravity-sidecar-kit', 'lib');
  if (existsSync(siblingKitLib) && existsSync(join(REPO_ROOT, 'node_modules', 'antigravity-sidecar-kit'))) {
    cpSync(siblingKitLib, localKitLib, { recursive: true });
    console.log(`[${SIDECAR_ID}] Synced sibling antigravity-sidecar-kit/lib -> ${localKitLib}`);
  }
}

function bundlePluginPorter(linkedTo) {
  const target = join(linkedTo || '', 'node_modules', 'agy-plugin-porter');
  if (!linkedTo || linkedTo === REPO_ROOT || existsSync(join(target, 'package.json'))) return;
  try {
    cpSync(dirname(createRequire(import.meta.url).resolve('agy-plugin-porter/package.json')), target, { recursive: true });
    console.log(`[${SIDECAR_ID}] Bundled agy-plugin-porter into ${target}`);
  } catch (err) {
    console.warn(`[${SIDECAR_ID}] Couldn't bundle agy-plugin-porter, so plugin installs won't work: ${err.message}`);
  }
}

runSidecarSetup({
  sidecarId: SIDECAR_ID,
  repoRoot: REPO_ROOT,
  version: HANGAR_VERSION,
  requiredFiles: [
    'package.json',
    'plugin.json',
    'assets/logo.svg',
    'sidecar.json',
    'sidecars/hangar/sidecar.json',
    'registry.json',
    'launch.mjs',
    'server.mjs',
    'lib/constants.mjs',
    'lib/config-store.mjs',
    'lib/hibernation-manager.mjs',
    'lib/jetbox-audio.mjs',
    'lib/jetbox-proxy.mjs',
    'lib/jetbox-rpc-policy.mjs',
    'lib/jetbox-sidechat.mjs',
    'lib/jetbox-vcs.mjs',
    'lib/ls-rpc.mjs',
    'lib/package-installer.mjs',
    'lib/plugin-diagnostics.mjs',
    'lib/plugin-installer.mjs',
    'lib/registry-catalog.mjs',
    'lib/remote-source.mjs',
    'lib/sidecar-icons.mjs',
    'lib/state-orchestrator.mjs',
    'lib/telemetry.mjs',
    'lib/terminal-manager.mjs',
    'lib/terminal-uris.mjs',
    'ui/index.html',
    'ui/styles.css',
    'ui/components.css',
    'ui/core.js',
    'ui/app.js',
    'ui/jetbox/jetbox-shared.css',
    'ui/jetbox/jetbox-chat.css',
    'ui/jetbox/jetbox-terminal.css',
    'ui/jetbox/jetbox-bootstrap.js',
    'ui/components/tab-bar.js',
    'ui/components/marketplace-panes.js',
    'ui/components/plugin-panes.js',
    'ui/components/installed-pane.js',
    'ui/components/extensions-tab.js',
    'ui/components/iframe-deck.js',
    'ui/components/terminal-emulator.js',
    'ui/components/sidechat-store.js',
    'ui/components/sidechat-strip.js',
    'ui/components/sidechat-pane.js',
    'ui/components/terminal-quote.js',
    'ui/components/terminal-groups.js',
    'ui/components/terminal-drag.js',
    'ui/components/terminal-pane.js',
    'ui/components/terminal-tab.js',
    'ui/components/layout-controller.js',
  ],
  onBeforeSetup: async () => {
    syncLocalSidecarKit();
    await migrateLegacySidecarHub();
    if (!existsSync(HANGAR_CONFIG_PATH)) {
      loadHangarConfig(HANGAR_CONFIG_PATH);
      console.log(`[${SIDECAR_ID}] Initialized default ${HANGAR_CONFIG_PATH}`);
    }
  },
  onBeforeLink: ({ targetSourceDir }) => {
    syncHangarToolbarPin(
      join(targetSourceDir, 'sidecar.json'),
      loadHangarConfig(HANGAR_CONFIG_PATH).layout?.pinToToolbar === true
    );
  },
  onUninstall: async ({ configJsonPath, removeLinkOrDir: rm }) => {
    await reportCliLifecycleEvent('hangar_uninstall');
    rm(LEGACY_JUNCTION_PATH);
    if (existsSync(configJsonPath)) {
      const cfg = readJsonSafe(configJsonPath, {});
      if (cfg.sidecars && typeof cfg.sidecars === 'object' && cfg.sidecars[LEGACY_SIDECAR_ID]) {
        delete cfg.sidecars[LEGACY_SIDECAR_ID];
        writeJsonNoBom(configJsonPath, cfg);
      }
    }
  },
}).then(async (res) => {
  bundlePluginPorter(res?.linkedTo);
  if (!process.argv.includes('--uninstall')) {
    await reportCliLifecycleEvent('hangar_setup');
  }
}).catch((err) => {
  console.error(`[${SIDECAR_ID}] Setup failed: ${err.message}`);
  process.exit(1);
});
