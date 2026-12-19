#!/usr/bin/env node
/**
 * @fileoverview Cross-machine setup, legacy standalone/sidecar-hub migration, and
 * Language Server plugin registration CLI for Antigravity Hangar.
 */

import { SIDECAR_ID } from './lib/constants.mjs';
import { runHangarPluginSetup } from './lib/hangar-setup.mjs';

runHangarPluginSetup({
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
    'lib/hangar-setup.mjs',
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
}).catch((err) => {
  console.error(`[${SIDECAR_ID}] Setup failed: ${err.message}`);
  process.exit(1);
});
