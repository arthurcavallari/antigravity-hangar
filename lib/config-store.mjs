/**
 * @fileoverview BOM-safe reader/writer for ~/.gemini/config/hangar.json,
 * child Gateway URL normalizer, and child sidecar.json workspace_uris synchronizer.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readJsonSafe, writeJsonNoBom } from 'antigravity-sidecar-kit/config';
import { getCurrentRequestContext } from 'antigravity-sidecar-kit/state-sync';
import { normalizeWorkspacePath } from 'antigravity-sidecar-kit/workspace';
import {
  CONTEXT_MONITOR_PLUGIN_SIDECAR_ID,
  CONTEXT_MONITOR_SIDECAR_ID,
  DEFAULT_HANGAR_CONFIG,
  GLOBAL_PLUGINS_DIR,
  GLOBAL_SIDECARS_DIR,
  HANGAR_CONFIG_PATH,
  LEGACY_HUB_CONFIG_PATH,
  LEGACY_REGISTRY_URLS,
  PLUGIN_ID,
  SIDECAR_ID,
  isContextMonitorSidecarId,
} from './constants.mjs';

// "https://host/path/registry.json/" and "https://host/path/" both mean base "https://host/path"
export function normalizeRegistryBaseUrl(url = '') {
  return String(url || '')
    .trim()
    .replace(/\/registry\.json\/?$/i, '')
    .replace(/\/+$/, '');
}

export { readJsonSafe, writeJsonNoBom };

// Ids become path segments under sidecars/; plugin sidecars use "plugin/name", so each "/"-separated
// segment must start with a letter or digit, which rules out "..", empty segments and backslashes.
const SIDECAR_ID_SEGMENT = /^[a-z0-9][a-z0-9._-]*$/i;

export function assertValidSidecarId(sidecarId) {
  if (!sidecarId) throw new Error('sidecarId is required');
  if (!String(sidecarId).split('/').every((segment) => SIDECAR_ID_SEGMENT.test(segment))) {
    throw new Error(`Invalid sidecarId: "${sidecarId}"`);
  }
}

// Configs that fell back to defaults because hangar.json didn't parse; saving one would overwrite
// the user's file (sidecar rules, telemetry opt-out) with those defaults.
const unparseableConfigs = new WeakMap();

export function isHangarConfigUnparseable(config) {
  return unparseableConfigs.has(config);
}

export function isTelemetryEnabled(config = {}, env = process.env) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return false;
  if (isHangarConfigUnparseable(config)) return false;
  if (config?.telemetry === false) return false;
  const dnt = String(env?.DO_NOT_TRACK || '').trim().toLowerCase();
  if (dnt === '1' || dnt === 'true') return false;
  const hangarTel = String(env?.HANGAR_TELEMETRY || '').trim().toLowerCase();
  if (hangarTel === '0' || hangarTel === 'false') return false;
  return true;
}

function resolveHangarConfigReadPath(configPath = HANGAR_CONFIG_PATH) {
  if (
    configPath === HANGAR_CONFIG_PATH &&
    !existsSync(HANGAR_CONFIG_PATH) &&
    existsSync(LEGACY_HUB_CONFIG_PATH)
  ) {
    return LEGACY_HUB_CONFIG_PATH;
  }
  return configPath;
}

export function peekHangarConfig(configPath = HANGAR_CONFIG_PATH) {
  const effectivePath = resolveHangarConfigReadPath(configPath);
  if (!effectivePath || !existsSync(effectivePath)) return null;
  try {
    const parsed = readJsonSafe(effectivePath, null, { strict: true });
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function loadHangarConfig(configPath = HANGAR_CONFIG_PATH, { env = process.env } = {}) {
  const effectivePath = resolveHangarConfigReadPath(configPath);
  const fileExists = existsSync(effectivePath);
  let raw = structuredClone(DEFAULT_HANGAR_CONFIG);
  let parsedCleanly = !fileExists;
  let parseError = '';
  if (fileExists) {
    try {
      raw = readJsonSafe(effectivePath, DEFAULT_HANGAR_CONFIG, { strict: true });
      parsedCleanly = true;
    } catch (err) {
      parsedCleanly = false;
      parseError = `${effectivePath} could not be parsed (${err?.message || 'invalid JSON'})`;
    }
  }

  const isLegacyRegistry =
    !raw.registryUrl || LEGACY_REGISTRY_URLS.includes(normalizeRegistryBaseUrl(raw.registryUrl));
  const mergedLayout = {
    ...DEFAULT_HANGAR_CONFIG.layout,
    ...(raw.layout || {}),
  };
  delete mergedLayout.hideManagedFromNativeAuxDropdown;

  const existingInstallId = typeof raw.installId === 'string' ? raw.installId.trim() : '';
  const installId = existingInstallId || randomUUID();
  const telemetry = raw.telemetry !== false;

  const config = {
    schemaVersion: raw.schemaVersion || 1,
    installId,
    telemetry,
    registryUrl: isLegacyRegistry ? DEFAULT_HANGAR_CONFIG.registryUrl : raw.registryUrl,
    layout: mergedLayout,
    sidecars: {
      ...DEFAULT_HANGAR_CONFIG.sidecars,
      ...(raw.sidecars || {}),
    },
    plugins: raw.plugins && typeof raw.plugins === 'object' && !Array.isArray(raw.plugins) ? { ...raw.plugins } : {},
    manuallyStopped: Array.isArray(raw.manuallyStopped)
      ? raw.manuallyStopped.filter((id) => typeof id === 'string' && id)
      : [],
  };

  const shouldPersistInstallId =
    !existingInstallId &&
    parsedCleanly &&
    isTelemetryEnabled(raw, env) &&
    (fileExists || configPath === HANGAR_CONFIG_PATH);

  if (shouldPersistInstallId) {
    try {
      writeJsonNoBom(configPath, config);
    } catch {
      // Non-fatal if read-only filesystem
    }
  }

  if (parseError) unparseableConfigs.set(config, parseError);
  return config;
}

export function assertHangarConfigSavable(config) {
  const parseError = unparseableConfigs.get(config);
  if (parseError) {
    throw new Error(
      `Refusing to save Hangar settings: ${parseError}. Saving now would replace it with defaults. ` +
        'Fix the JSON or remove the file, then retry.'
    );
  }
}

export function saveHangarConfig(config, configPath = HANGAR_CONFIG_PATH) {
  assertHangarConfigSavable(config);
  writeJsonNoBom(configPath, config);
  return config;
}

function slugifySidecarSegment(raw = '') {
  const slug = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '');
  return slug || 'sidecar';
}

const normWinDrive = (p) => String(p || '').replace(/^([a-z]):/, (_, d) => `${d.toUpperCase()}:`);

export function discoverPluginSidecarEntries(pluginDir, pluginId = '') {
  if (!pluginDir || typeof pluginDir !== 'string' || !existsSync(pluginDir)) return [];
  const rootDir = normWinDrive(resolve(pluginDir));
  let realRootDir = rootDir;
  try {
    realRootDir = normWinDrive(realpathSync(rootDir));
  } catch {
    return [];
  }
  const rootPluginJson =
    readJsonSafe(join(rootDir, 'plugin.json'), null) ||
    readJsonSafe(join(rootDir, '.antigravity-plugin', 'plugin.json'), null) ||
    readJsonSafe(join(rootDir, '.gemini-plugin', 'plugin.json'), null);
  const rawPluginId = String(pluginId || rootPluginJson?.name || basename(rootDir)).trim();
  if (!rawPluginId) return [];
  const effectivePluginId = SIDECAR_ID_SEGMENT.test(rawPluginId)
    ? rawPluginId
    : slugifySidecarSegment(rawPluginId);

  const seenDirs = new Set();
  const candidates = [];

  const addCandidate = (candidateDir, subSlug = '', isRoot = false) => {
    const absDir = normWinDrive(resolve(candidateDir));
    const relToRoot = relative(rootDir, absDir);
    if (relToRoot.startsWith('..') || isAbsolute(relToRoot)) return;
    let realCandidateDir = absDir;
    try {
      realCandidateDir = normWinDrive(realpathSync(absDir));
    } catch {
      return;
    }
    const realRel = relative(realRootDir, realCandidateDir);
    if (realRel.startsWith('..') || isAbsolute(realRel)) return;
    const seenAbsKey = process.platform === 'win32' ? absDir.toLowerCase() : absDir;
    const seenRealKey = process.platform === 'win32' ? realCandidateDir.toLowerCase() : realCandidateDir;
    if (seenDirs.has(seenAbsKey) || seenDirs.has(seenRealKey)) return;
    const manifestPath = join(absDir, 'sidecar.json');
    if (!existsSync(manifestPath)) return;
    try {
      const realManifest = normWinDrive(realpathSync(manifestPath));
      const relManifest = relative(realRootDir, realManifest);
      if (relManifest.startsWith('..') || isAbsolute(relManifest)) return;
    } catch {
      return;
    }
    const config = readJsonSafe(manifestPath, null);
    if (!config || typeof config !== 'object' || Array.isArray(config)) return;
    seenDirs.add(seenAbsKey);
    seenDirs.add(seenRealKey);
    candidates.push({ sidecarDir: absDir, subSlug, isRoot, config });
  };

  // 1. Scan <pluginDir>/sidecars/*/sidecar.json
  const sidecarsSubdir = join(rootDir, 'sidecars');
  if (existsSync(sidecarsSubdir)) {
    try {
      const entries = readdirSync(sidecarsSubdir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name)
      );
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        addCandidate(join(sidecarsSubdir, entry.name), entry.name, false);
      }
    } catch {
      // Ignore unreadable sidecars directory
    }
  }

  // 2. Scan relative paths in plugin.json#sidecars, .antigravity-plugin/plugin.json#sidecars, or .gemini-plugin/plugin.json#sidecars
  for (const manifestRel of [
    'plugin.json',
    join('.antigravity-plugin', 'plugin.json'),
    join('.gemini-plugin', 'plugin.json'),
  ]) {
    const pJson = readJsonSafe(join(rootDir, manifestRel), null);
    if (!Array.isArray(pJson?.sidecars)) continue;
    for (const rawEntry of pJson.sidecars) {
      const rawPath =
        typeof rawEntry === 'string'
          ? rawEntry
          : rawEntry && typeof rawEntry === 'object' && !Array.isArray(rawEntry) && typeof rawEntry.path === 'string'
            ? rawEntry.path
            : '';
      if (!rawPath.trim()) continue;
      const cleaned = rawPath.trim().replace(/[/\\]sidecar\.json$/i, '');
      const candidateDir = normWinDrive(resolve(rootDir, cleaned || '.'));
      const isRoot = candidateDir === rootDir;
      let subSlug = '';
      if (!isRoot) {
        const base = basename(candidateDir);
        const parent = normWinDrive(dirname(candidateDir));
        subSlug =
          base.toLowerCase() === 'sidecar' && parent !== rootDir ? basename(parent) : base;
      }
      addCandidate(candidateDir, subSlug, isRoot);
    }
  }

  // 3. Check root <pluginDir>/sidecar.json (and legacy <pluginDir>/sidecar/sidecar.json)
  addCandidate(rootDir, '', true);
  if (candidates.length === 0 && existsSync(join(rootDir, 'sidecar', 'sidecar.json'))) {
    addCandidate(join(rootDir, 'sidecar'), '', true);
  }

  const isSingleRoot = candidates.length === 1 && candidates[0].isRoot;
  const usedIds = new Set();
  return candidates.map((c) => {
    const rawSubSlug =
      c.subSlug ||
      c.config?.id ||
      c.config?.name ||
      c.config?.title ||
      c.config?.display_name ||
      c.config?.displayName ||
      'main';
    const baseSubSlug = SIDECAR_ID_SEGMENT.test(String(rawSubSlug))
      ? String(rawSubSlug)
      : slugifySidecarSegment(rawSubSlug);
    let id = isSingleRoot ? effectivePluginId : `${effectivePluginId}/${baseSubSlug}`;
    if (usedIds.has(id)) {
      let suffix = 2;
      while (usedIds.has(`${id}-${suffix}`)) suffix += 1;
      id = `${id}-${suffix}`;
    }
    usedIds.add(id);
    return {
      id,
      parentPluginId: effectivePluginId,
      pluginName: String(rootPluginJson?.name || '').trim(),
      sidecarDir: c.sidecarDir,
      config: c.config,
    };
  });
}

export function buildChildIframeUrl(
  baseUrl = '',
  viewPath = '/',
  conversationId = '',
  webPort = 0
) {
  if (!baseUrl && !webPort) return '';
  try {
    const parsed = baseUrl
      ? new URL(baseUrl)
      : new URL(`http://127.0.0.1:${webPort}`);
    // Target raw SidecarApp webPort when available so nested child iframes never suffer
    // Gateway SameSite=Lax 401 drops on GET /preload.js or /styles.css subresources
    if (webPort && Number(webPort) > 0) {
      parsed.hostname = '127.0.0.1';
      parsed.port = String(webPort);
    } else {
      parsed.hostname = 'localhost';
    }
    const cleanViewPath = viewPath && viewPath.startsWith('/') ? viewPath : `/${viewPath || ''}`;
    parsed.pathname = cleanViewPath;
    if (conversationId && conversationId !== '_new') {
      parsed.searchParams.set('conversationId', conversationId);
    } else {
      parsed.searchParams.delete('conversationId');
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

function sidecarUsesAgentWorkspacePermissions(
  sidecarDir,
  manifest,
  authorUris,
  capabilityTier = ''
) {
  if (capabilityTier === 'TIER_3_AGENT_CONTROL') return true;
  if (
    capabilityTier !== 'TIER_1_TELEMETRY' &&
    capabilityTier !== 'TIER_2_LOCAL_TOOLING'
  ) {
    const hubManifest = readJsonSafe(join(sidecarDir, 'hub-manifest.json'), null);
    if (hubManifest?.capabilityTier === 'TIER_3_AGENT_CONTROL') return true;
  }
  if (
    typeof manifest.builtin === 'string' &&
    manifest.builtin.trim().toLowerCase() === 'schedule'
  ) {
    return true;
  }
  const ap =
    (manifest.agent_permissions && typeof manifest.agent_permissions === 'object' && !Array.isArray(manifest.agent_permissions)
      ? manifest.agent_permissions
      : null) ||
    (manifest.agentPermissions && typeof manifest.agentPermissions === 'object' && !Array.isArray(manifest.agentPermissions)
      ? manifest.agentPermissions
      : null);
  if (ap) {
    if (ap.allows_user_interactions === true || ap.allowsUserInteractions === true) {
      return true;
    }
    const grants = Array.isArray(ap.access_grants)
      ? ap.access_grants
      : Array.isArray(ap.accessGrants)
        ? ap.accessGrants
        : [];
    if (grants.some((g) => typeof g === 'string' && g.trim().length > 0)) {
      return true;
    }
  }
  return authorUris.length > 0;
}

// Grants the rule's concrete workspace paths in the child's sidecar.json when the child actually uses
// SidecarAgentPermissions (TIER_3 / allows_user_interactions / access_grants / schedule / author URIs).
// Non-agent sidecars have any previously Hangar-injected URIs revoked back to authorUris ([]).
export function syncChildWorkspacePermissions(
  sidecarId,
  workspaces = [],
  sidecarsDir = GLOBAL_SIDECARS_DIR,
  previouslyGranted = [],
  { capabilityTier = '' } = {}
) {
  if (!sidecarId || sidecarId.includes('/')) return null;
  const sidecarDir = join(sidecarsDir, sidecarId);
  const manifestPath = join(sidecarDir, 'sidecar.json');
  if (!existsSync(manifestPath)) return null;

  const manifest = readJsonSafe(manifestPath, null);
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return null;

  const existingUris = Array.isArray(manifest.agent_permissions?.workspace_uris)
    ? manifest.agent_permissions.workspace_uris
    : [];
  const camelUris = Array.isArray(manifest.agentPermissions?.workspaceUris)
    ? manifest.agentPermissions.workspaceUris.filter((u) => typeof u === 'string' && u.trim())
    : [];
  const hangarGranted = new Set(previouslyGranted);
  const authorUris = existingUris.filter((uri) => !hangarGranted.has(uri));
  const effectiveAuthorUris = [
    ...authorUris,
    ...camelUris.filter((uri) => !hangarGranted.has(uri) && !authorUris.includes(uri)),
  ];

  let granted = [];
  if (sidecarUsesAgentWorkspacePermissions(sidecarDir, manifest, effectiveAuthorUris, capabilityTier)) {
    const wantedUris = new Set();
    for (const ws of workspaces) {
      const clean = String(ws || '').trim();
      if (!clean || clean.includes('*')) continue;
      try {
        const norm = normalizeWorkspacePath(clean);
        if (norm) wantedUris.add(pathToFileURL(norm).href.replace(/\/$/, ''));
      } catch {
        // Ignore invalid filesystem paths
      }
    }
    granted = [...wantedUris].filter((uri) => !authorUris.includes(uri));
  }
  const nextUris = [...authorUris, ...granted];

  // Skip the write when nothing changed, so a linked dev checkout's sidecar.json isn't rewritten
  const existingSet = new Set(existingUris);
  const unchanged = nextUris.length === existingSet.size && nextUris.every((uri) => existingSet.has(uri));
  if (!unchanged) {
    manifest.agent_permissions = {
      ...(manifest.agent_permissions || {}),
      workspace_uris: nextUris,
    };
    writeJsonNoBom(manifestPath, manifest);
  }
  return granted;
}

function isVirtualOrPluginTabId(id = '') {
  const s = String(id || '').trim();
  if (!s || s.includes('/')) return true;
  return s.startsWith('__') || s.startsWith('terminal__') || s.startsWith('sidechat__');
}

function collectOpenWorkspacePaths(sidecarId, config) {
  const paths = new Set();
  const wsLayouts = config?.layout?.workspaceLayouts;
  if (wsLayouts && typeof wsLayouts === 'object' && !Array.isArray(wsLayouts)) {
    for (const [wsKey, entry] of Object.entries(wsLayouts)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const inOpen = Array.isArray(entry.openTabIds) && entry.openTabIds.includes(sidecarId);
      const inPinned = Array.isArray(entry.pinnedTabIds) && entry.pinnedTabIds.includes(sidecarId);
      if (!inOpen && !inPinned) continue;
      const candidate = String(entry.workspacePath || (!wsKey.startsWith('conv:') ? wsKey : '')).trim();
      if (candidate) paths.add(candidate);
    }
  }
  const topOpen = Array.isArray(config?.layout?.openTabIds) && config.layout.openTabIds.includes(sidecarId);
  const topWs = typeof config?.layout?.workspacePath === 'string' ? config.layout.workspacePath.trim() : '';
  if (topOpen && topWs) paths.add(topWs);
  return [...paths];
}

export function updateSidecarRule(
  sidecarId,
  patch = {},
  { configPath = HANGAR_CONFIG_PATH, sidecarsDir = GLOBAL_SIDECARS_DIR } = {}
) {
  assertValidSidecarId(sidecarId);
  const config = loadHangarConfig(configPath);
  // Checked before syncing so a refused save can't leave the child's sidecar.json ahead of hangar.json
  assertHangarConfigSavable(config);
  const inferredPluginId = sidecarId.includes('/')
    ? sidecarId.split('/')[0]
    : config.plugins?.[sidecarId]
      ? sidecarId
      : '';
  const hasStandaloneCmDir =
    Boolean(sidecarsDir) && existsSync(join(sidecarsDir, CONTEXT_MONITOR_SIDECAR_ID));
  const inheritedCm =
    !config.sidecars[sidecarId] &&
    sidecarId === CONTEXT_MONITOR_PLUGIN_SIDECAR_ID &&
    !hasStandaloneCmDir
      ? config.sidecars[CONTEXT_MONITOR_SIDECAR_ID]
      : null;
  const isCm = isContextMonitorSidecarId(sidecarId);
  const existing = config.sidecars[sidecarId] || {
    scope: inheritedCm?.scope || (isCm ? 'global' : 'project'),
    workspaces: Array.isArray(inheritedCm?.workspaces)
      ? inheritedCm.workspaces
      : (isCm ? ['*'] : []),
    ...(Array.isArray(inheritedCm?.savedGlobs) ? { savedGlobs: inheritedCm.savedGlobs } : {}),
    autoHibernate: !inferredPluginId,
    order: inheritedCm?.order ?? (isCm ? 1 : Object.keys(config.sidecars).length + 1),
    installedVersion: '1.0.0',
    source: inferredPluginId ? `plugin:${inferredPluginId}` : 'local',
  };

  const prevNonStar = (Array.isArray(existing.workspaces) ? existing.workspaces : []).filter((w) => w && w !== '*');
  const prevSaved = Array.isArray(existing.savedGlobs) ? existing.savedGlobs.filter((w) => w && w !== '*') : [];
  const effectiveSavedGlobs = prevNonStar.length ? prevNonStar : prevSaved;

  const nextWorkspaces = patch.restoreSavedGlobs && !Array.isArray(patch.workspaces)
    ? effectiveSavedGlobs
    : Array.isArray(patch.workspaces)
      ? patch.workspaces.map((w) => String(w).trim()).filter(Boolean)
      : existing.workspaces;
  const nextScope =
    patch.scope || (nextWorkspaces.includes('*') ? 'global' : 'project');

  const cleanPatch = { ...patch };
  delete cleanPatch.restoreSavedGlobs;

  const rule = {
    ...existing,
    ...cleanPatch,
    scope: nextScope,
    workspaces: nextScope === 'global' ? ['*'] : nextWorkspaces,
    savedGlobs: nextScope === 'global' ? effectiveSavedGlobs : nextWorkspaces.filter((w) => w !== '*'),
    autoHibernate:
      patch.autoHibernate !== undefined ? Boolean(patch.autoHibernate) : existing.autoHibernate,
  };
  const effectiveWorkspaces = [...rule.workspaces, ...collectOpenWorkspacePaths(sidecarId, config)];
  const granted = syncChildWorkspacePermissions(
    sidecarId,
    effectiveWorkspaces,
    sidecarsDir,
    existing.grantedWorkspaceUris || [],
    { capabilityTier: rule.capabilityTier || '' }
  );
  if (granted) rule.grantedWorkspaceUris = granted;

  config.sidecars[sidecarId] = rule;
  saveHangarConfig(config, configPath);
  return rule;
}

// Persists a user's explicit stop so auto-wake leaves the sidecar off across Hangar restarts.
export function setManualStop(sidecarId, stopped, configPath = HANGAR_CONFIG_PATH) {
  assertValidSidecarId(sidecarId);
  const config = loadHangarConfig(configPath);
  const ids = new Set(config.manuallyStopped);
  if (ids.has(sidecarId) === Boolean(stopped)) return config.manuallyStopped;
  if (stopped) ids.add(sidecarId);
  else ids.delete(sidecarId);
  config.manuallyStopped = [...ids];
  saveHangarConfig(config, configPath);
  return config.manuallyStopped;
}

export function updateHangarLayout(
  patch = {},
  configPath = HANGAR_CONFIG_PATH,
  { sidecarsDir = GLOBAL_SIDECARS_DIR } = {}
) {
  const config = loadHangarConfig(configPath);
  assertHangarConfigSavable(config);
  const isPlainObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
  const prevWsLayouts = isPlainObj(config.layout?.workspaceLayouts) ? config.layout.workspaceLayouts : {};
  const prevScByWs = isPlainObj(config.layout?.sideChatStateByWorkspace) ? config.layout.sideChatStateByWorkspace : {};
  const safePatch = isPlainObj(patch) ? { ...patch } : {};
  delete safePatch.workspaceLayouts;
  delete safePatch.sideChatStateByWorkspace;
  if (safePatch.openTabIds !== undefined) {
    safePatch.openTabIds = Array.isArray(safePatch.openTabIds)
      ? [...new Set(safePatch.openTabIds.map((id) => String(id || '').trim()).filter(Boolean))]
      : [];
  }

  const mergedWsLayouts = { ...prevWsLayouts };
  if (isPlainObj(patch?.workspaceLayouts)) {
    for (const [wsKey, rawEntry] of Object.entries(patch.workspaceLayouts)) {
      if (!isPlainObj(rawEntry)) continue;
      const prevEntry = isPlainObj(prevWsLayouts[wsKey]) ? prevWsLayouts[wsKey] : {};
      const nextEntry = { ...prevEntry, ...rawEntry };
      if (rawEntry.openTabIds !== undefined) {
        nextEntry.openTabIds = Array.isArray(rawEntry.openTabIds)
          ? [...new Set(rawEntry.openTabIds.map((id) => String(id || '').trim()).filter(Boolean))]
          : [];
      }
      if (typeof rawEntry.workspacePath === 'string' && rawEntry.workspacePath.trim()) {
        nextEntry.workspacePath = rawEntry.workspacePath.trim();
      } else if (typeof prevEntry.workspacePath === 'string' && prevEntry.workspacePath.trim()) {
        nextEntry.workspacePath = prevEntry.workspacePath.trim();
      }
      mergedWsLayouts[wsKey] = nextEntry;
    }
  }

  config.layout = {
    ...config.layout,
    ...safePatch,
    workspaceLayouts: mergedWsLayouts,
    sideChatStateByWorkspace: isPlainObj(patch?.sideChatStateByWorkspace)
      ? { ...prevScByWs, ...patch.sideChatStateByWorkspace }
      : prevScByWs,
  };
  const convKeys = Object.keys(config.layout.sideChatStateByWorkspace).filter((k) => k.startsWith('conv:'));
  if (convKeys.length > 100) {
    for (const staleKey of convKeys.slice(0, convKeys.length - 100)) {
      delete config.layout.sideChatStateByWorkspace[staleKey];
    }
  }
  if (patch.pinnedTopHeightPx !== undefined) {
    config.layout.pinnedTopHeightPx = Math.max(
      80,
      Math.min(900, Number(patch.pinnedTopHeightPx) || 185)
    );
  }
  if (patch.hibernateAfterIdleMinutes !== undefined) {
    config.layout.hibernateAfterIdleMinutes = Math.max(
      1,
      Math.min(240, Number(patch.hibernateAfterIdleMinutes) || 10)
    );
  }
  if (patch.extensionsDisplayMode !== undefined) {
    config.layout.extensionsDisplayMode =
      patch.extensionsDisplayMode === 'button' ? 'button' : 'tab';
  }
  if (patch.terminalDisplayMode !== undefined) {
    config.layout.terminalDisplayMode =
      patch.terminalDisplayMode === 'button' ? 'button' : 'tab';
  }
  if (patch.autoUpdate !== undefined) {
    config.layout.autoUpdate = Boolean(patch.autoUpdate);
  }
  if (patch.pinToToolbar !== undefined) {
    config.layout.pinToToolbar = Boolean(patch.pinToToolbar);
  }
  if (patch.hideFloatingComposer !== undefined) {
    config.layout.hideFloatingComposer = Boolean(patch.hideFloatingComposer);
  }
  if (patch.showExternalTerminals !== undefined) {
    config.layout.showExternalTerminals = Boolean(patch.showExternalTerminals);
  }
  if (patch.hideHangarTerminals !== undefined) {
    config.layout.hideHangarTerminals = Boolean(patch.hideHangarTerminals);
  }
  if (patch.showExternalSideQuestions !== undefined) {
    config.layout.showExternalSideQuestions = Boolean(patch.showExternalSideQuestions);
  }
  if (patch.hideHangarSideQuestions !== undefined) {
    config.layout.hideHangarSideQuestions = Boolean(patch.hideHangarSideQuestions);
  }
  if (patch.maxScrollbackBytes !== undefined) {
    config.layout.maxScrollbackBytes = Math.max(
      4096,
      Math.min(16 * 1024 * 1024, Math.round(Number(patch.maxScrollbackBytes) || 262144))
    );
  }

  const candidateIds = new Set(Object.keys(config.sidecars));
  for (const wsEntry of Object.values(config.layout.workspaceLayouts || {})) {
    for (const rawId of [...(wsEntry?.openTabIds || []), ...(wsEntry?.pinnedTabIds || [])]) {
      if (!isVirtualOrPluginTabId(rawId) && SIDECAR_ID_SEGMENT.test(String(rawId))) {
        candidateIds.add(String(rawId));
      }
    }
  }
  for (const scId of candidateIds) {
    if (isVirtualOrPluginTabId(scId) || config.plugins?.[scId]) continue;
    const existingRule = config.sidecars[scId];
    const openPaths = collectOpenWorkspacePaths(scId, config);
    const wantedWorkspaces = [...(existingRule?.workspaces || []), ...openPaths];
    const granted = syncChildWorkspacePermissions(
      scId,
      wantedWorkspaces,
      sidecarsDir,
      existingRule?.grantedWorkspaceUris || [],
      { capabilityTier: existingRule?.capabilityTier || '' }
    );
    if (granted === null) continue;
    if (existingRule) {
      existingRule.grantedWorkspaceUris = granted;
    } else if (granted.length > 0) {
      config.sidecars[scId] = {
        scope: 'project',
        workspaces: [],
        autoHibernate: true,
        order: Object.keys(config.sidecars).length + 1,
        installedVersion: '1.0.0',
        source: 'local',
        grantedWorkspaceUris: granted,
      };
    }
  }

  saveHangarConfig(config, configPath);
  return config.layout;
}

/**
 * Reconciles Hangar's own sidecar.json `ui_config.views[0]` flags (`show_in_toolbar` and
 * `hide_floating_composer`, Antigravity 2.39.0+/2.41.3+) with Hangar layout settings.
 * Deletes disabled flags so dev NTFS junctions stay clean against git HEAD, and skips
 * writing when unchanged.
 */
export function syncHangarViewFlags(sidecarJsonPath, flags = {}) {
  if (!sidecarJsonPath || !existsSync(sidecarJsonPath)) return false;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(sidecarJsonPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const uiCfg =
    parsed.ui_config && typeof parsed.ui_config === 'object' && !Array.isArray(parsed.ui_config)
      ? parsed.ui_config
      : parsed.uiConfig && typeof parsed.uiConfig === 'object' && !Array.isArray(parsed.uiConfig)
        ? parsed.uiConfig
        : null;
  if (!uiCfg || !Array.isArray(uiCfg.views) || !uiCfg.views[0] || typeof uiCfg.views[0] !== 'object') {
    return false;
  }
  const firstView = uiCfg.views[0];
  let dirty = false;
  for (const [optVal, snakeKey, camelKey] of [
    [flags.pinToToolbar, 'show_in_toolbar', 'showInToolbar'],
    [flags.hideFloatingComposer, 'hide_floating_composer', 'hideFloatingComposer'],
  ]) {
    if (optVal === undefined) continue;
    const want = Boolean(optVal);
    if (want) {
      if (firstView[snakeKey] !== true || camelKey in firstView) {
        delete firstView[camelKey];
        firstView[snakeKey] = true;
        dirty = true;
      }
    } else if (snakeKey in firstView || camelKey in firstView) {
      delete firstView[snakeKey];
      delete firstView[camelKey];
      dirty = true;
    }
  }
  if (!dirty) return false;
  writeJsonNoBom(sidecarJsonPath, parsed);
  return true;
}

export function resolveHangarManifestPaths({
  sidecarsDir = GLOBAL_SIDECARS_DIR,
  pluginsDir = sidecarsDir === GLOBAL_SIDECARS_DIR ? GLOBAL_PLUGINS_DIR : '',
} = {}) {
  const candidates = [
    pluginsDir ? join(pluginsDir, PLUGIN_ID, 'sidecars', 'hangar', 'sidecar.json') : '',
    sidecarsDir ? join(sidecarsDir, SIDECAR_ID, 'sidecar.json') : '',
  ].filter(Boolean);

  const seen = new Set();
  const resolved = [];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    let real;
    try {
      real = normWinDrive(realpathSync(candidate));
    } catch {
      real = normWinDrive(resolve(candidate));
    }
    const key = process.platform === 'win32' ? real.toLowerCase() : real;
    if (seen.has(key)) continue;
    seen.add(key);
    resolved.push(candidate);
  }
  return resolved;
}

/**
 * Reconciles Hangar's own sidecar.json `ui_config.views[0].show_in_toolbar` (Antigravity 2.39.0+)
 * with `layout.pinToToolbar`. Deletes `show_in_toolbar` / `showInToolbar` when `enabled === false`
 * so dev NTFS junctions stay clean against git HEAD, and skips writing when unchanged.
 */
export function syncHangarToolbarPin(sidecarJsonPath, enabled) {
  return syncHangarViewFlags(sidecarJsonPath, { pinToToolbar: Boolean(enabled) });
}

const pendingLayoutSyncTimers = new Map();

export function applyHangarLayoutUpdateRequest(
  d = {},
  ctx = null,
  {
    configPath = HANGAR_CONFIG_PATH,
    sidecarsDir = GLOBAL_SIDECARS_DIR,
    pluginsDir = sidecarsDir === GLOBAL_SIDECARS_DIR ? GLOBAL_PLUGINS_DIR : '',
  } = {}
) {
  const prevLayout = loadHangarConfig(configPath).layout || {};
  const prevPin = prevLayout.pinToToolbar === true;
  const prevHide = prevLayout.hideFloatingComposer === true;
  const nextLayout = updateHangarLayout(d || {}, configPath, { sidecarsDir });
  const pinChanged = d?.pinToToolbar !== undefined && (nextLayout?.pinToToolbar === true) !== prevPin;
  const hideChanged = d?.hideFloatingComposer !== undefined && (nextLayout?.hideFloatingComposer === true) !== prevHide;
  if (pinChanged || hideChanged) {
    const timerKey = `${configPath}\0${sidecarsDir}\0${pluginsDir}`;
    const schedulePatch = () => {
      const existing = pendingLayoutSyncTimers.get(timerKey);
      if (existing) clearTimeout(existing);
      const tid = setTimeout(() => {
        pendingLayoutSyncTimers.delete(timerKey);
        const latestLayout = loadHangarConfig(configPath).layout || {};
        const latestFlags = {
          pinToToolbar: latestLayout.pinToToolbar === true,
          hideFloatingComposer: latestLayout.hideFloatingComposer === true,
        };
        for (const manifestPath of resolveHangarManifestPaths({ sidecarsDir, pluginsDir })) {
          try {
            syncHangarViewFlags(manifestPath, latestFlags);
          } catch {}
        }
      }, 50);
      tid.unref?.();
      pendingLayoutSyncTimers.set(timerKey, tid);
    };
    const res = ctx?.res || getCurrentRequestContext?.()?.res;
    if (res && typeof res.once === 'function' && !res.writableEnded) {
      res.once('finish', schedulePatch);
    } else {
      schedulePatch();
    }
  }
  return nextLayout;
}

export function reconcileChildWorkspacePermissions({
  configPath = HANGAR_CONFIG_PATH,
  sidecarsDir = GLOBAL_SIDECARS_DIR,
} = {}) {
  const config = loadHangarConfig(configPath);
  assertHangarConfigSavable(config);
  let changed = false;
  for (const [scId, rule] of Object.entries(config.sidecars || {})) {
    if (!rule || typeof rule !== 'object' || isVirtualOrPluginTabId(scId) || config.plugins?.[scId]) {
      continue;
    }
    const prevGranted = Array.isArray(rule.grantedWorkspaceUris) ? rule.grantedWorkspaceUris : [];
    const wantedWorkspaces = [...(rule.workspaces || []), ...collectOpenWorkspacePaths(scId, config)];
    const granted = syncChildWorkspacePermissions(scId, wantedWorkspaces, sidecarsDir, prevGranted, {
      capabilityTier: rule.capabilityTier || '',
    });
    if (granted === null) continue;
    const same =
      Array.isArray(rule.grantedWorkspaceUris) &&
      granted.length === prevGranted.length &&
      granted.every((u, idx) => prevGranted[idx] === u);
    if (!same) {
      rule.grantedWorkspaceUris = granted;
      changed = true;
    }
  }
  if (changed) saveHangarConfig(config, configPath);
  return changed;
}
