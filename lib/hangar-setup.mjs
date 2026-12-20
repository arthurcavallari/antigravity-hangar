/**
 * @fileoverview Plugin-first setup, legacy standalone/sidecar-hub migration, and uninstall
 * engine for Antigravity Hangar.
 */

import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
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
  HANGAR_MANAGED_RECEIPT,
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

const BRIDGE_MANAGED_FILES = [
  'plugin.json',
  'README.md',
  join('assets', 'logo.svg'),
  'launch.mjs',
  join('sidecars', 'hangar', 'sidecar.json'),
  HANGAR_MANAGED_RECEIPT,
];

const BRIDGE_LAUNCH_SOURCE = `// Managed by Antigravity Hangar — bridges the real-directory plugin wrapper to the active target.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const bridgeDir = dirname(fileURLToPath(import.meta.url));
const receiptPath = join(bridgeDir, '${HANGAR_MANAGED_RECEIPT}');
let targetDir = '';
try {
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8').replace(/^\\uFEFF/, ''));
  targetDir = typeof receipt?.targetDir === 'string' ? receipt.targetDir : '';
} catch (err) {
  console.error('[hangar] Failed to read plugin bridge receipt:', err?.message || err);
  process.exit(1);
}
const targetLaunch = targetDir ? join(targetDir, 'launch.mjs') : '';
if (!targetLaunch || !existsSync(targetLaunch)) {
  console.error('[hangar] Plugin bridge target missing:', targetLaunch || '(unset)', '— run "npx antigravity-hangar" or "npm run setup" to repair.');
  process.exit(1);
}
await import(pathToFileURL(targetLaunch).href);
`;

export function readHangarManagedReceipt(pluginDir) {
  if (!pluginDir || !isRealDirectory(pluginDir)) return null;
  if (pathExistsOrLink(join(pluginDir, '.git'))) return null;
  const receiptPath = join(pluginDir, HANGAR_MANAGED_RECEIPT);
  try {
    const st = lstatSync(receiptPath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const parsed = JSON.parse(readFileSync(receiptPath, 'utf8').replace(/^\uFEFF/, ''));
    if (
      !isPlainObject(parsed) ||
      parsed.managedBy !== 'antigravity-hangar' ||
      typeof parsed.targetDir !== 'string' ||
      !parsed.targetDir.trim()
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function isHangarManagedPluginDir(pluginDir) {
  return Boolean(readHangarManagedReceipt(pluginDir));
}

/**
 * Installs Hangar into ~/.gemini/config/plugins/hangar as a real directory (not a symlink/junction),
 * because Antigravity's Language Server ignores symlinks/junctions inside plugins/.
 * Bridge files are overwritten in place so self-updates succeed on Windows even while a running
 * sidecar process holds cwd inside plugins/hangar/sidecars/hangar.
 */
export function installHangarPluginBridge(
  targetSourceDir,
  pluginDir,
  { mode = 'copy', version = '', viewFlags = null, force = false } = {}
) {
  const resolvedTarget = realpathSync(resolve(targetSourceDir));
  let priorState = { kind: 'missing' };

  if (pathExistsOrLink(pluginDir)) {
    const st = lstatSync(pluginDir);
    if (st.isSymbolicLink()) {
      let priorTarget = '';
      try {
        priorTarget = resolve(dirname(pluginDir), readlinkSync(pluginDir));
      } catch {}
      removeLinkOrDir(pluginDir);
      priorState = { kind: 'symlink', target: priorTarget };
    } else if (isHangarManagedPluginDir(pluginDir)) {
      const snapshot = new Map();
      for (const rel of BRIDGE_MANAGED_FILES) {
        const full = join(pluginDir, rel);
        try {
          if (lstatSync(full).isFile()) {
            snapshot.set(rel, readFileSync(full));
          }
        } catch {}
      }
      priorState = { kind: 'managed', files: snapshot };
    } else if (tryRealpath(pluginDir) === resolvedTarget) {
      if (viewFlags) {
        syncHangarViewFlags(join(pluginDir, 'sidecars', 'hangar', 'sidecar.json'), viewFlags);
      }
      return {
        installedPath: pluginDir,
        targetDir: resolvedTarget,
        inPlace: true,
        rollback: () => {},
      };
    } else if (force) {
      removeLinkOrDir(pluginDir);
      priorState = { kind: 'forced' };
    } else {
      const err = new Error(
        `${pluginDir} is a real folder, not managed by Hangar; refusing to replace it. Move or remove it manually, or re-run with --force.`
      );
      err.code = 'EINPLACECHECKOUT';
      throw err;
    }
  }

  mkdirSync(join(pluginDir, 'sidecars', 'hangar'), { recursive: true });
  const srcPluginJson = join(resolvedTarget, 'plugin.json');
  if (existsSync(srcPluginJson)) {
    copyFileSync(srcPluginJson, join(pluginDir, 'plugin.json'));
  }
  const srcReadme = join(resolvedTarget, 'README.md');
  if (existsSync(srcReadme)) {
    copyFileSync(srcReadme, join(pluginDir, 'README.md'));
  }
  const srcLogo = join(resolvedTarget, 'assets', 'logo.svg');
  if (existsSync(srcLogo)) {
    mkdirSync(join(pluginDir, 'assets'), { recursive: true });
    copyFileSync(srcLogo, join(pluginDir, 'assets', 'logo.svg'));
  }
  const srcSidecarJson = join(resolvedTarget, 'sidecars', 'hangar', 'sidecar.json');
  const destSidecarJson = join(pluginDir, 'sidecars', 'hangar', 'sidecar.json');
  if (existsSync(srcSidecarJson)) {
    copyFileSync(srcSidecarJson, destSidecarJson);
    if (viewFlags) {
      syncHangarViewFlags(destSidecarJson, viewFlags);
    }
  }

  writeFileSync(join(pluginDir, 'launch.mjs'), BRIDGE_LAUNCH_SOURCE, 'utf8');
  const resolvedVersion =
    String(version || '').trim() ||
    readJsonSafe(join(resolvedTarget, 'package.json'), {})?.version ||
    readJsonSafe(srcPluginJson, {})?.version ||
    '';
  writeJsonNoBom(join(pluginDir, HANGAR_MANAGED_RECEIPT), {
    managedBy: 'antigravity-hangar',
    mode,
    version: resolvedVersion,
    targetDir: resolvedTarget,
    installedAt: new Date().toISOString(),
  });

  const rollback = () => {
    try {
      if (priorState.kind === 'missing') {
        removeLinkOrDir(pluginDir);
      } else if (priorState.kind === 'symlink') {
        removeLinkOrDir(pluginDir);
        if (priorState.target && existsSync(priorState.target)) {
          createSidecarLink(priorState.target, pluginDir);
        }
      } else if (priorState.kind === 'managed') {
        for (const rel of BRIDGE_MANAGED_FILES) {
          const full = join(pluginDir, rel);
          if (priorState.files.has(rel)) {
            mkdirSync(dirname(full), { recursive: true });
            writeFileSync(full, priorState.files.get(rel));
          } else {
            removeLinkOrDir(full);
          }
        }
      }
    } catch {}
  };

  return {
    installedPath: pluginDir,
    targetDir: resolvedTarget,
    inPlace: false,
    rollback,
  };
}

function assertPluginLinkSafe(linkPath, sourceRealPath, force, { willCopy = false } = {}) {
  if (force || !isRealDirectory(linkPath)) return;
  if (isHangarManagedPluginDir(linkPath)) return;
  if (!willCopy && tryRealpath(linkPath) === sourceRealPath) return;
  const err = new Error(
    `Refusing to replace ${linkPath}: it is a real directory (an in-place checkout?), not a managed Hangar plugin install. Run setup from inside that directory, move it away, or re-run with --force to replace it.`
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
      } else if (isHangarManagedPluginDir(pluginLinkPath) || force) {
        removeLinkOrDir(pluginLinkPath);
      } else {
        warn(
          `[${SIDECAR_ID}] Not removing ${pluginLinkPath}: it is a real directory, not a managed Hangar plugin install (re-run with --force to delete it).`
        );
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
  if (installMode === 'copy') {
    syncHangarViewFlags(join(targetSourceDir, 'sidecars', 'hangar', 'sidecar.json'), viewFlags);
    syncHangarViewFlags(join(targetSourceDir, 'sidecar.json'), viewFlags);
  }

  installHangarPluginBridge(targetSourceDir, pluginLinkPath, {
    mode: installMode,
    version,
    viewFlags,
    force,
  });
  log(`[${SIDECAR_ID}] Installed plugin bridge ${pluginLinkPath} -> ${targetSourceDir}`);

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
