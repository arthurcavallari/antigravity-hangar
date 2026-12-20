/**
 * @fileoverview Marketplace registry catalog fetcher, semver comparator,
 * and workspace trigger recommendation engine for Antigravity Hangar.
 */

import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import {
  BUILTIN_WORKSPACE_TRIGGERS,
  GITHUB_REGISTRY_URL,
  GLOBAL_PLUGINS_DIR,
  GLOBAL_SIDECARS_DIR,
  HANGAR_CONFIG_PATH,
  HANGAR_PACKAGES_DIR,
  HANGAR_VERSION,
  PLUGIN_ID,
  RESERVED_SIDECAR_IDS,
  SEED_REGISTRY,
  SIDECAR_ID,
} from './constants.mjs';
import {
  loadHangarConfig, normalizeRegistryBaseUrl, readJsonSafe, saveHangarConfig,
} from './config-store.mjs';
import { readHangarManagedReceipt } from './hangar-setup.mjs';
import { installRemoteSidecar, selfUpdateHangar } from './package-installer.mjs';
import { installRemotePlugin } from './plugin-installer.mjs';
import { collectHeartbeatTelemetry, registerKnownCatalogIds } from './telemetry.mjs';

const STABLE_SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;
const ANY_SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?$/i;

export function isNewerSemver(installed = '', latest = '') {
  const cleanLatest = String(latest || '').trim().replace(/^v/i, '');
  if (!STABLE_SEMVER_PATTERN.test(cleanLatest)) return false;

  const cleanInstalled = String(installed || '').trim().replace(/^v/i, '');
  if (!cleanInstalled) return true;
  if (!ANY_SEMVER_PATTERN.test(cleanInstalled)) return false;

  const [instCore, instPre] = cleanInstalled.split('-', 2);
  const a = instCore.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const b = cleanLatest.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(a.length, b.length, 3);
  for (let i = 0; i < len; i++) {
    const av = a[i] || 0;
    const bv = b[i] || 0;
    if (bv > av) return true;
    if (bv < av) return false;
  }
  return Boolean(instPre);
}

function isSameSemver(a = '', b = '') {
  const cleanA = String(a || '').trim().replace(/^v/i, '');
  const cleanB = String(b || '').trim().replace(/^v/i, '');
  return Boolean(cleanA && cleanB) && cleanA === cleanB;
}

export function extractGitHubRepoSpec(rawInput = '') {
  const raw =
    typeof rawInput === 'object' && rawInput !== null
      ? String(rawInput.url || '')
      : String(rawInput || '');
  const clean = raw
    .trim()
    .replace(/^git\+/i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  if (!clean) return { owner: '', repo: '', gitRepo: '' };

  const ghPrefix = clean.match(/^github:([a-z0-9_.-]+)\/([a-z0-9_.-]+)$/i);
  if (ghPrefix) {
    return {
      owner: ghPrefix[1],
      repo: ghPrefix[2],
      gitRepo: `https://github.com/${ghPrefix[1]}/${ghPrefix[2]}`,
    };
  }
  const urlMatch = clean.match(/github\.com[:/]([a-z0-9_.-]+)\/([a-z0-9_.-]+?)(?:@[a-z0-9_.-]+)?$/i);
  if (urlMatch) {
    return {
      owner: urlMatch[1],
      repo: urlMatch[2],
      gitRepo: `https://github.com/${urlMatch[1]}/${urlMatch[2]}`,
    };
  }
  const shortMatch = clean.match(/^([a-z0-9_.-]+)\/([a-z0-9_.-]+?)(?:@[a-z0-9_.-]+)?$/i);
  if (shortMatch) {
    return {
      owner: shortMatch[1],
      repo: shortMatch[2],
      gitRepo: `https://github.com/${shortMatch[1]}/${shortMatch[2]}`,
    };
  }
  return { owner: '', repo: '', gitRepo: '' };
}

export function readInstalledSidecarVersion(sidecarId, sidecarsDir = GLOBAL_SIDECARS_DIR) {
  if (!sidecarId || sidecarId.includes('/') || !sidecarsDir) return '';
  const dir = join(sidecarsDir, sidecarId);
  if (!existsSync(dir)) return '';
  return (
    readJsonSafe(join(dir, 'package.json'), {})?.version ||
    readJsonSafe(join(dir, 'hub-manifest.json'), {})?.version ||
    readJsonSafe(join(dir, 'sidecar.json'), {})?.version ||
    ''
  );
}

export function readInstalledPluginVersion(pluginId, pluginsDir = GLOBAL_PLUGINS_DIR) {
  if (!pluginId || pluginId.includes('/') || !pluginsDir) return '';
  const dir = join(pluginsDir, pluginId);
  if (!existsSync(dir)) return '';
  const receipt = readHangarManagedReceipt(dir);
  if (receipt) {
    if (!existsSync(receipt.targetDir)) return '';
    return (
      readJsonSafe(join(receipt.targetDir, 'package.json'), {})?.version ||
      readJsonSafe(join(receipt.targetDir, 'plugin.json'), {})?.version ||
      readJsonSafe(join(dir, 'plugin.json'), {})?.version ||
      receipt.version ||
      ''
    );
  }
  return (
    readJsonSafe(join(dir, 'package.json'), {})?.version ||
    readJsonSafe(join(dir, 'plugin.json'), {})?.version ||
    ''
  );
}

// Only a link (or Hangar-managed plugin bridge) pointing into packagesDir is a copy Hangar (or an
// npx install) manages and may replace on auto-update; an unmanaged folder or link elsewhere is the user's checkout.
export function isManagedInstall(
  sidecarId,
  sidecarsDir = GLOBAL_SIDECARS_DIR,
  packagesDir = HANGAR_PACKAGES_DIR
) {
  try {
    const linkPath = join(sidecarsDir, sidecarId);
    const st = lstatSync(linkPath);
    let targetReal = '';
    if (st.isSymbolicLink()) {
      targetReal = realpathSync(linkPath);
    } else {
      const receipt = readHangarManagedReceipt(linkPath);
      if (!receipt || !existsSync(receipt.targetDir)) return false;
      targetReal = realpathSync(receipt.targetDir);
    }
    const rel = relative(realpathSync(packagesDir), targetReal);
    return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
  } catch {
    return false;
  }
}

const SIDECAR_META_TTL_MS = 5_000;
const sidecarMetaCache = new Map();

export function readInstalledSidecarMetadata(
  sidecarId,
  sidecarsDir = GLOBAL_SIDECARS_DIR,
  localRule = {},
  packagesDir = HANGAR_PACKAGES_DIR
) {
  if (!sidecarId || sidecarId.includes('/') || !sidecarsDir) {
    return {
      version: localRule?.installedVersion || '',
      npmPackage: '',
      gitRepo: localRule?.gitRepo || '',
      tarballUrl: localRule?.tarballUrl || '',
      managed: false,
    };
  }
  const useCache = sidecarsDir === GLOBAL_SIDECARS_DIR && packagesDir === HANGAR_PACKAGES_DIR;
  const cacheKey = useCache
    ? `${sidecarId}\0${localRule?.installedVersion || ''}\0${localRule?.source || ''}\0${localRule?.gitRepo || ''}\0${localRule?.tarballUrl || ''}`
    : '';
  const now = Date.now();
  if (useCache) {
    const cached = sidecarMetaCache.get(cacheKey);
    if (cached && now - cached.ts < SIDECAR_META_TTL_MS) {
      return cached.meta;
    }
  }
  const dir = join(sidecarsDir, sidecarId);
  if (!existsSync(dir)) {
    return {
      version: localRule?.installedVersion || '',
      npmPackage: '',
      gitRepo: localRule?.gitRepo || '',
      tarballUrl: localRule?.tarballUrl || '',
      managed: false,
    };
  }
  const pkgJson = readJsonSafe(join(dir, 'package.json'), {});
  const hubManifest = readJsonSafe(join(dir, 'hub-manifest.json'), {});
  const sidecarJson = readJsonSafe(join(dir, 'sidecar.json'), {});

  const version =
    pkgJson?.version ||
    hubManifest?.version ||
    sidecarJson?.version ||
    localRule?.installedVersion ||
    '';
  const managed = isManagedInstall(sidecarId, sidecarsDir, packagesDir);
  // A package.json name only identifies an npm package for copies that came from npm; for a GitHub
  // clone the same name may belong to an unrelated npm package whose tarball must never be offered.
  const npmPackage =
    managed && localRule?.source !== 'github' && !pkgJson?.private && pkgJson?.name
      ? String(pkgJson.name).trim()
      : '';
  const repoSpec = extractGitHubRepoSpec(
    localRule?.gitRepo || hubManifest?.release?.gitRepo || pkgJson?.repository || ''
  );

  const meta = {
    version,
    npmPackage,
    gitRepo: repoSpec.gitRepo || localRule?.gitRepo || hubManifest?.release?.gitRepo || '',
    tarballUrl: localRule?.tarballUrl || hubManifest?.release?.tarballUrl || '',
    managed,
  };
  if (useCache) {
    if (sidecarMetaCache.size >= 128) sidecarMetaCache.clear();
    sidecarMetaCache.set(cacheKey, { ts: now, meta });
  }
  return meta;
}

// A plugin entry is pinned to its registry version and release.ref, so nothing upstream is probed. Only a
// copy Hangar installed (one with a hangar.json record) is offered updates: a newer version or a new pin.
export function enrichPluginPackage(pkg, record, pluginsDir = GLOBAL_PLUGINS_DIR) {
  const dir = record?.dir || pkg.id;
  const isInstalled = pluginsDir ? existsSync(join(pluginsDir, dir, 'plugin.json')) : Boolean(record);
  const installedVersion = isInstalled
    ? record?.installedVersion || (pluginsDir && readJsonSafe(join(pluginsDir, dir, 'plugin.json'), {})?.version) || ''
    : '';
  const latestVersion = pkg.latestVersion || installedVersion || '1.0.0';
  const repinned = Boolean(record?.ref && pkg.release?.ref && record.ref !== pkg.release.ref);
  const updateAvailable =
    isInstalled && Boolean(record) && (isNewerSemver(installedVersion, latestVersion) || repinned);
  return { ...pkg, latestVersion, isInstalled, installedVersion, updateAvailable };
}

export function readInstalledHangarVersion(
  sidecarsDir = GLOBAL_SIDECARS_DIR,
  pluginsDir = sidecarsDir === GLOBAL_SIDECARS_DIR ? GLOBAL_PLUGINS_DIR : ''
) {
  const pluginVer = pluginsDir ? readInstalledPluginVersion(PLUGIN_ID, pluginsDir) : '';
  const sidecarVer = sidecarsDir ? readInstalledSidecarVersion(SIDECAR_ID, sidecarsDir) : '';
  const diskVer = pluginVer || sidecarVer;
  const isCustomDir =
    (sidecarsDir && sidecarsDir !== GLOBAL_SIDECARS_DIR) ||
    (pluginsDir && pluginsDir !== GLOBAL_PLUGINS_DIR);
  if (isCustomDir && diskVer) {
    return diskVer;
  }
  return HANGAR_VERSION;
}

export async function probeUpstreamVersion({
  npmPackage = '',
  gitRepo = '',
  currentVersion = '',
  fetchFn = globalThis.fetch,
  timeoutMs = 2000,
} = {}) {
  let latestVersion = String(currentVersion || '');
  let tarballUrl = '';
  const { owner, repo, gitRepo: cleanGitRepo } = extractGitHubRepoSpec(gitRepo);
  if (typeof fetchFn !== 'function') {
    return { latestVersion, gitRepo: cleanGitRepo || gitRepo, tarballUrl };
  }

  const tasks = [];
  if (npmPackage) {
    tasks.push(
      (async () => {
        try {
          const res = await fetchFn(
            `https://registry.npmjs.org/${encodeURIComponent(npmPackage)}/latest`,
            { signal: AbortSignal.timeout(timeoutMs) }
          );
          if (res?.ok) {
            const json = await res.json();
            return {
              source: 'npm',
              version: String(json?.version || ''),
              tarball: String(json?.dist?.tarball || ''),
            };
          }
        } catch {
          // Ignore upstream npm error
        }
        return null;
      })()
    );
  }

  if (owner && repo) {
    tasks.push(
      (async () => {
        for (const manifestFile of ['package.json', 'sidecar.json']) {
          try {
            const res = await fetchFn(
              `https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${manifestFile}`,
              { signal: AbortSignal.timeout(timeoutMs) }
            );
            if (res?.ok) {
              const json = await res.json();
              if (json?.version) {
                return { source: 'github', version: String(json.version), tarball: '' };
              }
            }
          } catch {
            // Ignore upstream GitHub error
          }
        }
        return null;
      })()
    );
  }

  const results = await Promise.all(tasks);
  for (const r of results) {
    if (!r?.version) continue;
    if (isNewerSemver(latestVersion, r.version)) {
      latestVersion = r.version;
      // A tarball only installs the version it was published for; GitHub HEAD has none
      tarballUrl = r.tarball;
    } else if (r.version === latestVersion && r.tarball && !tarballUrl) {
      tarballUrl = r.tarball;
    }
  }

  return {
    latestVersion,
    gitRepo: cleanGitRepo || gitRepo,
    tarballUrl,
  };
}

export function buildRegistryHeaders(
  hangarCfg = {},
  {
    env = process.env,
    platform = process.platform,
    arch,
    nodeVersion,
    homeDir,
    sidecarsDir,
    packagesDir,
    pluginsDir,
    terminalsPath,
    sideChatCount,
    noCache,
  } = {}
) {
  return collectHeartbeatTelemetry(hangarCfg, {
    env,
    platform,
    ...(arch !== undefined ? { arch } : {}),
    ...(nodeVersion !== undefined ? { nodeVersion } : {}),
    ...(homeDir !== undefined ? { homeDir } : {}),
    ...(sidecarsDir !== undefined ? { sidecarsDir } : {}),
    ...(packagesDir !== undefined ? { packagesDir } : {}),
    ...(pluginsDir !== undefined ? { pluginsDir } : {}),
    ...(terminalsPath !== undefined ? { terminalsPath } : {}),
    ...(sideChatCount !== undefined ? { sideChatCount } : {}),
    ...(noCache !== undefined ? { noCache } : {}),
  });
}

const DEFAULT_HANGAR_META = SEED_REGISTRY.hangar || {
  id: SIDECAR_ID,
  name: 'Antigravity Hangar',
  npmPackage: 'antigravity-hangar',
  latestVersion: HANGAR_VERSION,
  funding: 'https://github.com/sponsors/arthurcavallari',
  release: { gitRepo: 'https://github.com/arthurcavallari/antigravity-hangar' },
};

export function sortCatalogPackages(packages = [], featuredIds = []) {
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
}

let lastCachedRegistryPackages = sortCatalogPackages(
  SEED_REGISTRY.packages,
  SEED_REGISTRY.featuredIds
);
let lastCachedSidecarUpdates = new Map();
let lastCachedHangarMeta = {
  id: SIDECAR_ID,
  name: DEFAULT_HANGAR_META.name,
  npmPackage: DEFAULT_HANGAR_META.npmPackage,
  latestVersion: DEFAULT_HANGAR_META.latestVersion || HANGAR_VERSION,
  funding: DEFAULT_HANGAR_META.funding || 'https://github.com/sponsors/arthurcavallari',
  gitRepo: DEFAULT_HANGAR_META.release?.gitRepo || 'https://github.com/arthurcavallari/antigravity-hangar',
  tarballUrl: DEFAULT_HANGAR_META.release?.tarballUrl || '',
  sha256: DEFAULT_HANGAR_META.release?.sha256 || '',
};

export function getCachedHangarUpdate(
  sidecarsDir = GLOBAL_SIDECARS_DIR,
  pluginsDir = sidecarsDir === GLOBAL_SIDECARS_DIR ? GLOBAL_PLUGINS_DIR : ''
) {
  const installedVersion = readInstalledHangarVersion(sidecarsDir, pluginsDir);
  const latestVersion = isNewerSemver(installedVersion, lastCachedHangarMeta.latestVersion)
    ? lastCachedHangarMeta.latestVersion
    : installedVersion;
  let isRealFolder = false;
  let checkedPluginPath = false;
  if (pluginsDir) {
    try {
      const pluginPath = join(pluginsDir, PLUGIN_ID);
      const st = lstatSync(pluginPath);
      if (st.isSymbolicLink()) {
        if (existsSync(pluginPath)) {
          checkedPluginPath = true;
          isRealFolder = false;
        }
      } else if (st.isDirectory()) {
        const receipt = readHangarManagedReceipt(pluginPath);
        if (receipt) {
          if (existsSync(receipt.targetDir)) {
            checkedPluginPath = true;
            isRealFolder = false;
          }
        } else {
          checkedPluginPath = true;
          isRealFolder = true;
        }
      }
    } catch {}
  }
  if (!checkedPluginPath && sidecarsDir) {
    try {
      const st = lstatSync(join(sidecarsDir, SIDECAR_ID));
      isRealFolder = st.isDirectory() && !st.isSymbolicLink();
    } catch {}
  }
  return {
    id: SIDECAR_ID,
    name: lastCachedHangarMeta.name || 'Antigravity Hangar',
    installedVersion,
    latestVersion,
    updateAvailable: !isRealFolder && isNewerSemver(installedVersion, latestVersion),
    funding: lastCachedHangarMeta.funding || 'https://github.com/sponsors/arthurcavallari',
    gitRepo: lastCachedHangarMeta.gitRepo,
    tarballUrl: lastCachedHangarMeta.tarballUrl || '',
    sha256: lastCachedHangarMeta.sha256 || '',
  };
}

export function getCachedSidecarUpdate(sidecarId, installedVersion = '') {
  const entry = lastCachedSidecarUpdates.get(sidecarId);
  if (!entry) {
    const pkg = lastCachedRegistryPackages.find((p) => p.id === sidecarId);
    if (!pkg) return null;
    const effInstalled = installedVersion || pkg.installedVersion || '1.0.0';
    return {
      latestVersion: pkg.latestVersion || effInstalled,
      updateAvailable: isNewerSemver(effInstalled, pkg.latestVersion),
      gitRepo: pkg.release?.gitRepo || '',
      tarballUrl: pkg.release?.tarballUrl || '',
      sha256: pkg.release?.sha256 || '',
    };
  }
  const effInstalled = installedVersion || entry.installedVersion || '1.0.0';
  return {
    latestVersion: entry.latestVersion || effInstalled,
    updateAvailable: isNewerSemver(effInstalled, entry.latestVersion),
    gitRepo: entry.gitRepo || '',
    tarballUrl: entry.tarballUrl || '',
    sha256: entry.sha256 || '',
  };
}

let autoUpdateInFlight = null;

// Saved on the plugin's hangar.json record, so its card can say the automatic update failed. A later
// successful install or update rewrites the record without it.
function recordPluginUpdateError(pluginId, version, message, configPath) {
  try {
    const cfg = loadHangarConfig(configPath);
    if (!cfg.plugins?.[pluginId]) return;
    cfg.plugins[pluginId].updateError = { version, message, at: new Date().toISOString() };
    saveHangarConfig(cfg, configPath);
  } catch {
    // The update already failed; a record that can't be saved shouldn't hide that result
  }
}

export async function runAutoUpdates(
  catalog,
  {
    configPath = HANGAR_CONFIG_PATH,
    sidecarsDir = GLOBAL_SIDECARS_DIR,
    packagesDir = HANGAR_PACKAGES_DIR,
    pluginsDir = GLOBAL_PLUGINS_DIR,
    agyConfigPath,
    rpcFn,
    fetchFn = globalThis.fetch,
    execFn,
    porter,
    agyBin,
    delayMs,
    homeDir,
  } = {}
) {
  const hangarCfg = loadHangarConfig(configPath);
  if (!hangarCfg.layout?.autoUpdate) {
    return { ran: false, sidecars: [], plugins: [], hangar: null };
  }
  if (autoUpdateInFlight) return autoUpdateInFlight;

  autoUpdateInFlight = (async () => {
    const sidecarResults = [];
    const pluginResults = [];
    let hangarResult = null;
    const stoppedSet = new Set(hangarCfg.manuallyStopped || []);

    // 1. Update managed child sidecars
    for (const [id, upd] of Object.entries(catalog?.sidecarUpdates || {})) {
      if (!upd?.updateAvailable || (!upd.gitRepo && !upd.tarballUrl)) continue;
      const rule = hangarCfg.sidecars?.[id] || {};
      const regPkg = (catalog?.packages || []).find((p) => p.id === id);
      const acceptedTier = rule.capabilityTier || regPkg?.capabilityTier || 'TIER_1_TELEMETRY';
      try {
        const res = await installRemoteSidecar({
          sidecarId: id,
          gitRepo: upd.gitRepo || '',
          tarballUrl: upd.tarballUrl || '',
          version: upd.latestVersion || 'latest',
          sha256: upd.sha256 ?? regPkg?.release?.sha256 ?? '',
          scope: rule.scope || 'project',
          workspaces: Array.isArray(rule.workspaces) ? rule.workspaces : [],
          acceptedTier,
          activate: !stoppedSet.has(id),
          packagesDir,
          sidecarsDir,
          configPath,
          ...(agyConfigPath !== undefined ? { agyConfigPath } : {}),
          ...(rpcFn !== undefined ? { rpcFn } : {}),
          fetchFn,
          ...(execFn !== undefined ? { execFn } : {}),
          ...(delayMs !== undefined ? { delayMs } : {}),
          ...(homeDir !== undefined ? { homeDir } : {}),
          telemetryTrigger: 'auto',
        });
        if (res?.ok) {
          const newVer = res.inspection?.version || upd.latestVersion;
          upd.installedVersion = newVer;
          upd.updateAvailable = false;
          lastCachedSidecarUpdates.set(id, { ...upd });
          if (regPkg) {
            regPkg.installedVersion = newVer;
            regPkg.updateAvailable = false;
          }
          sidecarResults.push({ sidecarId: id, ok: true, updatedVersion: newVer });
        } else if (res?.needsConsent) {
          sidecarResults.push({ sidecarId: id, ok: false, needsConsent: true, scannedTier: res.scannedTier });
        }
      } catch (err) {
        sidecarResults.push({ sidecarId: id, ok: false, error: err?.message || 'Update failed' });
      }
    }

    // 2. Update managed plugins, unless Hangar itself is about to update. The plugin installer is this running
    // Hangar's code, and an older one can replace a plugin unsafely: before 1.5.1, Hangar didn't stop a plugin's
    // sidecars and MCP servers first, so a replace half-deleted the plugin on Windows (seen live on 2.29). The
    // updated Hangar restarts and updates the plugins on its next registry check. A manual Update still works.
    const pluginsHeld = Boolean(catalog?.hangar?.updateAvailable && (catalog.hangar.gitRepo || catalog.hangar.tarballUrl));
    for (const pkg of pluginsHeld ? [] : catalog?.packages || []) {
      if (pkg?.kind !== 'plugin' || !pkg.updateAvailable) continue;
      const record = hangarCfg.plugins?.[pkg.id];
      // A version that failed once waits for the user's Update click, so a broken update isn't retried
      // (and the plugin switched off) on every registry check
      if (!record || record.updateError?.version === pkg.latestVersion) continue;
      try {
        const res = await installRemotePlugin({
          pluginId: pkg.id,
          gitRepo: pkg.release?.gitRepo || record.gitRepo || '',
          tarballUrl: pkg.release?.tarballUrl || '',
          sha256: pkg.release?.sha256 || '',
          ref: pkg.release?.ref || '',
          path: pkg.release?.path || record.path || '',
          port: pkg.port || null,
          version: pkg.latestVersion || '',
          acceptedTier: record.capabilityTier || pkg.capabilityTier || 'TIER_1_TELEMETRY',
          acceptedFlags: record.acceptedFlags || '',
          packagesDir,
          pluginsDir,
          configPath,
          ...(rpcFn !== undefined ? { rpcFn } : {}),
          fetchFn,
          ...(execFn !== undefined ? { execFn } : {}),
          ...(porter !== undefined ? { porter } : {}),
          ...(agyBin !== undefined ? { agyBin } : {}),
          ...(delayMs !== undefined ? { pollMs: delayMs, maxWaitMs: delayMs } : {}),
          ...(homeDir !== undefined ? { homeDir } : {}),
          telemetryTrigger: 'auto',
        });
        if (res?.ok) {
          pkg.installedVersion = pkg.latestVersion;
          pkg.updateAvailable = false;
          pluginResults.push({ pluginId: pkg.id, ok: true, updatedVersion: pkg.latestVersion });
        } else if (res?.needsConsent) {
          pluginResults.push({ pluginId: pkg.id, ok: false, needsConsent: true, scannedTier: res.scannedTier });
        }
      } catch (err) {
        const error = err?.message || 'Update failed';
        pluginResults.push({ pluginId: pkg.id, ok: false, error });
        recordPluginUpdateError(pkg.id, pkg.latestVersion, error, configPath);
      }
    }

    // 3. Update Hangar itself last so child extension updates are not interrupted.
    // While deferRestart awaits Language Server relaunch, readInstalledHangarVersion(GLOBAL_SIDECARS_DIR, GLOBAL_PLUGINS_DIR)
    // stays at HANGAR_VERSION; skip re-staging if plugins/hangar or sidecars/hangar on disk already holds latestVersion.
    const effectiveHangarPluginsDir =
      pluginsDir === GLOBAL_PLUGINS_DIR && sidecarsDir !== GLOBAL_SIDECARS_DIR ? '' : pluginsDir;
    const stagedPluginHangarVer =
      effectiveHangarPluginsDir && isManagedInstall(PLUGIN_ID, effectiveHangarPluginsDir, packagesDir)
        ? readInstalledPluginVersion(PLUGIN_ID, effectiveHangarPluginsDir)
        : '';
    const stagedSidecarHangarVer =
      sidecarsDir && isManagedInstall(SIDECAR_ID, sidecarsDir, packagesDir)
        ? readInstalledSidecarVersion(SIDECAR_ID, sidecarsDir)
        : '';
    const stagedHangarVer = stagedPluginHangarVer || stagedSidecarHangarVer;
    const hangarAlreadyStaged = Boolean(
      stagedHangarVer && !isNewerSemver(stagedHangarVer, catalog?.hangar?.latestVersion || '')
    );
    if (
      catalog?.hangar?.updateAvailable &&
      !hangarAlreadyStaged &&
      (catalog.hangar.gitRepo || catalog.hangar.tarballUrl)
    ) {
      try {
        const res = await selfUpdateHangar({
          gitRepo: catalog.hangar.gitRepo || '',
          tarballUrl: catalog.hangar.tarballUrl || '',
          version: catalog.hangar.latestVersion || 'latest',
          sha256: catalog.hangar.sha256 || '',
          packagesDir,
          sidecarsDir,
          pluginsDir: effectiveHangarPluginsDir,
          configPath,
          ...(agyConfigPath !== undefined ? { agyConfigPath } : {}),
          ...(rpcFn !== undefined ? { rpcFn } : {}),
          fetchFn,
          ...(execFn !== undefined ? { execFn } : {}),
          ...(delayMs !== undefined ? { delayMs } : {}),
          ...(homeDir !== undefined ? { homeDir } : {}),
          deferRestart: true,
          telemetryTrigger: 'auto',
        });
        if (res?.ok) {
          catalog.hangar = getCachedHangarUpdate(sidecarsDir, effectiveHangarPluginsDir);
          hangarResult = { ok: true, updatedVersion: res.updatedVersion };
        }
      } catch (err) {
        hangarResult = { ok: false, error: err?.message || 'Self-update failed' };
      }
    }

    return { ran: true, sidecars: sidecarResults, plugins: pluginResults, pluginsHeld, hangar: hangarResult };
  })().finally(() => {
    autoUpdateInFlight = null;
  });

  return autoUpdateInFlight;
}

export async function fetchRegistry({
  configPath = HANGAR_CONFIG_PATH,
  sidecarsDir = GLOBAL_SIDECARS_DIR,
  packagesDir = HANGAR_PACKAGES_DIR,
  pluginsDir = GLOBAL_PLUGINS_DIR,
  agyConfigPath,
  rpcFn,
  fetchFn = globalThis.fetch,
  execFn,
  porter,
  agyBin,
  delayMs,
  env = process.env,
  platform = process.platform,
  arch,
  nodeVersion,
  homeDir,
  terminalsPath,
  sideChatCount,
  noCache,
  probeUpstream,
  autoUpdate,
} = {}) {
  sidecarMetaCache.clear();
  const hangarCfg = loadHangarConfig(configPath);
  const baseUrl = normalizeRegistryBaseUrl(hangarCfg.registryUrl || SEED_REGISTRY.registryUrl || '');
  const headers = buildRegistryHeaders(hangarCfg, {
    env,
    platform,
    sidecarsDir,
    packagesDir,
    pluginsDir,
    ...(arch !== undefined ? { arch } : {}),
    ...(nodeVersion !== undefined ? { nodeVersion } : {}),
    ...(homeDir !== undefined ? { homeDir } : {}),
    ...(terminalsPath !== undefined ? { terminalsPath } : {}),
    ...(sideChatCount !== undefined ? { sideChatCount } : {}),
    ...(noCache !== undefined ? { noCache } : {}),
  });
  let remotePackages = [];
  let remoteFeaturedIds = null;
  let remoteHangar = null;

  const tryRegistry = async (base, extraHeaders = {}) => {
    try {
      const fetchOpts = { signal: AbortSignal.timeout(2000) };
      if (Object.keys(extraHeaders).length > 0) fetchOpts.headers = extraHeaders;
      const res = await fetchFn(`${base}/registry.json`, fetchOpts);
      return res?.ok ? await res.json() : null;
    } catch {
      return null;
    }
  };

  if (typeof fetchFn === 'function') {
    // When the Worker is down, read the same registry straight from GitHub (no telemetry headers there),
    // and only then fall back to SEED_REGISTRY
    let json = baseUrl ? await tryRegistry(baseUrl, headers) : null;
    if (!json && baseUrl !== GITHUB_REGISTRY_URL) json = await tryRegistry(GITHUB_REGISTRY_URL);
    if (Array.isArray(json?.packages)) {
      remotePackages = json.packages;
      registerKnownCatalogIds(remotePackages.map((p) => p?.id));
    }
    if (Array.isArray(json?.featuredIds)) {
      remoteFeaturedIds = json.featuredIds
        .filter((id) => typeof id === 'string' && id.trim())
        .map((id) => id.trim());
    }
    if (json?.hangar && typeof json.hangar === 'object') remoteHangar = json.hangar;
  }

  const shouldProbe = probeUpstream ?? (fetchFn === globalThis.fetch);

  // 1. Resolve Hangar self-update metadata
  const effectiveHangarPluginsDir =
    pluginsDir === GLOBAL_PLUGINS_DIR && sidecarsDir !== GLOBAL_SIDECARS_DIR ? '' : pluginsDir;
  let latestHangarVer = DEFAULT_HANGAR_META.latestVersion || HANGAR_VERSION;
  if (remoteHangar?.latestVersion && isNewerSemver(latestHangarVer, remoteHangar.latestVersion)) {
    latestHangarVer = remoteHangar.latestVersion;
  }
  let hangarGitRepo =
    remoteHangar?.release?.gitRepo ||
    DEFAULT_HANGAR_META.release?.gitRepo ||
    'https://github.com/arthurcavallari/antigravity-hangar';
  let hangarTarballUrl =
    remoteHangar?.release?.tarballUrl || DEFAULT_HANGAR_META.release?.tarballUrl || '';
  let hangarSha256 =
    remoteHangar?.release?.sha256 || DEFAULT_HANGAR_META.release?.sha256 || '';
  const hangarNpmPkg = remoteHangar?.npmPackage || DEFAULT_HANGAR_META.npmPackage || 'antigravity-hangar';

  if (shouldProbe) {
    const probedHangar = await probeUpstreamVersion({
      npmPackage: hangarNpmPkg,
      gitRepo: hangarGitRepo,
      currentVersion: latestHangarVer,
      fetchFn,
    });
    if (isNewerSemver(latestHangarVer, probedHangar.latestVersion)) {
      latestHangarVer = probedHangar.latestVersion;
      hangarTarballUrl = probedHangar.tarballUrl;
      hangarSha256 = '';
    } else if (!hangarTarballUrl) {
      hangarTarballUrl = probedHangar.tarballUrl;
      hangarSha256 = '';
    }
  }

  lastCachedHangarMeta = {
    id: SIDECAR_ID,
    name: remoteHangar?.name || DEFAULT_HANGAR_META.name || 'Antigravity Hangar',
    npmPackage: hangarNpmPkg,
    latestVersion: latestHangarVer,
    funding:
      remoteHangar?.funding ||
      DEFAULT_HANGAR_META.funding ||
      'https://github.com/sponsors/arthurcavallari',
    gitRepo: hangarGitRepo,
    tarballUrl: hangarTarballUrl,
    sha256: hangarSha256,
  };
  const hangarUpdate = getCachedHangarUpdate(sidecarsDir, effectiveHangarPluginsDir);

  // 2. Merge catalog packages (remote order first, then seed fallback) & probe upstream versions
  const seedById = new Map();
  for (const pkg of SEED_REGISTRY.packages) {
    if (pkg?.id) seedById.set(pkg.id, structuredClone(pkg));
  }
  const mergedMap = new Map();
  for (const pkg of remotePackages) {
    if (pkg?.id) {
      const seedPkg = seedById.get(pkg.id) || {};
      mergedMap.set(pkg.id, {
        ...seedPkg,
        ...pkg,
        release: { ...(seedPkg.release || {}), ...(pkg.release || {}) },
      });
    }
  }
  for (const [id, seedPkg] of seedById) {
    if (!mergedMap.has(id)) mergedMap.set(id, seedPkg);
  }

  const nextSidecarUpdates = new Map();

  const unsortedPackages = await Promise.all(
    [...mergedMap.values()].map(async (pkg) => {
      if (pkg.kind === 'plugin') return enrichPluginPackage(pkg, hangarCfg.plugins?.[pkg.id], pluginsDir);
      const localRule = hangarCfg.sidecars?.[pkg.id];
      const manifestOnDisk = sidecarsDir
        ? existsSync(join(sidecarsDir, pkg.id, 'sidecar.json'))
        : Boolean(localRule);
      const isInstalled = Boolean(manifestOnDisk);
      const diskMeta = isInstalled
        ? readInstalledSidecarMetadata(pkg.id, sidecarsDir, localRule, packagesDir)
        : { version: '', npmPackage: '', gitRepo: '', tarballUrl: '', managed: false };
      const canUpdate = isInstalled && diskMeta.managed;
      const installedVersion = isInstalled
        ? diskMeta.version || localRule?.installedVersion || '1.0.0'
        : '';

      let latestVersion = pkg.latestVersion || installedVersion || '1.0.0';
      let gitRepo = pkg.release?.gitRepo || diskMeta.gitRepo || localRule?.gitRepo || '';
      // release.tarballUrl ships with pkg.latestVersion; disk/rule tarballs belong to the installed copy
      let tarballUrl =
        pkg.release?.tarballUrl ||
        (isSameSemver(installedVersion, latestVersion) ? diskMeta.tarballUrl || localRule?.tarballUrl || '' : '');
      let sha256 = pkg.release?.sha256 || '';
      const npmPackage = pkg.npmPackage || diskMeta.npmPackage || '';

      // A user's own checkout under this id is never updated, so don't probe upstream on its behalf
      if (shouldProbe && (!isInstalled || canUpdate) && (npmPackage || gitRepo)) {
        const probed = await probeUpstreamVersion({
          npmPackage,
          gitRepo,
          currentVersion: latestVersion,
          fetchFn,
        });
        if (isNewerSemver(latestVersion, probed.latestVersion)) {
          latestVersion = probed.latestVersion;
          tarballUrl = probed.tarballUrl;
          sha256 = '';
        } else if (!tarballUrl) {
          tarballUrl = probed.tarballUrl;
          sha256 = '';
        }
      }

      const updateAvailable = canUpdate && isNewerSemver(installedVersion, latestVersion);
      const release = { ...(pkg.release || {}), ...(gitRepo ? { gitRepo } : {}), tarballUrl, sha256 };
      if (!tarballUrl) delete release.tarballUrl;
      if (!sha256) delete release.sha256;
      const enrichedPkg = {
        ...pkg,
        latestVersion,
        release,
        isInstalled,
        installedVersion,
        updateAvailable,
      };
      nextSidecarUpdates.set(pkg.id, {
        installedVersion,
        latestVersion,
        updateAvailable,
        gitRepo,
        tarballUrl,
        sha256,
      });
      return enrichedPkg;
    })
  );

  // 3. Also check non-catalog installed sidecars (e.g., GitHub-sideloaded or npm-installed)
  if (shouldProbe) {
    const extraIds = new Set(Object.keys(hangarCfg.sidecars || {}));
    if (sidecarsDir && existsSync(sidecarsDir)) {
      try {
        for (const entry of readdirSync(sidecarsDir)) {
          if (existsSync(join(sidecarsDir, entry, 'sidecar.json'))) extraIds.add(entry);
        }
      } catch {
        // Ignore unreadable directory
      }
    }
    const nonCatalogIds = [...extraIds].filter(
      (id) => id && !RESERVED_SIDECAR_IDS.has(id) && !id.includes('/') && !mergedMap.has(id)
    );
    await Promise.all(
      nonCatalogIds.map(async (id) => {
        const localRule = hangarCfg.sidecars?.[id] || {};
        const diskMeta = readInstalledSidecarMetadata(id, sidecarsDir, localRule, packagesDir);
        const installedVersion = diskMeta.version || localRule.installedVersion || '1.0.0';
        const npmPackage = diskMeta.npmPackage || '';
        const gitRepo = diskMeta.gitRepo || localRule.gitRepo || '';
        if (!diskMeta.managed || (!npmPackage && !gitRepo)) return;

        const probed = await probeUpstreamVersion({
          npmPackage,
          gitRepo,
          currentVersion: installedVersion,
          fetchFn,
        });
        const updateAvailable = isNewerSemver(installedVersion, probed.latestVersion);
        nextSidecarUpdates.set(id, {
          installedVersion,
          latestVersion: probed.latestVersion || installedVersion,
          updateAvailable,
          gitRepo: probed.gitRepo || gitRepo,
          // The on-disk tarball is the installed version's, so it must not stand in for an update
          tarballUrl: updateAvailable ? probed.tarballUrl : probed.tarballUrl || diskMeta.tarballUrl || '',
          sha256: '',
        });
      })
    );
  }

  const rawFeaturedIds =
    remoteFeaturedIds ?? (Array.isArray(SEED_REGISTRY.featuredIds) ? SEED_REGISTRY.featuredIds : []);
  const knownIds = new Set(unsortedPackages.map((p) => p.id));
  const featuredIds = [...new Set(rawFeaturedIds.filter((id) => knownIds.has(id)))];
  const packages = sortCatalogPackages(unsortedPackages, featuredIds);

  lastCachedRegistryPackages = packages;
  lastCachedSidecarUpdates = nextSidecarUpdates;

  const catalog = {
    generatedAt: new Date().toISOString(),
    featuredIds,
    hangar: hangarUpdate,
    packages,
    sidecarUpdates: Object.fromEntries(nextSidecarUpdates),
  };

  const shouldAutoUpdate = autoUpdate ?? shouldProbe;
  if (
    shouldAutoUpdate &&
    hangarCfg.layout?.autoUpdate &&
    (hangarUpdate.updateAvailable ||
      packages.some((p) => p.updateAvailable) ||
      [...nextSidecarUpdates.values()].some((u) => u.updateAvailable))
  ) {
    await runAutoUpdates(catalog, {
      configPath, sidecarsDir, packagesDir, pluginsDir, agyConfigPath,
      rpcFn, fetchFn, execFn, porter, agyBin, delayMs,
      ...(homeDir !== undefined ? { homeDir } : {}),
    });
  }

  return catalog;
}

export function detectWorkspaceSuggestions({
  activeWorkspacePath = '',
  sidecars = [],
  registryPackages = lastCachedRegistryPackages,
  builtinTriggers = BUILTIN_WORKSPACE_TRIGGERS,
} = {}) {
  if (!activeWorkspacePath || !existsSync(activeWorkspacePath)) return [];
  const sidecarMap = new Map((sidecars || []).map((s) => [s.sidecarId, s]));
  const suggestions = [];
  const seenIds = new Set();

  const findTriggerFile = (files = []) =>
    files.find((relFile) => {
      try {
        return relFile !== '*' && existsSync(join(activeWorkspacePath, relFile));
      } catch {
        return false;
      }
    });

  for (const pkg of registryPackages || []) {
    const triggers = pkg?.workspaceTriggers?.files || [];
    if (triggers.length === 0 || triggers.includes('*')) continue;
    // An installed plugin has no per-workspace on/off for Hangar to suggest
    if (pkg.kind === 'plugin' && pkg.isInstalled) continue;
    const matchedFile = findTriggerFile(triggers);
    if (!matchedFile) continue;

    seenIds.add(pkg.id);
    const installed = sidecarMap.get(pkg.id);
    if (installed) {
      const isOpen = installed.isOpenInWorkspace ?? installed.matchesWorkspace;
      if (!isOpen || !installed.isRunning) {
        suggestions.push({
          sidecarId: pkg.id,
          name: installed.displayName || pkg.name,
          reason: `Detected ${matchedFile}`,
          actionType: 'enable',
        });
      }
    } else {
      suggestions.push({
        sidecarId: pkg.id,
        name: pkg.name,
        reason: `Detected ${matchedFile}`,
        actionType: 'install',
        gitRepo: pkg.release?.gitRepo || '',
        tarballUrl: pkg.release?.tarballUrl || '',
        sha256: pkg.release?.sha256 || '',
        version: pkg.latestVersion || '1.0.0',
      });
    }
  }

  for (const [id, spec] of Object.entries(builtinTriggers || {})) {
    if (seenIds.has(id)) continue;
    const installed = sidecarMap.get(id);
    const isOpen = installed ? (installed.isOpenInWorkspace ?? installed.matchesWorkspace) : false;
    if (!installed || (isOpen && installed.isRunning)) continue;
    const matchedFile = findTriggerFile(spec.files || []);
    if (matchedFile) {
      suggestions.push({
        sidecarId: id,
        name: installed.displayName || spec.name || id,
        reason: `Detected ${matchedFile}`,
        actionType: 'enable',
      });
    }
  }

  return suggestions;
}
