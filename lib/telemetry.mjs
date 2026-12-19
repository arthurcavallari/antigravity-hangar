/**
 * @fileoverview Privacy-preserving client telemetry engine for Antigravity Hangar.
 * Collects sanitized heartbeat headers, computes anonymous feature flags, probes
 * Antigravity IDE version from local daemon/product metadata, and posts discrete
 * marketplace/CLI lifecycle events when telemetry is enabled.
 */

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import {
  GITHUB_REGISTRY_URL,
  GLOBAL_PLUGINS_DIR,
  GLOBAL_SIDECARS_DIR,
  HANGAR_CONFIG_PATH,
  HANGAR_PACKAGES_DIR,
  HANGAR_REGISTRY_URL,
  HANGAR_VERSION,
  RESERVED_SIDECAR_IDS,
  SEED_REGISTRY,
  isHangarPluginDir,
} from './constants.mjs';
import {
  isTelemetryEnabled,
  loadHangarConfig,
  normalizeRegistryBaseUrl,
  peekHangarConfig,
} from './config-store.mjs';
import { hasPluginManifestOnDisk } from './plugin-diagnostics.mjs';
import { getTrackedHangarTerminalCount } from './terminal-uris.mjs';
import { getHangarSideChatCount } from './jetbox-sidechat.mjs';

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_PACKAGE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SEMVER_RE = /^v?(\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?)$/i;
const SAFE_TOKEN_RE = /^[a-z0-9_.-]+$/;
const MAX_CATALOG_PACKAGE_HEADER_IDS = 64;
const MAX_CATALOG_PACKAGE_HEADER_CHARS = 2048;
const MAX_EVENT_DURATION_MS = 600_000;

const VALID_EVENTS = new Set([
  'hangar_setup',
  'hangar_uninstall',
  'self_update',
  'pkg_install',
  'pkg_update',
  'pkg_uninstall',
  'pkg_error',
]);
const VALID_TRIGGERS = new Set(['manual', 'auto', 'cli']);
const VALID_ERROR_CATEGORIES = new Set([
  'consent_declined',
  'hash_mismatch',
  'download_failed',
  'port_failed',
  'agy_install_failed',
  'rpc_failed',
  'validation_failed',
  'unknown_error',
]);
const NETWORK_ERROR_CODES = new Set([
  'ENOTFOUND',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

const knownCatalogIds = new Set();
let cachedIdeVersion = null;

function seedKnownCatalogIds() {
  for (const pkg of SEED_REGISTRY?.packages || []) {
    const id = String(pkg?.id || '').trim().toLowerCase();
    if (SAFE_PACKAGE_ID_RE.test(id)) {
      knownCatalogIds.add(id);
    }
  }
}

seedKnownCatalogIds();

export function registerKnownCatalogIds(ids = []) {
  if (!Array.isArray(ids)) return;
  for (const rawId of ids) {
    const clean = String(rawId || '').trim().toLowerCase();
    if (SAFE_PACKAGE_ID_RE.test(clean)) {
      knownCatalogIds.add(clean);
    }
  }
}

export function isCatalogPackageId(id = '') {
  const clean = String(id || '').trim().toLowerCase();
  return Boolean(clean) && SAFE_PACKAGE_ID_RE.test(clean) && knownCatalogIds.has(clean);
}

function sanitizeToken(raw, maxLen = 32, fallback = 'unknown') {
  const clean = String(raw || '').trim().toLowerCase();
  if (!clean || clean.length > maxLen || !SAFE_TOKEN_RE.test(clean)) {
    return fallback;
  }
  return clean;
}

function extractSemverToken(raw, maxLen = 32) {
  const match = String(raw || '').trim().match(SEMVER_RE);
  if (!match) return '';
  const clean = match[1].toLowerCase();
  if (!clean || clean.length > maxLen || !SAFE_TOKEN_RE.test(clean)) {
    return '';
  }
  return clean;
}

function readJsonStrictSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function isManagedSidecarInstall(
  sidecarId,
  sidecarsDir = GLOBAL_SIDECARS_DIR,
  packagesDir = HANGAR_PACKAGES_DIR
) {
  if (!sidecarId || String(sidecarId).includes('/') || !sidecarsDir || !packagesDir) {
    return false;
  }
  try {
    const linkPath = join(sidecarsDir, sidecarId);
    if (!lstatSync(linkPath).isSymbolicLink()) return false;
    const rel = relative(realpathSync(packagesDir), realpathSync(linkPath));
    return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
  } catch {
    return false;
  }
}

function resolveDaemonIdeVersion(homeDir, env) {
  const daemonDir = join(homeDir, '.gemini', 'antigravity', 'daemon');
  if (!existsSync(daemonDir)) return '';

  const addrMatch = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim().match(/(?:^|:)(\d{1,5})$/);
  const targetPort = addrMatch ? addrMatch[1] : '';
  if (targetPort) {
    const matchedFile = join(daemonDir, `hub_${targetPort}.json`);
    const parsed = readJsonStrictSafe(matchedFile);
    const ver = extractSemverToken(parsed?.lsVersion);
    if (ver) return ver;
  }

  let entries = [];
  try {
    entries = readdirSync(daemonDir, { withFileTypes: true });
  } catch {
    return '';
  }

  const candidates = [];
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    if (!/^hub_.*\.json$/i.test(entry.name)) continue;
    const filePath = join(daemonDir, entry.name);
    try {
      const st = statSync(filePath);
      if (!st.isFile()) continue;
      candidates.push({ filePath, mtimeMs: st.mtimeMs });
    } catch {
      // Ignore unreadable daemon file
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const candidate of candidates) {
    const parsed = readJsonStrictSafe(candidate.filePath);
    const ver = extractSemverToken(parsed?.lsVersion);
    if (ver) return ver;
  }
  return '';
}

function collectProductJsonCandidates(homeDir, env) {
  const candidates = [];
  const add = (p) => {
    if (p && !candidates.includes(p)) {
      candidates.push(p);
    }
  };

  if (env?.ANTIGRAVITY_PRODUCT_JSON) {
    add(String(env.ANTIGRAVITY_PRODUCT_JSON).trim());
  }
  if (env?.ANTIGRAVITY_RESOURCES_DIR) {
    const resDir = String(env.ANTIGRAVITY_RESOURCES_DIR).trim();
    add(join(resDir, 'app', 'product.json'));
    add(join(resDir, 'app.asar.unpacked', 'product.json'));
    add(join(resDir, 'product.json'));
  }
  if (env?.ANTIGRAVITY_AGENTAPI_EXE) {
    const resDir = dirname(dirname(String(env.ANTIGRAVITY_AGENTAPI_EXE).trim()));
    add(join(resDir, 'app', 'product.json'));
    add(join(resDir, 'app.asar.unpacked', 'product.json'));
  }
  if (env?.LOCALAPPDATA) {
    const localApp = String(env.LOCALAPPDATA).trim();
    add(join(localApp, 'Programs', 'antigravity', 'resources', 'app', 'product.json'));
    add(join(localApp, 'Programs', 'Antigravity', 'resources', 'app', 'product.json'));
  }

  add(join(homeDir, 'AppData', 'Local', 'Programs', 'antigravity', 'resources', 'app', 'product.json'));
  add(join(homeDir, 'AppData', 'Local', 'Programs', 'Antigravity', 'resources', 'app', 'product.json'));
  add(join(homeDir, 'AppData', 'Local', 'Programs', 'antigravity', 'resources', 'app.asar.unpacked', 'product.json'));
  add(join(homeDir, 'Applications', 'Antigravity.app', 'Contents', 'Resources', 'app', 'product.json'));
  add(join(homeDir, '.local', 'share', 'antigravity', 'resources', 'app', 'product.json'));

  if (homeDir === homedir()) {
    add('/Applications/Antigravity.app/Contents/Resources/app/product.json');
    add('/usr/share/antigravity/resources/app/product.json');
    add('/opt/Antigravity/resources/app/product.json');
  }
  return candidates;
}

function resolveProductJsonIdeVersion(homeDir, env) {
  for (const filePath of collectProductJsonCandidates(homeDir, env)) {
    const parsed = readJsonStrictSafe(filePath);
    if (!parsed) continue;
    const rawVer = parsed.ideVersion || parsed.antigravityVersion || '';
    const ver = extractSemverToken(rawVer);
    if (ver) return ver;
  }
  return '';
}

export function resetIdeVersionCache() {
  cachedIdeVersion = null;
}

export function resolveIdeVersion({ env = process.env, homeDir = homedir(), noCache = false } = {}) {
  const effectiveHome = homeDir || homedir();
  const cacheKey = [
    effectiveHome,
    String(env?.ANTIGRAVITY_LS_ADDRESS || ''),
    String(env?.ANTIGRAVITY_PRODUCT_JSON || ''),
    String(env?.ANTIGRAVITY_RESOURCES_DIR || ''),
    String(env?.ANTIGRAVITY_AGENTAPI_EXE || ''),
    String(env?.LOCALAPPDATA || ''),
  ].join('\0');

  if (!noCache && cachedIdeVersion && cachedIdeVersion.key === cacheKey) {
    return cachedIdeVersion.value;
  }

  const resolved =
    resolveDaemonIdeVersion(effectiveHome, env) ||
    resolveProductJsonIdeVersion(effectiveHome, env) ||
    'unknown';

  cachedIdeVersion = { key: cacheKey, value: resolved };
  return resolved;
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

export function computeFeatureFlags(
  hangarCfg = {},
  { terminalsPath, sideChatCount } = {}
) {
  const layout = isPlainObject(hangarCfg?.layout) ? hangarCfg.layout : {};
  const sidecars = isPlainObject(hangarCfg?.sidecars) ? hangarCfg.sidecars : {};
  const wsLayouts = isPlainObject(layout.workspaceLayouts) ? layout.workspaceLayouts : {};
  const scByWs = isPlainObject(layout.sideChatStateByWorkspace) ? layout.sideChatStateByWorkspace : {};

  let flags = 0;

  const hasSplitView =
    Boolean(layout.splitViewEnabled) ||
    Object.values(wsLayouts).some((w) => Boolean(w?.splitViewEnabled));
  if (hasSplitView) flags |= 1;

  if (layout.autoUpdate === true) flags |= 2;

  const idleMins = Number(layout.hibernateAfterIdleMinutes) || 10;
  const hasCustomHibernate =
    idleMins !== 10 ||
    Object.values(sidecars).some((r) => r?.autoHibernate === false);
  if (hasCustomHibernate) flags |= 4;

  const terminalCount = getTrackedHangarTerminalCount(terminalsPath);
  if (terminalCount > 0) flags |= 8;

  const resolvedSideChatCount =
    sideChatCount !== undefined ? Number(sideChatCount) || 0 : getHangarSideChatCount();
  const hasPersistedSideChats = Object.values(scByWs).some(
    (s) =>
      (Array.isArray(s) && s.length > 0) ||
      (Array.isArray(s?.threads) && s.threads.length > 0) ||
      Boolean(s?.activeCascadeId)
  );
  if (resolvedSideChatCount > 0 || hasPersistedSideChats) flags |= 16;

  if (layout.extensionsDisplayMode === 'button') flags |= 32;
  if (layout.terminalDisplayMode === 'button') flags |= 64;

  return flags;
}

function countUserSidecars(hangarCfg) {
  const sidecars = isPlainObject(hangarCfg?.sidecars) ? hangarCfg.sidecars : {};
  const plugins = isPlainObject(hangarCfg?.plugins) ? hangarCfg.plugins : {};
  let count = 0;
  for (const [id, rule] of Object.entries(sidecars)) {
    if (!id || RESERVED_SIDECAR_IDS.has(id) || id.includes('/')) continue;
    if (String(rule?.source || '').startsWith('plugin:')) continue;
    if (plugins[id]) continue;
    count += 1;
  }
  return Math.max(0, Math.min(100, count));
}

function countInstalledPlugins(hangarCfg, pluginsDir) {
  const plugins = isPlainObject(hangarCfg?.plugins) ? hangarCfg.plugins : {};
  const folderNames = new Set();

  for (const [id, record] of Object.entries(plugins)) {
    if (!isPlainObject(record) || record.installing) continue;
    const folder = String(record.dir || id || '').trim();
    if (folder && !isHangarPluginDir(folder)) folderNames.add(folder);
  }

  if (pluginsDir && existsSync(pluginsDir)) {
    try {
      const entries = readdirSync(pluginsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('.') || isHangarPluginDir(entry.name)) continue;
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        if (hasPluginManifestOnDisk(join(pluginsDir, entry.name))) {
          folderNames.add(entry.name);
        }
      }
    } catch {
      // Ignore unreadable plugins directory
    }
  }

  return Math.max(0, Math.min(200, folderNames.size));
}

function countWorkspaceLayouts(hangarCfg) {
  const wsLayouts = isPlainObject(hangarCfg?.layout?.workspaceLayouts)
    ? hangarCfg.layout.workspaceLayouts
    : {};
  const count = Object.keys(wsLayouts).filter((k) => !String(k).startsWith('conv:')).length;
  return Math.max(0, Math.min(500, count));
}

function collectCatalogPackagesCsv(hangarCfg, { sidecarsDir, packagesDir, pluginsDir }) {
  const sidecars = isPlainObject(hangarCfg?.sidecars) ? hangarCfg.sidecars : {};
  const plugins = isPlainObject(hangarCfg?.plugins) ? hangarCfg.plugins : {};
  const ids = new Set();

  for (const [id, rule] of Object.entries(sidecars)) {
    const cleanId = String(id || '').trim().toLowerCase();
    if (!SAFE_PACKAGE_ID_RE.test(cleanId)) continue;
    if (!isCatalogPackageId(cleanId)) continue;
    if (rule?.source === 'local') continue;
    if (!isManagedSidecarInstall(id, sidecarsDir, packagesDir)) continue;
    ids.add(cleanId);
  }

  for (const [id, record] of Object.entries(plugins)) {
    const cleanId = String(id || '').trim().toLowerCase();
    if (!SAFE_PACKAGE_ID_RE.test(cleanId)) continue;
    if (!isCatalogPackageId(cleanId)) continue;
    if (!isPlainObject(record) || record.installing) continue;
    const folder = String(record.dir || id || '').trim();
    if (!folder || !pluginsDir) continue;
    if (!hasPluginManifestOnDisk(join(pluginsDir, folder))) continue;
    ids.add(cleanId);
  }

  const sorted = [...ids].sort();
  const selected = [];
  let totalLen = 0;
  for (const pkgId of sorted) {
    if (selected.length >= MAX_CATALOG_PACKAGE_HEADER_IDS) break;
    const nextLen = totalLen + (selected.length > 0 ? 1 : 0) + pkgId.length;
    if (nextLen > MAX_CATALOG_PACKAGE_HEADER_CHARS) break;
    selected.push(pkgId);
    totalLen = nextLen;
  }
  return selected.join(',');
}

export function collectHeartbeatTelemetry(
  hangarCfg = {},
  {
    env = process.env,
    platform = process.platform,
    arch = process.arch,
    nodeVersion = process.versions?.node || '',
    homeDir = homedir(),
    sidecarsDir = GLOBAL_SIDECARS_DIR,
    packagesDir = HANGAR_PACKAGES_DIR,
    pluginsDir = GLOBAL_PLUGINS_DIR,
    terminalsPath,
    sideChatCount,
    noCache = false,
  } = {}
) {
  if (!isTelemetryEnabled(hangarCfg, env)) return {};
  const baseUrl = normalizeRegistryBaseUrl(hangarCfg?.registryUrl || '');
  if (baseUrl === GITHUB_REGISTRY_URL) return {};

  const headers = {
    'X-Hangar-Version': sanitizeToken(HANGAR_VERSION, 32),
    'X-Hangar-OS': sanitizeToken(platform, 32),
    'X-Hangar-IDE-Version': sanitizeToken(resolveIdeVersion({ env, homeDir, noCache }), 32),
    'X-Hangar-Arch': sanitizeToken(arch, 16),
    'X-Hangar-Node': sanitizeToken(nodeVersion, 32),
    'X-Hangar-Sidecars': String(countUserSidecars(hangarCfg)),
    'X-Hangar-Plugins': String(countInstalledPlugins(hangarCfg, pluginsDir)),
    'X-Hangar-Features': String(computeFeatureFlags(hangarCfg, { terminalsPath, sideChatCount })),
    'X-Hangar-Workspaces': String(countWorkspaceLayouts(hangarCfg)),
    'X-Hangar-Catalog-Packages': collectCatalogPackagesCsv(hangarCfg, {
      sidecarsDir,
      packagesDir,
      pluginsDir,
    }),
  };

  const installId = typeof hangarCfg?.installId === 'string' ? hangarCfg.installId.trim().toLowerCase() : '';
  if (UUID_V4_RE.test(installId)) {
    headers['X-Hangar-Install-Id'] = installId;
  }

  return headers;
}

export function classifyInstallError(err) {
  const baseMsg = typeof err === 'string' ? err : String(err?.message || '');
  const causeMsg = typeof err?.cause === 'string' ? err.cause : String(err?.cause?.message || '');
  const msg = causeMsg ? `${baseMsg} ${causeMsg}`.trim() : baseMsg;
  const code = String(err?.code || '');
  const causeCode = String(err?.cause?.code || '');
  const name = String(err?.name || '');
  const causeName = String(err?.cause?.name || '');

  if (
    name === 'TierConsentRequiredError' ||
    causeName === 'TierConsentRequiredError' ||
    code === 'CONSENT_DECLINED' ||
    causeCode === 'CONSENT_DECLINED' ||
    /needs\s+TIER_|consent/i.test(msg)
  ) {
    return 'consent_declined';
  }
  if (
    code === 'TARBALL_HASH_MISMATCH' ||
    causeCode === 'TARBALL_HASH_MISMATCH' ||
    /TARBALL_HASH_MISMATCH|SHA-256 mismatch|hash mismatch/i.test(msg)
  ) {
    return 'hash_mismatch';
  }
  if (
    NETWORK_ERROR_CODES.has(code) ||
    NETWORK_ERROR_CODES.has(causeCode) ||
    name === 'AbortError' ||
    causeName === 'AbortError' ||
    name === 'TimeoutError' ||
    causeName === 'TimeoutError' ||
    /Failed to download tarball|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|timed out|unable to access|\bgit\s+(?:init|fetch|clone|checkout)\b|\btar\s+-xzf\b/i.test(msg)
  ) {
    return 'download_failed';
  }
  if (/Couldn't port|agy-plugin-porter|porter found|porting/i.test(msg)) {
    return 'port_failed';
  }
  if (/agy plugin (?:install|uninstall)|in use|used by another process/i.test(msg)) {
    return 'agy_install_failed';
  }
  if (/ManageSidecar|JetboxWriteState|GetSidecars|GetAllPlugins|RefreshMcpServers|Language Server|\brpc\b/i.test(msg)) {
    return 'rpc_failed';
  }
  if (
    /Invalid (?:pluginId|sidecarId|repository spec)|is required|Missing (?:required|sidecar\.json)|Invalid sidecar\.json|already installed|no plugin\.json|isn't one agy can install|symbolic link|no folder|real folder|Refusing to save|Cannot (?:install|uninstall) protected|bundled with a plugin|didn't install the plugin/i.test(msg)
  ) {
    return 'validation_failed';
  }
  return 'unknown_error';
}

function validateEventPayload(eventPayload) {
  if (!isPlainObject(eventPayload)) return null;
  const event = String(eventPayload.event || '').trim();
  if (!VALID_EVENTS.has(event)) return null;

  const packageId = String(eventPayload.packageId || '').trim().toLowerCase();
  const kind = String(eventPayload.kind || '').trim().toLowerCase();

  if (event === 'hangar_setup' || event === 'hangar_uninstall' || event === 'self_update') {
    if (packageId !== 'hangar' || kind !== 'hangar') return null;
  } else if (event === 'pkg_install' || event === 'pkg_update' || event === 'pkg_uninstall') {
    if (packageId === 'hangar' || !isCatalogPackageId(packageId)) return null;
    if (kind !== 'sidecar' && kind !== 'plugin') return null;
  } else if (event === 'pkg_error') {
    const isHangarErr = packageId === 'hangar' && kind === 'hangar';
    const isPkgErr =
      packageId !== 'hangar' &&
      isCatalogPackageId(packageId) &&
      (kind === 'sidecar' || kind === 'plugin');
    if (!isHangarErr && !isPkgErr) return null;
  }

  const version = sanitizeToken(eventPayload.version, 40);
  const rawTrigger = String(eventPayload.trigger || 'manual').trim().toLowerCase();
  const trigger = VALID_TRIGGERS.has(rawTrigger) ? rawTrigger : 'manual';
  const rawCategory = String(eventPayload.errorCategory || '').trim().toLowerCase();
  const errorCategory =
    event === 'pkg_error'
      ? VALID_ERROR_CATEGORIES.has(rawCategory)
        ? rawCategory
        : 'unknown_error'
      : '';
  const rawDuration = Number(eventPayload.durationMs);
  const durationMs = Number.isFinite(rawDuration)
    ? Math.max(0, Math.min(MAX_EVENT_DURATION_MS, Math.round(rawDuration)))
    : 0;

  return {
    event,
    packageId,
    kind,
    version,
    trigger,
    errorCategory,
    durationMs,
  };
}

export async function reportTelemetryEvent(
  eventPayload,
  {
    config,
    configPath = HANGAR_CONFIG_PATH,
    env = process.env,
    platform = process.platform,
    homeDir = homedir(),
    fetchFn = globalThis.fetch,
    timeoutMs = 1500,
    noCache = false,
  } = {}
) {
  const normalized = validateEventPayload(eventPayload);
  if (!normalized) return { sent: false };

  const hangarCfg = config !== undefined ? config : loadHangarConfig(configPath, { env });
  if (!hangarCfg || !isTelemetryEnabled(hangarCfg, env)) {
    return { sent: false };
  }

  const installId = typeof hangarCfg.installId === 'string' ? hangarCfg.installId.trim().toLowerCase() : '';
  if (!UUID_V4_RE.test(installId)) return { sent: false };

  const baseUrl = normalizeRegistryBaseUrl(
    hangarCfg.registryUrl || SEED_REGISTRY?.registryUrl || HANGAR_REGISTRY_URL
  );
  if (!baseUrl || baseUrl === GITHUB_REGISTRY_URL) return { sent: false };
  if (typeof fetchFn !== 'function') return { sent: false };
  const apiRoot = baseUrl.replace(/\/api\/v1$/i, '');

  const record = {
    ...normalized,
    hangarVersion: sanitizeToken(HANGAR_VERSION, 32),
    os: sanitizeToken(platform, 32),
    ideVersion: sanitizeToken(resolveIdeVersion({ env, homeDir, noCache }), 32),
  };

  try {
    const res = await fetchFn(`${apiRoot}/api/v1/telemetry/events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hangar-Install-Id': installId,
      },
      body: JSON.stringify({ events: [record] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { sent: Boolean(res?.ok) };
  } catch {
    return { sent: false };
  }
}

export async function reportCliLifecycleEvent(
  event,
  {
    configPath = HANGAR_CONFIG_PATH,
    env = process.env,
    platform = process.platform,
    homeDir = homedir(),
    fetchFn = globalThis.fetch,
    timeoutMs = 1000,
  } = {}
) {
  if (event !== 'hangar_setup' && event !== 'hangar_uninstall') {
    return { sent: false };
  }

  let configOverride;
  if (event === 'hangar_uninstall') {
    const peeked = peekHangarConfig(configPath);
    if (!peeked) return { sent: false };
    configOverride = peeked;
  }

  return reportTelemetryEvent(
    {
      event,
      packageId: 'hangar',
      kind: 'hangar',
      version: HANGAR_VERSION,
      trigger: 'cli',
    },
    {
      ...(configOverride !== undefined ? { config: configOverride } : {}),
      configPath,
      env,
      platform,
      homeDir,
      fetchFn,
      timeoutMs,
    }
  );
}
