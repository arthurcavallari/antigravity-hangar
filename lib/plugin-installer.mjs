/**
 * @fileoverview Plugin installer for Antigravity Hangar. Downloads a registry plugin, ports it with
 * agy-plugin-porter when it comes from another tool (Claude Code, Gemini CLI, Cursor, Roo/Kilo, Codex),
 * audits it, installs it with `agy plugin install`, and enables it through the Language Server. Also
 * lists installed plugins and uninstalls the ones Hangar installed.
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeLinkOrDir } from 'antigravity-sidecar-kit/setup';
import { lintPluginOrSidecar } from 'antigravity-sidecar-kit/validator';
import { GLOBAL_PLUGINS_DIR, HANGAR_CONFIG_PATH, HANGAR_PACKAGES_DIR } from './constants.mjs';
import {
  hasPluginManifestOnDisk,
  inspectInstalledPluginHealth,
  invalidatePluginDiagnosticsCache,
  readPluginManifestMeta,
} from './plugin-diagnostics.mjs';
import {
  assertHangarConfigSavable,
  isHangarConfigUnparseable,
  loadHangarConfig,
  readJsonSafe,
  saveHangarConfig,
  writeJsonNoBom,
} from './config-store.mjs';
import { hangarRpc, invalidateStateReads } from './ls-rpc.mjs';
import { tierRank, verifyTarballSha256 } from './package-installer.mjs';
import { downloadRemoteSource, parseGitRepoSpec, swapIntoPlace } from './remote-source.mjs';
import { classifyInstallError, isCatalogPackageId, reportTelemetryEvent } from './telemetry.mjs';

// What `agy plugin install` accepts as a plugin name, which becomes the plugin's folder name
const PLUGIN_NAME = /^[a-z0-9][a-z0-9_-]*$/;
const PORT_SOURCES = new Set(['claude', 'gemini', 'cursor', 'roo', 'codex', 'auto']);

// agy-plugin-porter is loaded on first use, so Hangar still starts, and installs sidecars, if an update
// couldn't install it.
let porterModule = null;
async function loadPorter() {
  try {
    porterModule ??= await import('agy-plugin-porter');
    return porterModule;
  } catch (err) {
    throw new Error(`Hangar can't install plugins without agy-plugin-porter: ${err.message}`);
  }
}

function toFsPath(rawPath) {
  if (!rawPath) return '';
  const str = String(rawPath);
  if (/^file:\/\//i.test(str)) {
    try {
      return fileURLToPath(str);
    } catch {
      try {
        return decodeURIComponent(new URL(str).pathname);
      } catch {
        return str.replace(/^file:\/\/+/i, '/');
      }
    }
  }
  return str;
}

const stripVersionSuffix = (dir) => String(dir || '').split('@')[0];
const matchesPluginDir = (actualDir, expectedDir) =>
  Boolean(actualDir && expectedDir) &&
  (actualDir === expectedDir || stripVersionSuffix(actualDir) === expectedDir);

export const pluginDirOf = (plugin) => {
  const fsPath = toFsPath(String(plugin?.path || ''));
  const parts = fsPath.split(/[\\/]/).filter(Boolean);
  const pluginsIdx = parts.lastIndexOf('plugins');
  if (pluginsIdx >= 0 && pluginsIdx < parts.length - 1) {
    return parts[pluginsIdx + 1];
  }
  return parts.pop() || '';
};
const enablePlugin = (dir, rpcFn) =>
  rpcFn('JetboxWriteState', { userConfig: { plugins: { [dir]: { enabled: true } } } });

// Antigravity lists a plugin as soon as it's installed (seen live on 2.25 and 2.26), so a plugin only waits for
// a restart if it still isn't in GetAllPlugins after a short wait. The cached list is dropped before each read.
async function waitUntilListed(dir, rpcFn, { pollMs = 250, maxWaitMs = 2000 } = {}) {
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    invalidateStateReads();
    const res = await rpcFn('GetAllPlugins', {}).catch(() => null);
    if ((res?.plugins || []).some((p) => matchesPluginDir(pluginDirOf(p), dir))) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

// Changes whenever the audit finds something different, so consent given for one scan can't cover another
export function flagsDigest(flags = []) {
  if (!flags.length) return '';
  const keys = flags.map((f) => [f.kind, f.severity, f.file || '', f.line || 0].join(':')).sort();
  return createHash('sha256').update(keys.join('\n')).digest('hex').slice(0, 16);
}
export const computeFlagsDigest = flagsDigest;

// Maps an /api/store request body onto installRemotePlugin() and previewPluginPort() options
export function pluginRequest(data = {}) {
  const str = (v) => (typeof v === 'string' ? v : '');
  return {
    pluginId: str(data?.pluginId),
    gitRepo: str(data?.gitRepo),
    tarballUrl: str(data?.tarballUrl),
    sha256: str(data?.sha256),
    ref: str(data?.ref),
    path: str(data?.path),
    port: data?.port && typeof data.port === 'object' ? { from: str(data.port.from) } : null,
    version: str(data?.version),
    acceptedTier: str(data?.acceptedTier) || 'TIER_1_TELEMETRY',
    acceptedFlags: str(data?.acceptedFlags),
  };
}

// The id names the plugin's folder, so it's refused rather than rewritten when it isn't already valid
function assertPluginId(pluginId) {
  if (!PLUGIN_NAME.test(String(pluginId || ''))) throw new Error(`Invalid pluginId: "${pluginId}"`);
  return pluginId;
}

function resolveRequest({ pluginId, gitRepo, tarballUrl, ref, port }) {
  const id = assertPluginId(pluginId);
  if (!gitRepo && !tarballUrl) throw new Error('Either gitRepo or tarballUrl is required to install a plugin');
  const { repoUrl, gitRef } = parseGitRepoSpec(gitRepo);
  const pinnedRef = ref || gitRef;
  if (port) {
    if (!PORT_SOURCES.has(port.from)) throw new Error(`Unknown port source: "${port.from}"`);
    // A port is built from the upstream on this machine, so it must be pinned to stay reproducible
    if (!repoUrl || !pinnedRef) throw new Error(`${id} is ported, so it needs a gitRepo pinned to a tag or commit`);
  }
  return { id, repoUrl, gitRef: pinnedRef };
}

// A symlink in the download could pull a file from outside it (an SSH key, say) into the plugin
function assertNoSymlinks(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    if (entry.isSymbolicLink()) throw new Error(`The download contains a symbolic link (${entry.name}); Hangar won't install it`);
    if (entry.isDirectory()) assertNoSymlinks(join(dir, entry.name));
  }
}

// Downloads the package into workDir and builds the plugin to install in workDir/plugin. Ported plugins
// go through agy-plugin-porter; native ones are copied and get the same audit the porter runs.
async function buildPlugin({ id, repoUrl, gitRef, tarballUrl, sha256, path, port, workDir, porter, fetchFn, execFn }) {
  const srcRoot = join(workDir, 'src');
  mkdirSync(srcRoot);
  const verifiedFetchFn = tarballUrl && sha256
    ? async (url, init) => {
        const res = await fetchFn(url, init);
        if (!res?.ok) return res;
        const ab = await res.arrayBuffer();
        verifyTarballSha256(Buffer.from(ab), sha256);
        return { ...res, ok: true, status: res.status, arrayBuffer: async () => ab };
      }
    : fetchFn;
  await downloadRemoteSource({
    id, cleanRepo: repoUrl, gitRef, tarballUrl, sha256, destDir: srcRoot, packagesDir: workDir, fetchFn: verifiedFetchFn, execFn,
  });
  const srcDir = resolve(srcRoot, path || '.');
  const rel = relative(srcRoot, srcDir);
  if (rel.startsWith('..') || isAbsolute(rel) || !existsSync(srcDir)) {
    throw new Error(`There's no folder "${path}" in ${id}'s download`);
  }
  assertNoSymlinks(srcDir);

  const outDir = join(workDir, 'plugin');
  const { portPackage, auditPlugin } = porter || (await loadPorter());
  let report;
  let lintReport;
  if (port) {
    try {
      ({ report } = await portPackage({ srcDir, outDir, slug: id }));
    } catch (err) {
      throw new Error(`Couldn't port ${id}: ${err.message}`);
    }
    if (port.from !== 'auto' && !report.ecosystems.includes(port.from)) {
      throw new Error(`${id} is listed as a ${port.from} plugin, but the porter found ${report.ecosystems.join(' + ') || 'nothing it knows'}`);
    }
    lintReport = lintPluginOrSidecar(outDir, { fix: true });
    if (typeof auditPlugin === 'function') {
      const postAudit = auditPlugin(outDir);
      const preFlags = (report.flags || []).filter((f) => f.kind === 'unicode-tags-stripped');
      report = {
        ...report,
        flags: [...preFlags, ...postAudit.flags],
        tier: postAudit.tier,
        tierReasons: postAudit.reasons?.length ? postAudit.reasons : report.tierReasons,
      };
    }
  } else {
    if (!existsSync(join(srcDir, 'plugin.json'))) {
      throw new Error(`${id} has no plugin.json${path ? ` in ${path}` : ''}; a plugin from another tool needs a "port" entry`);
    }
    cpSync(srcDir, outDir, { recursive: true, filter: (p) => !/[\\/]\.git$/.test(p) });
    lintReport = lintPluginOrSidecar(outDir, { fix: true });
    const audit = auditPlugin(outDir);
    report = {
      ecosystems: ['antigravity'], ported: [], unported: [], warnings: audit.warnings,
      flags: audit.flags, tier: audit.tier, tierReasons: audit.reasons,
    };
  }
  const manifest = readJsonSafe(join(outDir, 'plugin.json'), {});
  if (!PLUGIN_NAME.test(String(manifest?.name || ''))) {
    throw new Error(`${id}'s plugin.json name "${manifest?.name ?? ''}" isn't one agy can install (use a-z, 0-9, "-" and "_")`);
  }
  return { outDir, report, lintReport, dir: manifest.name, version: String(manifest.version || '') };
}

// What the consent dialog shows: item names, reasons and audit findings, never whole files
function portSummary({ ecosystems = [], ported = [], unported = [], warnings = [], flags = [], tier, tierReasons = [] }) {
  return { ecosystems, ported, unported, warnings, flags, tier, tierReasons };
}

// agy plugin install replaces a folder of the same name without asking, so only a plugin Hangar installed
// under this id may be replaced; any other plugin with that name belongs to the user
function assertReplaceablePlugin(dir, record, pluginsDir) {
  if (record?.dir === dir || !existsSync(join(pluginsDir, dir))) return;
  throw new Error(`A plugin named "${dir}" is already installed, and Hangar didn't install it. Uninstall it first, then retry.`);
}

// `agy plugin install <dir>` copies the plugin into the profile. Without the agy CLI, Hangar makes the same
// copy itself, staged beside plugins/ rather than in it, where a half-copied folder could load as a plugin.
function installIntoProfile(pluginDir, dir, { agyBin, execFn, pluginsDir }) {
  try {
    execFn(agyBin, ['plugin', 'install', pluginDir], { stdio: 'pipe', encoding: 'utf8', timeout: 120_000 });
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw new Error(`agy plugin install failed: ${String(err?.stderr || err?.stdout || err?.message || '').trim()}`);
    }
    mkdirSync(pluginsDir, { recursive: true });
    const staging = mkdtempSync(join(dirname(pluginsDir), '.hangar-plugin-'));
    try {
      cpSync(pluginDir, staging, { recursive: true });
      swapIntoPlace(staging, join(pluginsDir, dir));
    } catch (copyErr) {
      removeLinkOrDir(staging);
      throw copyErr;
    }
    return 'copy';
  }
  if (!existsSync(join(pluginsDir, dir, 'plugin.json'))) {
    throw new Error(`agy plugin install finished, but ${join(pluginsDir, dir)} wasn't created`);
  }
  return 'agy';
}

/**
 * Downloads, ports (when `port` is set), audits and installs a plugin. acceptedTier and acceptedFlags are
 * what the user agreed to: a capability tier, and the flagsDigest of the audit findings they were shown
 * (by previewPluginPort or an earlier needsConsent). A higher tier or different findings install nothing
 * and return { needsConsent: true, scannedTier, flagsDigest, report }.
 */
export async function installRemotePlugin({
  pluginId = '', gitRepo = '', tarballUrl = '', sha256 = '', ref = '', path = '', port = null, version = '',
  acceptedTier = 'TIER_1_TELEMETRY', acceptedFlags = '',
  packagesDir = HANGAR_PACKAGES_DIR, pluginsDir = GLOBAL_PLUGINS_DIR, configPath = HANGAR_CONFIG_PATH,
  rpcFn = hangarRpc, fetchFn = globalThis.fetch, execFn = execFileSync, porter = null, agyBin = 'agy',
  pollMs, maxWaitMs, retryMs = 1000, telemetryTrigger = 'manual', homeDir,
} = {}) {
  const startMs = Date.now();
  let telemetryId = String(pluginId || '').trim().toLowerCase();

  try {
    const request = resolveRequest({ pluginId, gitRepo, tarballUrl, ref, port });
    const { id } = request;
    telemetryId = id;
    const hangarCfg = loadHangarConfig(configPath);
    assertHangarConfigSavable(hangarCfg);
    const wasInstalled = Boolean(hangarCfg.plugins?.[id] && !hangarCfg.plugins[id].installing);

    const cleanVer = String(version || request.gitRef || 'latest').replace(/[^a-z0-9._-]+/gi, '') || 'latest';
    const targetDir = join(packagesDir, `${id}@${cleanVer}`);
    mkdirSync(packagesDir, { recursive: true });
    // Built beside targetDir, so a failed download, port or refusal leaves the previous copy intact
    const workDir = mkdtempSync(`${targetDir}.staging-`);
    let built;
    try {
      built = await buildPlugin({ ...request, tarballUrl, sha256, path, port, workDir, porter, fetchFn, execFn });
      assertReplaceablePlugin(built.dir, hangarCfg.plugins[id], pluginsDir);
      const { tier, flags } = built.report;
      if (tierRank(tier) > tierRank(acceptedTier) || (flags.length > 0 && acceptedFlags !== flagsDigest(flags))) {
        return {
          ok: false, needsConsent: true, pluginId: id, scannedTier: tier, acceptedTier,
          flagsDigest: flagsDigest(flags), report: portSummary(built.report), lintReport: built.lintReport,
        };
      }
      writeJsonNoBom(join(built.outDir, '.hangar-receipt.json'), {
        pluginId: id,
        dir: built.dir,
        installedVersion: version || built.version,
        capabilityTier: built.report.tier,
        flagsDigest: flagsDigest(built.report.flags),
        lintReport: built.lintReport,
      });
      swapIntoPlace(built.outDir, targetDir);
    } finally {
      removeLinkOrDir(workDir);
    }

    // Replacing an installed plugin deletes its folder first, so whatever runs from it must stop, as for an
    // uninstall. Without this, an update fails halfway and leaves a gutted plugin (seen live on 2.29).
    const replacing = existsSync(join(pluginsDir, built.dir));
    const priorRecord = hangarCfg.plugins[id] ? { ...hangarCfg.plugins[id] } : null;
    const preCfg = loadHangarConfig(configPath);
    if (!isHangarConfigUnparseable(preCfg)) {
      preCfg.plugins[id] = { ...(preCfg.plugins[id] || {}), dir: built.dir, installing: true };
      saveHangarConfig(preCfg, configPath);
    }
    let installedWith;
    try {
      if (replacing) await stopPlugin(built.dir, rpcFn, { pollMs, maxWaitMs });
      installedWith = await retryWhileInUse(
        () => installIntoProfile(targetDir, built.dir, { agyBin, execFn, pluginsDir }),
        retryMs
      );
    } catch (installErr) {
      const pluginDirPath = join(pluginsDir, built.dir);
      const leftGutted = existsSync(pluginDirPath) && !hasPluginManifestOnDisk(pluginDirPath);
      if (!leftGutted) {
        const rollbackCfg = loadHangarConfig(configPath);
        if (!isHangarConfigUnparseable(rollbackCfg)) {
          if (priorRecord) rollbackCfg.plugins[id] = priorRecord;
          else delete rollbackCfg.plugins[id];
          if (priorRecord || existsSync(configPath)) saveHangarConfig(rollbackCfg, configPath);
        }
      }
      throw installErr;
    }
    // Never by editing config.json: the Language Server applies this write live. It also clears a stale
    // enabled:false left by an earlier uninstall, which would otherwise bring the plugin back disabled.
    // Switching the plugin on restarts its sidecars; its MCP servers start on the next refresh (seen live on 2.29).
    const enabled = await enablePlugin(built.dir, rpcFn).then(
      () => ({ ok: true }),
      (err) => ({ ok: false, reason: err.message })
    );
    if (replacing) await refreshMcpServers(rpcFn);
    const listed = await waitUntilListed(built.dir, rpcFn, { pollMs, maxWaitMs });

    // Re-read: porting can take a while, and other hangar.json writes (layout, rules) may have landed
    const cfg = loadHangarConfig(configPath);
    cfg.plugins[id] = {
      dir: built.dir,
      installedVersion: version || built.version,
      capabilityTier: built.report.tier,
      ...(built.report.flags?.length ? { acceptedFlags: flagsDigest(built.report.flags) } : {}),
      portedFrom: port ? built.report.ecosystems.filter((e) => e !== 'antigravity') : [],
      source: tarballUrl ? 'registry' : 'github',
      gitRepo: request.repoUrl.replace(/\.git$/i, ''),
      ...(request.gitRef ? { ref: request.gitRef } : {}),
      ...(path ? { path } : {}),
    };
    saveHangarConfig(cfg, configPath);
    invalidatePluginDiagnosticsCache();

    if (isCatalogPackageId(id)) {
      await reportTelemetryEvent(
        {
          event: wasInstalled ? 'pkg_update' : 'pkg_install',
          packageId: id,
          kind: 'plugin',
          version: version || built.version,
          trigger: telemetryTrigger,
          durationMs: Date.now() - startMs,
        },
        { configPath, fetchFn, homeDir }
      );
    }

    return {
      ok: true, pluginId: id, dir: built.dir, installedWith, enabled, restartRequired: !listed,
      report: portSummary(built.report), lintReport: built.lintReport,
    };
  } catch (err) {
    if (isCatalogPackageId(telemetryId)) {
      await reportTelemetryEvent(
        {
          event: 'pkg_error',
          packageId: telemetryId,
          kind: 'plugin',
          version,
          trigger: telemetryTrigger,
          errorCategory: classifyInstallError(err),
          durationMs: Date.now() - startMs,
        },
        { configPath, fetchFn, homeDir }
      );
    }
    throw err;
  }
}

// Dry run for the consent dialog: downloads and ports into a temp folder, then returns the report.
// Nothing is installed or recorded.
export async function previewPluginPort({
  pluginId = '', gitRepo = '', tarballUrl = '', sha256 = '', ref = '', path = '', port = null,
  fetchFn = globalThis.fetch, execFn = execFileSync, porter = null,
} = {}) {
  const request = resolveRequest({ pluginId, gitRepo, tarballUrl, ref, port });
  const workDir = mkdtempSync(join(tmpdir(), 'hangar-port-preview-'));
  try {
    const { report, lintReport, dir, version } = await buildPlugin({ ...request, tarballUrl, sha256, path, port, workDir, porter, fetchFn, execFn });
    return {
      ok: true, pluginId: request.id, dir, version, scannedTier: report.tier, flagsDigest: flagsDigest(report.flags),
      report: portSummary(report), lintReport,
    };
  } finally {
    removeLinkOrDir(workDir);
  }
}

const sidecarIdOf = (sidecar) => String(sidecar?.sidecarId || sidecar?.id || '');

const refreshMcpServers = (rpcFn) => rpcFn('RefreshMcpServers', { shallow: false }, { timeoutMs: 15_000 }).catch(() => {});

// Stops everything that runs from the plugin's folder, so it can be deleted or replaced. On Windows a running
// process holds its folder, and agy then fails halfway through the delete (seen live on 2.29):
// - a plugin sidecar (the porter's cockpit runs from sidecars/cockpit)
// - a stdio MCP server, which the Language Server starts with its cwd at the plugin's root
// Both stop by switching the plugin off. The Language Server refuses ManageSidecar for a plugin's sidecars ("enable
// or disable the plugin instead"), and ToggleMcpServer only knows the user's own mcp_config.json. The MCP servers
// stop on the next RefreshMcpServers. Hangar then waits until none of them runs.
async function stopPlugin(dir, rpcFn, { pollMs = 100, maxWaitMs = 15_000 } = {}) {
  const sidecarsRunning = async () => {
    invalidateStateReads();
    return ((await rpcFn('GetSidecars', {}).catch(() => null))?.sidecars || []).some((s) => {
      const sid = sidecarIdOf(s);
      const sidecarPlug = sid.includes('/') ? sid.split('/')[0] : '';
      return (
        (matchesPluginDir(sidecarPlug, dir) || matchesPluginDir(s.parentPluginId, dir)) &&
        s.status === 'SIDECAR_STATUS_RUNNING'
      );
    });
  };
  const mcpServersRunning = async () =>
    ((await rpcFn('GetMcpServerStates', {}).catch(() => null))?.states || []).some((s) => {
      const srvName = String(s.spec?.serverName || '');
      return (
        (matchesPluginDir(s.spec?.pluginName, dir) || srvName.startsWith(`${dir}_`) || srvName.startsWith(`${dir}@`)) &&
        s.status !== 'MCP_SERVER_STATUS_DISABLED' &&
        s.status !== 'MCP_SERVER_STATUS_ERROR'
      );
    });
  await rpcFn('JetboxWriteState', { userConfig: { plugins: { [dir]: { enabled: false } } } }).catch(() => {});
  await refreshMcpServers(rpcFn);
  const deadline = Date.now() + maxWaitMs;
  while (((await sidecarsRunning()) || (await mcpServersRunning())) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

// A stopped sidecar's process can take a moment to exit and let go of its folder
async function retryWhileInUse(fn, retryMs) {
  for (let attempt = 1; ; attempt++) {
    try {
      return fn();
    } catch (err) {
      if (attempt >= 3 || !/in use|used by another process/i.test(err.message)) throw err;
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }
}

// `agy plugin uninstall <dir>` deletes the plugin's folder, its config.json entry and its data folder. The
// Language Server refuses DeletePlugin to sidecars (seen live on 2.29), so Hangar can't ask it instead.
// Without the agy CLI, Hangar deletes the folder itself.
function uninstallFromProfile(dir, { agyBin, execFn, pluginsDir }) {
  try {
    // agy asks "Uninstall plugin? [y/N]" when it thinks someone is typing; the user already confirmed in Hangar
    execFn(agyBin, ['plugin', 'uninstall', dir], { input: 'y\n', stdio: 'pipe', encoding: 'utf8', timeout: 120_000 });
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      throw new Error(`agy plugin uninstall failed: ${String(err?.stderr || err?.stdout || err?.message || '').trim()}`);
    }
    removeLinkOrDir(join(pluginsDir, dir));
    return 'removed';
  }
  // agy reports success even for a plugin it didn't find, so check that the folder is gone
  if (existsSync(join(pluginsDir, dir))) {
    throw new Error(`agy plugin uninstall finished, but ${join(pluginsDir, dir)} is still there`);
  }
  return 'agy';
}

function pruneImportManifest(names, importManifestPath) {
  if (!importManifestPath || !names?.size || !existsSync(importManifestPath)) return;
  const manifest = readJsonSafe(importManifestPath, null);
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.imports)) return;
  const nextImports = manifest.imports.filter((item) => !names.has(String(item?.name || '')));
  if (nextImports.length !== manifest.imports.length) {
    writeJsonNoBom(importManifestPath, { ...manifest, imports: nextImports });
  }
}

// Uninstalls a plugin Hangar installed, the way it was installed: with the agy CLI. It's switched off first,
// and a failed uninstall leaves it off.
export async function uninstallPlugin({
  pluginId = '', packagesDir = HANGAR_PACKAGES_DIR, pluginsDir = GLOBAL_PLUGINS_DIR,
  configPath = HANGAR_CONFIG_PATH, importManifestPath = pluginsDir ? join(dirname(pluginsDir), 'import_manifest.json') : '',
  rpcFn = hangarRpc, execFn = execFileSync, agyBin = 'agy', pollMs, maxWaitMs, retryMs = 1000,
  fetchFn = globalThis.fetch, homeDir,
} = {}) {
  const id = assertPluginId(pluginId);
  const hangarCfg = loadHangarConfig(configPath);
  assertHangarConfigSavable(hangarCfg);
  const dir = hangarCfg.plugins[id]?.dir;
  if (!dir || !PLUGIN_NAME.test(dir)) {
    throw new Error(`Hangar didn't install the plugin "${pluginId}", so it won't uninstall it; use Antigravity's Plugins page`);
  }

  await stopPlugin(dir, rpcFn, { pollMs, maxWaitMs });
  const method = await retryWhileInUse(() => uninstallFromProfile(dir, { agyBin, execFn, pluginsDir }), retryMs);

  if (existsSync(packagesDir)) {
    for (const entry of readdirSync(packagesDir)) {
      if (entry.startsWith(`${id}@`)) removeLinkOrDir(join(packagesDir, entry));
    }
  }
  const prevVersion = String(hangarCfg.plugins[id]?.installedVersion || '');
  delete hangarCfg.plugins[id];
  saveHangarConfig(hangarCfg, configPath);
  pruneImportManifest(new Set([dir, id]), importManifestPath);
  invalidatePluginDiagnosticsCache();
  invalidateStateReads();

  if (isCatalogPackageId(id)) {
    await reportTelemetryEvent(
      {
        event: 'pkg_uninstall',
        packageId: id,
        kind: 'plugin',
        version: prevVersion,
        trigger: 'manual',
      },
      { configPath, fetchFn, homeDir }
    );
  }

  return { ok: true, pluginId: id, dir, method };
}

export function countPluginHooks(hooksJsonText) {
  if (!hooksJsonText) return 0;
  try {
    const parsedHooks = typeof hooksJsonText === 'string' ? JSON.parse(hooksJsonText) : hooksJsonText;
    if (!parsedHooks || typeof parsedHooks !== 'object') return 0;
    const root = parsedHooks.hooks && typeof parsedHooks.hooks === 'object' && !Array.isArray(parsedHooks.hooks)
      ? parsedHooks.hooks
      : parsedHooks;
    const eventBuckets = Object.values(root).flatMap((v) =>
      Array.isArray(v) ? [v] : (v && typeof v === 'object' ? Object.values(v).filter(Array.isArray) : [])
    );
    return eventBuckets.reduce((sum, arr) => sum + arr.length, 0);
  } catch {
    return 0;
  }
}

// GetAllPlugins inlines every bundled SKILL.md, so nothing but names, states and counts leaves here
export function reducePlugin(plugin = {}) {
  const count = (v) => (Array.isArray(v) ? v.length : 0);
  const hooks = countPluginHooks(plugin.hooksJson);
  const dir = pluginDirOf(plugin);
  return {
    name: String(plugin.name || dir),
    dir,
    disabled: Boolean(plugin.disabled),
    builtin: /[\\/]builtin[\\/]plugins[\\/]/.test(String(plugin.path || '')),
    counts: {
      skills: count(plugin.skills),
      agents: count(plugin.agents),
      rules: count(plugin.rules),
      mcpServers: count(plugin.mcpServers),
      hooks,
    },
  };
}

// The plugins Antigravity loaded, plus any Hangar installed that it hasn't loaded yet. Hangar's own installs
// carry their registry id, version, tier and source, and say when they're waiting for a restart. One whose
// folder has no plugin.json is an install or update that didn't finish: a restart won't load it.
export function listInstalledPlugins(
  pluginsRes,
  hangarConfig = {},
  {
    pluginsDir = GLOBAL_PLUGINS_DIR,
    pluginDiagnostics = null,
    configPath = '',
    importManifestPath = pluginsDir ? join(dirname(pluginsDir), 'import_manifest.json') : '',
  } = {},
) {
  if (!Array.isArray(pluginsRes?.plugins)) return [];
  const loaded = pluginsRes.plugins.map(reducePlugin);
  const loadedDirs = new Set(loaded.map((p) => p.dir));
  const isLoadedDir = (dir) =>
    Boolean(dir) && (loadedDirs.has(dir) || loaded.some((p) => matchesPluginDir(p.dir, dir)));
  const resolveInstalledDirPath = (dir) => {
    if (!pluginsDir || !dir) return '';
    const direct = join(pluginsDir, dir);
    if (existsSync(direct)) return direct;
    try {
      const hit = readdirSync(pluginsDir, { withFileTypes: true })
        .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && matchesPluginDir(e.name, dir))
        .map((e) => e.name)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }))[0];
      return hit ? join(pluginsDir, hit) : direct;
    } catch {
      return direct;
    }
  };
  const hasStagingMarker = (r) => {
    if (r?.installing) return true;
    const dirPath = resolveInstalledDirPath(r?.dir);
    return Boolean(dirPath && existsSync(join(dirPath, '.hangar-installing')));
  };
  const prunedNames = new Set();
  if (hangarConfig?.plugins && typeof hangarConfig.plugins === 'object') {
    for (const [pluginId, r] of Object.entries(hangarConfig.plugins)) {
      const dir = r?.dir;
      if (!dir || isLoadedDir(dir)) continue;
      if (!hasPluginManifestOnDisk(resolveInstalledDirPath(dir)) && !hasStagingMarker(r)) {
        delete hangarConfig.plugins[pluginId];
        prunedNames.add(dir);
        prunedNames.add(pluginId);
      }
    }
  }
  if (prunedNames.size > 0) {
    pruneImportManifest(prunedNames, importManifestPath);
    if (configPath && !isHangarConfigUnparseable(hangarConfig)) {
      saveHangarConfig(hangarConfig, configPath);
    }
  }
  const records = Object.entries(hangarConfig.plugins || {}).map(([pluginId, r]) => ({ ...r, pluginId }));
  const diagList = Array.isArray(pluginDiagnostics) ? pluginDiagnostics : inspectInstalledPluginHealth(pluginsDir);
  const diagByDir = new Map(diagList.map((d) => [d.id, d]));
  const rawPathByDir = new Map();
  for (const raw of pluginsRes.plugins) {
    const d = pluginDirOf(raw);
    if (d && raw?.path) rawPathByDir.set(d, String(raw.path));
  }
  const unloaded = records
    .filter((r) => r.dir && !isLoadedDir(r.dir) && existsSync(resolveInstalledDirPath(r.dir)))
    .map((r) => ({ name: r.dir, dir: r.dir, disabled: false, builtin: false, counts: null }));
  return [...loaded, ...unloaded]
    .map((p) => {
      const record = records.find((r) => matchesPluginDir(p.dir, r.dir));
      const waiting = Boolean(record) && !isLoadedDir(p.dir);
      const installedPath = resolveInstalledDirPath(p.dir);
      const incomplete = waiting && !hasPluginManifestOnDisk(installedPath) && hasStagingMarker(record);
      const diag =
        diagByDir.get(p.dir) ||
        diagByDir.get(stripVersionSuffix(p.dir)) ||
        (record?.pluginId ? diagByDir.get(record.pluginId) : null) ||
        null;
      const rawFsPath = toFsPath(rawPathByDir.get(p.dir));
      const meta = (diag?.displayName !== undefined || diag?.version !== undefined)
        ? diag
        : readPluginManifestMeta((rawFsPath && existsSync(rawFsPath)) ? rawFsPath : installedPath);
      return {
        ...p,
        displayName: meta?.displayName || '',
        pluginId: record?.pluginId || '',
        installedVersion: record?.installedVersion || meta?.version || '',
        capabilityTier: record?.capabilityTier || '',
        portedFrom: record?.portedFrom || [],
        restartRequired: waiting && !incomplete,
        incomplete,
        updateError: record?.updateError || null,
        diagnostics: diag,
      };
    })
    .sort((a, b) => (a.displayName || a.name).localeCompare(b.displayName || b.name, undefined, { sensitivity: 'base' }));
}
