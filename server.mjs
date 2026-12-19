/** @fileoverview Thin routing entrypoint for Antigravity Hangar. */
import { SidecarApp, Response } from 'sidecar_sdk';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createAgyCssHandler,
  createAssetHandler,
  createShellClientHandler,
  createShellCssHandler,
} from 'antigravity-sidecar-kit/server';
import { registerUiRoutes } from 'antigravity-sidecar-kit';
import { exitWithLanguageServer } from 'antigravity-sidecar-kit/lifecycle';
import { registerStateSyncRoutes } from 'antigravity-sidecar-kit/state-sync';
import { UI_SCRIPTS, getActiveHangarSidecarId } from './lib/constants.mjs';
import { fetchHangarState, manageChildSidecar, serveSidecarIcon } from './lib/state-orchestrator.mjs';
import { applyHangarLayoutUpdateRequest, loadHangarConfig, reconcileChildWorkspacePermissions, updateSidecarRule } from './lib/config-store.mjs';
import { promoteTerminalSideChat, renameTerminalSideChat } from './lib/jetbox-sidechat.mjs';
import { installAsyncSidecarAgentRoutes } from './lib/ls-rpc.mjs';
import {
  inspectSidecarDirectory,
  installRemoteSidecar,
  linkLocalSidecar,
  selfUpdateHangar,
  sidecarInstallRequest,
  sidecarLinkRequest,
  uninstallSidecar,
} from './lib/package-installer.mjs';
import { installRemotePlugin, pluginRequest, previewPluginPort, uninstallPlugin } from './lib/plugin-installer.mjs';
import { inspectInstalledPluginHealth, isAuthorizedSidecarRequest } from './lib/plugin-diagnostics.mjs';
import { fetchRegistry } from './lib/registry-catalog.mjs';
import { registerTerminalRoutes } from './lib/terminal-manager.mjs';

const ROOT_DIR = realpathSync(dirname(fileURLToPath(import.meta.url)));
const UI_DIR = join(ROOT_DIR, 'ui');
const ASSETS_DIR = join(ROOT_DIR, 'assets');
const serveAsset = (rel, type, { dir = UI_DIR, cacheControl = 'no-cache' } = {}) => {
  const h = createAssetHandler(dir, rel, type, { ResponseClass: Response });
  return () => Object.assign(h(), { headers: { 'Cache-Control': cacheControl } });
};
const app = new SidecarApp();
installAsyncSidecarAgentRoutes(app);

app.page('/', serveAsset('index.html', 'text/html; charset=utf-8'));
app.page('/index.html', serveAsset('index.html', 'text/html; charset=utf-8'));
app.page('/logo.svg', serveAsset('logo.svg', 'image/svg+xml', { dir: ASSETS_DIR, cacheControl: 'private, max-age=300' }));
app.page('/compiled_tailwind.css', createAgyCssHandler({ ResponseClass: Response }));
app.page('/shell.css', createShellCssHandler({ ResponseClass: Response }));
app.page('/shell.js', createShellClientHandler({ ResponseClass: Response }));
registerUiRoutes(app, { modules: 'all', ResponseClass: Response });
app.page('/styles.css', serveAsset('styles.css', 'text/css; charset=utf-8'));
app.page('/components.css', serveAsset('components.css', 'text/css; charset=utf-8'));
for (const script of UI_SCRIPTS) {
  app.page(`/${script}`, serveAsset(script, 'text/javascript; charset=utf-8'));
}

const guardApi = (fn) => async (data, ctx) => (
  isAuthorizedSidecarRequest(data, ctx)
    ? fn(data, ctx)
    : new Response('{"ok":false,"error":"Unauthorized"}', { status: 401, contentType: 'application/json' })
);

const withMutate = (fn) => guardApi(async (data, ctx) => {
  const res = await fn(data, ctx);
  stateSync.mutate({ lastMutationTs: Date.now() });
  return res;
});

app.api('/api/state', guardApi(async (d) => fetchHangarState({
  clientWorkspaceUris: Array.isArray(d?.workspaceUris) ? d.workspaceUris : [],
  conversationId: d?.conversationId ? String(d.conversationId) : '',
})), 'POST');
app.api('/api/rules/update', withMutate((d) => updateSidecarRule(String(d?.sidecarId || ''), {
  scope: d?.scope,
  workspaces: d?.workspaces,
  restoreSavedGlobs: Boolean(d?.restoreSavedGlobs),
  autoHibernate: d?.autoHibernate,
})), 'POST');
app.api('/api/layout/update', withMutate((d, ctx) => applyHangarLayoutUpdateRequest(d || {}, ctx)), 'POST');
app.api('/api/sidecar/manage', withMutate((d) => manageChildSidecar(String(d?.sidecarId || ''), String(d?.action || ''))), 'POST');
app.api('/api/sidecar/icon', guardApi((d) => serveSidecarIcon(d?.id, { ResponseClass: Response })), 'GET');
app.api('/api/sidechat/rename', withMutate((d) => renameTerminalSideChat(d || {})), 'POST');
app.api('/api/sidechat/promote', withMutate((d) => promoteTerminalSideChat(d || {})), 'POST');
app.api('/api/store/registry', guardApi(async () => fetchRegistry()), 'POST');
app.api('/api/store/inspect', guardApi(async (d) => inspectSidecarDirectory(String(d?.folderPath || ''), { honorLocalGrants: true })), 'POST');
app.api('/api/store/link-local', guardApi(async (d) => linkLocalSidecar(sidecarLinkRequest(d))), 'POST');
app.api('/api/store/install', guardApi(async (d) => installRemoteSidecar(sidecarInstallRequest(d))), 'POST');
app.api('/api/store/uninstall', guardApi(async (d) => uninstallSidecar({ sidecarId: String(d?.sidecarId || '') })), 'POST');
app.api('/api/store/port-preview', guardApi(async (d) => previewPluginPort(pluginRequest(d))), 'POST');
app.api('/api/store/install-plugin', guardApi(async (d) => installRemotePlugin(pluginRequest(d))), 'POST');
app.api('/api/store/uninstall-plugin', guardApi(async (d) => uninstallPlugin({ pluginId: String(d?.pluginId || '') })), 'POST');
app.api('/api/plugins/diagnostics', guardApi(async () => inspectInstalledPluginHealth()), 'GET');
app.api('/api/store/self-update', guardApi(async (d) => selfUpdateHangar({
  gitRepo: d?.gitRepo ? String(d.gitRepo) : '',
  tarballUrl: d?.tarballUrl ? String(d.tarballUrl) : '',
  version: d?.version ? String(d.version) : 'latest',
  sha256: d?.sha256 ? String(d.sha256) : '',
  deferRestart: true,
  verifyRequiredFiles: true,
})), 'POST');

registerTerminalRoutes(app, {
  ResponseClass: Response,
  onMutate: () => stateSync?.mutate({ lastMutationTs: Date.now() }),
  getHideHangarTerminals: () => loadHangarConfig().layout?.hideHangarTerminals !== false,
  getHideHangarSideQuestions: () => loadHangarConfig().layout?.hideHangarSideQuestions === true,
});
const stateSync = registerStateSyncRoutes(app, {
  sidecarId: getActiveHangarSidecarId(),
  initialState: () => ({ status: 'running', lastMutationTs: 0 }),
  mcpTools: [{
    name: 'manage_sidecar',
    description: 'Enable, disable, or restart a child sidecar in Hangar.',
    inputSchema: {
      type: 'object',
      properties: { sidecarId: { type: 'string' }, action: { type: 'string' } },
      required: ['sidecarId', 'action'],
    },
    handler: ({ sidecarId, action }) => manageChildSidecar(String(sidecarId || ''), String(action || '')),
  }],
});

try { reconcileChildWorkspacePermissions(); } catch {}
fetchRegistry().catch(() => {});
setInterval(() => fetchRegistry().catch(() => {}), 30 * 60 * 1000).unref();
await app.run();
exitWithLanguageServer({ app });
