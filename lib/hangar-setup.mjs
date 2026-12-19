/**
 * @fileoverview Plugin-first setup, legacy standalone/sidecar-hub migration, and uninstall
 * engine for Antigravity Hangar.
 */

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  configureRepoGitHooks,
  createSidecarLink,
  isRealDirectory,
  removeLinkOrDir,
  resolvePermanentLinkSource,
} from 'antigravity-sidecar-kit/setup';
import {
  callLsRpc,
  getLsConfig,
  killSidecarProcessByPortOrPid,
} from 'antigravity-sidecar-kit/rpc';
import {
  CONFIG_JSON_PATH,
  GLOBAL_PLUGINS_DIR,
  GLOBAL_SIDECARS_DIR,
  HANGAR_CONFIG_PATH,
  HANGAR_DATA_DIR,
  HANGAR_PACKAGES_DIR,
  HANGAR_REQUIRED_FILES,
  HANGAR_VERSION,
  LEGACY_HUB_CONFIG_PATH,
  LEGACY_HUB_DATA_DIR,
  LEGACY_SIDECAR_ID,
  PLUGIN_ID,
  PLUGIN_SIDECAR_ID,
  REPO_ROOT,
  SIDECAR_ID,
} from './constants.mjs';
import {
  loadHangarConfig,
  readJsonSafe,
  syncHangarViewFlags,
  writeJsonNoBom,
} from './config-store.mjs';
import { reportCliLifecycleEvent } from './telemetry.mjs';

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function pathExistsOrLink(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function tryRealpath(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    return '';
  }
}

function readConfigStrict(configJsonPath) {
  try {
    const parsed = readJsonSafe(configJsonPath, {}, { strict: true });
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function updateAgyPluginConfig(
  pluginId,
  enabled,
  configJsonPath = CONFIG_JSON_PATH,
  { createIfMissing = false } = {}
) {
  if (!pluginId || !configJsonPath) return false;
  const fileExists = existsSync(configJsonPath);
  if (enabled === null) {
    if (!fileExists) return false;
    const cfg = readConfigStrict(configJsonPath);
    if (!cfg || !isPlainObject(cfg.plugins)) return false;
    if (!Object.prototype.hasOwnProperty.call(cfg.plugins, pluginId)) return false;
    delete cfg.plugins[pluginId];
    writeJsonNoBom(configJsonPath, cfg);
    return true;
  }
  if (typeof enabled !== 'boolean') return false;
  if (!fileExists && !createIfMissing) return false;

  const cfg = fileExists ? readConfigStrict(configJsonPath) : {};
  if (!cfg) return false;
  if (!isPlainObject(cfg.plugins)) {
    cfg.plugins = {};
  }
  const existing = isPlainObject(cfg.plugins[pluginId]) ? cfg.plugins[pluginId] : {};
  cfg.plugins[pluginId] = {
    ...existing,
    enabled: Boolean(enabled),
  };
  writeJsonNoBom(configJsonPath, cfg);
  return true;
}

export function removeAgySidecarEntry(sidecarIds, configJsonPath = CONFIG_JSON_PATH) {
  const ids = Array.isArray(sidecarIds) ? sidecarIds : sidecarIds ? [sidecarIds] : [];
  if (ids.length === 0 || !configJsonPath || !existsSync(configJsonPath)) return false;
  const cfg = readConfigStrict(configJsonPath);
  if (!cfg || !isPlainObject(cfg.sidecars)) return false;
  let changed = false;
  for (const id of ids) {
    if (id && Object.prototype.hasOwnProperty.call(cfg.sidecars, id)) {
      delete cfg.sidecars[id];
      changed = true;
    }
  }
  if (!changed) return false;
  writeJsonNoBom(configJsonPath, cfg);
  return true;
}

function assertPluginLinkSafe(linkPath, sourceRealPath, force, { willCopy = false } = {}) {
  if (force || !isRealDirectory(linkPath)) return;
  if (!willCopy && tryRealpath(linkPath) === sourceRealPath) return;
  const err = new Error(
    `Refusing to replace ${linkPath}: it is a real directory (an in-place checkout?), not a link. Run setup from inside that directory, move it away, or re-run with --force to replace it.`
  );
  err.code = 'EINPLACECHECKOUT';
  throw err;
}

function removeLegacyLinkIfSafe(linkPath, { resolvedRepoRoot, force = false, log, warn } = {}) {
  if (!pathExistsOrLink(linkPath)) return false;
  if (isRealDirectory(linkPath)) {
    if (tryRealpath(linkPath) === resolvedRepoRoot) {
      log?.(`[${SIDECAR_ID}] Preserving in-place repository directory at ${linkPath}.`);
      return false;
    }
    if (!force) {
      warn?.(
        `[${SIDECAR_ID}] Not removing legacy directory ${linkPath}: it is a real directory, not a link. Move or delete it manually (or re-run with --force).`
      );
      return false;
    }
  }
  const removed = removeLinkOrDir(linkPath);
  if (removed) {
    log?.(`[${SIDECAR_ID}] Removed legacy link ${linkPath}`);
  }
  return removed;
}

// Sync local sibling antigravity-sidecar-kit checkout when present.
function syncLocalSidecarKit(repoRoot, log = console.log) {
  if (process.env.ANTIGRAVITY_DEV_SYNC_KIT !== '1') return;
  const siblingKitLib = join(repoRoot, '..', 'antigravity-sidecar-kit', 'lib');
  const localKitLib = join(repoRoot, 'node_modules', 'antigravity-sidecar-kit', 'lib');
  if (existsSync(siblingKitLib) && existsSync(join(repoRoot, 'node_modules', 'antigravity-sidecar-kit'))) {
    cpSync(siblingKitLib, localKitLib, { recursive: true });
    log(`[${SIDECAR_ID}] Synced sibling antigravity-sidecar-kit/lib -> ${localKitLib}`);
  }
}

// Bundle agy-plugin-porter into snapshot copies so npx/copy installs stay self-contained.
function bundlePluginPorter(linkedTo, resolvedRepoRoot, { log = console.log, warn = console.warn } = {}) {
  const target = join(linkedTo || '', 'node_modules', 'agy-plugin-porter');
  if (!linkedTo || linkedTo === resolvedRepoRoot || existsSync(join(target, 'package.json'))) return;
  try {
    cpSync(
      dirname(createRequire(import.meta.url).resolve('agy-plugin-porter/package.json')),
      target,
      { recursive: true }
    );
    log(`[${SIDECAR_ID}] Bundled agy-plugin-porter into ${target}`);
  } catch (err) {
    warn(`[${SIDECAR_ID}] Couldn't bundle agy-plugin-porter, so plugin installs won't work: ${err.message}`);
  }
}

function migrateLegacyHubFiles({
  hangarConfigPath,
  hangarDataDir,
  legacyHubConfigPath,
  legacyHubDataDir,
  log,
}) {
  if (!existsSync(hangarConfigPath) && existsSync(legacyHubConfigPath)) {
    const migrated = loadHangarConfig(legacyHubConfigPath);
    writeJsonNoBom(hangarConfigPath, migrated);
    removeLinkOrDir(legacyHubConfigPath);
    log(`[${SIDECAR_ID}] Migrated ${legacyHubConfigPath} -> ${hangarConfigPath}`);
  } else if (existsSync(hangarConfigPath) && existsSync(legacyHubConfigPath)) {
    removeLinkOrDir(legacyHubConfigPath);
  }

  if (!existsSync(hangarDataDir) && existsSync(legacyHubDataDir)) {
    cpSync(legacyHubDataDir, hangarDataDir, { recursive: true });
    removeLinkOrDir(legacyHubDataDir);
    log(`[${SIDECAR_ID}] Migrated ${legacyHubDataDir} -> ${hangarDataDir}`);
  }
}

function pruneHangarPackages(packagesDir, resolvedRepoRoot) {
  if (!existsSync(packagesDir)) return;
  for (const entry of readdirSync(packagesDir)) {
    if (!entry.startsWith(`${SIDECAR_ID}@`)) continue;
    const entryPath = join(packagesDir, entry);
    if (tryRealpath(entryPath) === resolvedRepoRoot) continue;
    removeLinkOrDir(entryPath);
  }
}

export async function runHangarPluginSetup({
  repoRoot = REPO_ROOT,
  version = HANGAR_VERSION,
  requiredFiles = [...HANGAR_REQUIRED_FILES],
  args = process.argv.slice(2),
  globalPluginsDir = GLOBAL_PLUGINS_DIR,
  globalSidecarsDir = GLOBAL_SIDECARS_DIR,
  configJsonPath = CONFIG_JSON_PATH,
  hangarConfigPath = HANGAR_CONFIG_PATH,
  hangarDataDir = HANGAR_DATA_DIR,
  legacyHubConfigPath = LEGACY_HUB_CONFIG_PATH,
  legacyHubDataDir = LEGACY_HUB_DATA_DIR,
  packagesDir = HANGAR_PACKAGES_DIR,
  rpcFn = null,
  execFn = execFileSync,
  telemetryFn = reportCliLifecycleEvent,
  killProcessFn = killSidecarProcessByPortOrPid,
  log = console.log,
  warn = console.warn,
} = {}) {
  if (Number.parseInt(process.versions.node.split('.')[0], 10) < 20) {
    throw new Error(
      `Node.js >= 20.0.0 is required (current: ${process.version}). Switch Node versions (e.g. "nvm use 22") and try again.`
    );
  }

  const argList = Array.isArray(args) ? args : [];
  const cliArgs = new Set(argList);
  const isUninstall = cliArgs.has('--uninstall');
  const force = cliArgs.has('--force');
  let useCopy = false;
  for (const arg of argList) {
    if (arg === '--copy') useCopy = true;
    else if (arg === '--link') useCopy = false;
  }

  const resolvedRepoRoot = realpathSync(resolve(repoRoot));
  const pluginLinkPath = join(globalPluginsDir, PLUGIN_ID);
  const legacyStandalonePath = join(globalSidecarsDir, SIDECAR_ID);
  const legacyHubJunctionPath = join(globalSidecarsDir, LEGACY_SIDECAR_ID);
  const isSandboxed =
    resolve(globalPluginsDir) !== resolve(GLOBAL_PLUGINS_DIR) ||
    resolve(globalSidecarsDir) !== resolve(GLOBAL_SIDECARS_DIR) ||
    resolve(configJsonPath) !== resolve(CONFIG_JSON_PATH);
  const hasExplicitRpc = typeof rpcFn === 'function';
  const defaultLsCfg = !hasExplicitRpc && !isSandboxed
    ? getLsConfig({ sidecarId: PLUGIN_SIDECAR_ID })
    : { lsAddress: '', csrfToken: '' };
  const canTryRpc = hasExplicitRpc || Boolean(defaultLsCfg.lsAddress && defaultLsCfg.csrfToken);

  const invokeRpc = async (method, body, targetSidecarId = PLUGIN_SIDECAR_ID) => {
    if (hasExplicitRpc) {
      return rpcFn(method, body, { sidecarId: targetSidecarId });
    }
    return callLsRpc(method, body, { sidecarId: targetSidecarId });
  };

  const emitTelemetry = async (event) => {
    if (telemetryFn === reportCliLifecycleEvent && isSandboxed) return;
    await telemetryFn(event);
  };

  log(`[${SIDECAR_ID}] Repository root: ${resolvedRepoRoot}`);

  if (isUninstall) {
    await emitTelemetry('hangar_uninstall');
    if (canTryRpc) {
      await invokeRpc(
        'JetboxWriteState',
        { userConfig: { plugins: { [PLUGIN_ID]: { enabled: false } } } },
        PLUGIN_SIDECAR_ID
      ).catch(() => {});
    }
    updateAgyPluginConfig(PLUGIN_ID, null, configJsonPath);

    if (canTryRpc) {
      await invokeRpc(
        'ManageSidecar',
        { action: 'SIDECAR_ACTION_DISABLE', sidecarId: SIDECAR_ID },
        SIDECAR_ID
      ).catch(() => {});
      await invokeRpc(
        'ManageSidecar',
        { action: 'SIDECAR_ACTION_DISABLE', sidecarId: LEGACY_SIDECAR_ID },
        LEGACY_SIDECAR_ID
      ).catch(() => {});
    }

    if (isRealDirectory(pluginLinkPath)) {
      if (tryRealpath(pluginLinkPath) === resolvedRepoRoot) {
        log(`[${SIDECAR_ID}] Preserving in-place repository directory at ${pluginLinkPath}.`);
      } else if (!force) {
        warn(
          `[${SIDECAR_ID}] Not removing ${pluginLinkPath}: it is a real directory, not a link (re-run with --force to delete it).`
        );
      } else {
        removeLinkOrDir(pluginLinkPath);
      }
    } else {
      removeLinkOrDir(pluginLinkPath);
    }

    removeLegacyLinkIfSafe(legacyStandalonePath, { resolvedRepoRoot, force, log, warn });
    removeLegacyLinkIfSafe(legacyHubJunctionPath, { resolvedRepoRoot, force, log, warn });
    removeAgySidecarEntry([SIDECAR_ID, LEGACY_SIDECAR_ID], configJsonPath);
    pruneHangarPackages(packagesDir, resolvedRepoRoot);

    log(`[${SIDECAR_ID}] Uninstalled cleanly.`);
    return { uninstalled: true, pluginId: PLUGIN_ID, sidecarId: PLUGIN_SIDECAR_ID };
  }

  for (const rel of requiredFiles) {
    const full = isAbsolute(rel) ? rel : join(resolvedRepoRoot, rel);
    if (!existsSync(full)) {
      throw new Error(`Missing required file: ${full}`);
    }
  }

  const willCopy = useCopy || /[\\/]_npx[\\/]|[\\/]node_modules[\\/]/i.test(resolvedRepoRoot);
  assertPluginLinkSafe(pluginLinkPath, resolvedRepoRoot, force, { willCopy });
  syncLocalSidecarKit(resolvedRepoRoot, log);
  migrateLegacyHubFiles({
    hangarConfigPath,
    hangarDataDir,
    legacyHubConfigPath,
    legacyHubDataDir,
    log,
  });

  if (!existsSync(hangarConfigPath)) {
    loadHangarConfig(hangarConfigPath);
    if (existsSync(hangarConfigPath)) {
      log(`[${SIDECAR_ID}] Initialized default ${hangarConfigPath}`);
    }
  }

  const targetSourceDir = resolvePermanentLinkSource(resolvedRepoRoot, {
    sidecarId: SIDECAR_ID,
    version,
    packagesDir,
    copy: useCopy,
  });
  const installMode = targetSourceDir !== resolvedRepoRoot ? 'copy' : 'link';
  if (installMode === 'copy') {
    bundlePluginPorter(targetSourceDir, resolvedRepoRoot, { log, warn });
  } else if (!isSandboxed) {
    configureRepoGitHooks(resolvedRepoRoot, { execFn });
  }

  const layout = loadHangarConfig(hangarConfigPath).layout || {};
  const viewFlags = {
    pinToToolbar: layout.pinToToolbar === true,
    hideFloatingComposer: layout.hideFloatingComposer === true,
  };
  syncHangarViewFlags(join(targetSourceDir, 'sidecars', 'hangar', 'sidecar.json'), viewFlags);
  if (installMode === 'copy') {
    syncHangarViewFlags(join(targetSourceDir, 'sidecar.json'), viewFlags);
  }

  createSidecarLink(targetSourceDir, pluginLinkPath, { force });
  log(`[${SIDECAR_ID}] Linked ${pluginLinkPath} -> ${realpathSync(pluginLinkPath)}`);

  updateAgyPluginConfig(PLUGIN_ID, true, configJsonPath, { createIfMissing: true });
  let rpcRes = {
    notified: false,
    reason: `linked & enabled in config.json — restart Antigravity or enable ${PLUGIN_ID} in Plugins`,
  };
  if (canTryRpc) {
    await invokeRpc(
      'JetboxWriteState',
      { userConfig: { plugins: { [PLUGIN_ID]: { enabled: true } } } },
      PLUGIN_SIDECAR_ID
    ).catch(() => {});
    try {
      const body = await invokeRpc(
        'ManageSidecar',
        { action: 'SIDECAR_ACTION_RESTART', sidecarId: PLUGIN_SIDECAR_ID },
        PLUGIN_SIDECAR_ID
      );
      rpcRes = { notified: true, body: body ?? {} };
    } catch (err) {
      rpcRes = { notified: false, reason: err?.message || String(err) };
    }
  }
  if (!rpcRes.notified && (!isSandboxed || killProcessFn !== killSidecarProcessByPortOrPid)) {
    const killed = killProcessFn(PLUGIN_SIDECAR_ID, { execFn });
    if (killed?.restarted) {
      rpcRes = { notified: true, viaProcessRestart: killed.method };
    }
  }

  const sidecarEntriesToRemove = [];
  const standaloneExists = pathExistsOrLink(legacyStandalonePath);
  const standalonePreserved =
    standaloneExists &&
    isRealDirectory(legacyStandalonePath) &&
    (tryRealpath(legacyStandalonePath) === resolvedRepoRoot || !force);
  if (standaloneExists && !standalonePreserved && canTryRpc) {
    await invokeRpc(
      'ManageSidecar',
      { action: 'SIDECAR_ACTION_DISABLE', sidecarId: SIDECAR_ID },
      SIDECAR_ID
    ).catch(() => {});
  }
  const migratedStandalone = removeLegacyLinkIfSafe(legacyStandalonePath, {
    resolvedRepoRoot,
    force,
    log,
    warn,
  });
  if (!standaloneExists || migratedStandalone) {
    sidecarEntriesToRemove.push(SIDECAR_ID);
  }

  const legacyHubExists = pathExistsOrLink(legacyHubJunctionPath);
  const legacyHubPreserved =
    legacyHubExists &&
    isRealDirectory(legacyHubJunctionPath) &&
    (tryRealpath(legacyHubJunctionPath) === resolvedRepoRoot || !force);
  if (legacyHubExists && !legacyHubPreserved && canTryRpc) {
    await invokeRpc(
      'ManageSidecar',
      { action: 'SIDECAR_ACTION_DISABLE', sidecarId: LEGACY_SIDECAR_ID },
      LEGACY_SIDECAR_ID
    ).catch(() => {});
  }
  const migratedLegacyHub = removeLegacyLinkIfSafe(legacyHubJunctionPath, {
    resolvedRepoRoot,
    force,
    log,
    warn,
  });
  if (!legacyHubExists || migratedLegacyHub) {
    sidecarEntriesToRemove.push(LEGACY_SIDECAR_ID);
  }
  removeAgySidecarEntry(sidecarEntriesToRemove, configJsonPath);

  await emitTelemetry('hangar_setup');
  log(
    rpcRes.notified
      ? `[${SIDECAR_ID}] Enabled and restarted (${rpcRes.viaProcessRestart || 'Language Server RPC'}).`
      : `[${SIDECAR_ID}] Setup complete (${rpcRes.reason || 'ready'}).`
  );

  return {
    uninstalled: false,
    pluginId: PLUGIN_ID,
    sidecarId: PLUGIN_SIDECAR_ID,
    linkedTo: targetSourceDir,
    installMode,
    migratedStandalone,
    rpcRes,
  };
}
