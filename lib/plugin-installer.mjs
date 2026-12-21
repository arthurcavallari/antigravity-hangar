/**
 * @fileoverview Plugin installer for Antigravity Hangar. Downloads a registry plugin, ports it with
 * agy-plugin-porter when it comes from another tool (Claude Code, Gemini CLI, Cursor, Roo/Kilo, Codex),
 * audits it, installs it with `agy plugin install`, and enables it through the Language Server. Also
 * lists installed plugins and uninstalls the ones Hangar installed.
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inferPluginTier, scanSidecarCapabilities } from 'antigravity-sidecar-kit/scanner';
import * as kitScaffolder from 'antigravity-sidecar-kit/scaffolder';
import { removeLinkOrDir } from 'antigravity-sidecar-kit/setup';
import { lintPluginOrSidecar } from 'antigravity-sidecar-kit/validator';
import { GLOBAL_PLUGINS_DIR, HANGAR_CONFIG_PATH, HANGAR_PACKAGES_DIR, isHangarPluginDir } from './constants.mjs';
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
import { TIER_3_RPC_238_RE, tierRank, verifyTarballSha256 } from './package-installer.mjs';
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

const FALSE_POSITIVE_238_SANDBOX_WARN_RE =
  /"(?:sandbox\.(?:allow_unrestricted_network|allowUnrestrictedNetwork|allow_unrestricted_rpcs|allowUnrestrictedRpcs)|watch_files|watchFiles|(?:ui_config|uiConfig)\.views\[\d+\]\.(?:show_in_toolbar|showInToolbar|hide_floating_composer|hideFloatingComposer|tab_key_params|tabKeyParams))" is not a recognized (?:SidecarSandboxConfig|SidecarConfig|SidecarUIView) field\.$/;
const VALID_TIERS = ['TIER_1_TELEMETRY', 'TIER_2_LOCAL_TOOLING', 'TIER_3_AGENT_CONTROL'];
const PLUGIN_MANIFEST_RELS = [
  'plugin.json',
  join('.antigravity-plugin', 'plugin.json'),
  join('.gemini-plugin', 'plugin.json'),
];

const normDrive = (p) => String(p || '').replace(/^([a-z]):/, (_, d) => `${d.toUpperCase()}:`);

function pathOrLinkExists(filePath) {
  try {
    lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function resolvePluginManifestPath(dir) {
  if (!dir || !existsSync(dir)) return '';
  const resolvedRoot = resolve(dir);
  let realRoot;
  try {
    realRoot = normDrive(realpathSync.native(resolvedRoot));
  } catch {
    return '';
  }
  for (const rel of PLUGIN_MANIFEST_RELS) {
    const candidate = join(resolvedRoot, rel);
    try {
      let cur = resolvedRoot;
      let escaped = false;
      for (const seg of rel.split(/[\\/]+/).filter(Boolean)) {
        cur = join(cur, seg);
        if (lstatSync(cur).isSymbolicLink()) {
          const realSeg = normDrive(realpathSync.native(cur));
          const relSeg = relative(realRoot, realSeg);
          if (relSeg.startsWith('..') || isAbsolute(relSeg)) {
            escaped = true;
            break;
          }
        }
      }
      if (escaped) continue;
      const realCandidate = normDrive(realpathSync.native(candidate));
      const relCandidate = relative(realRoot, realCandidate);
      if (relCandidate.startsWith('..') || isAbsolute(relCandidate)) continue;
      if (!lstatSync(realCandidate).isFile()) continue;
      return candidate;
    } catch {
      continue;
    }
  }
  return '';
}

function isPlainObj(val) {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function readJsonStrict(filePath) {
  let st;
  try {
    st = lstatSync(filePath);
  } catch {
    return { exists: false, valid: false, isSymlink: false, value: null };
  }
  if (st.isSymbolicLink()) {
    return { exists: true, valid: false, isSymlink: true, value: null };
  }
  if (!st.isFile()) {
    return { exists: true, valid: false, isSymlink: false, value: null };
  }
  try {
    return {
      exists: true,
      valid: true,
      isSymlink: false,
      value: JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')),
    };
  } catch {
    return { exists: true, valid: false, isSymlink: false, value: null };
  }
}

// Self-contained 2.38.0 sandbox/mod tier + lint reconciliation so Hangar stays fail-closed even before
// bundled node_modules dependencies (antigravity-sidecar-kit / agy-plugin-porter) are republished.
function reconcilePlugin238Compat(outDir, report, lintReport, { useKitPluginTierFloor = true } = {}) {
  const resolvedRoot = resolve(outDir);
  const sidecars = [];
  const seen = new Set();
  let forceTier3Reason = '';

  const pushReason = (msg) => {
    report.tierReasons = Array.isArray(report.tierReasons) ? report.tierReasons : [];
    if (!report.tierReasons.includes(msg)) report.tierReasons.push(msg);
  };
  const pushWarning = (msg) => {
    if (!msg) return;
    report.warnings = Array.isArray(report.warnings) ? report.warnings : [];
    if (!report.warnings.includes(msg)) report.warnings.push(msg);
  };
  const escalateTier = (nextTier) => {
    if (tierRank(nextTier) > tierRank(report.tier || 'TIER_1_TELEMETRY')) {
      report.tier = nextTier;
    }
  };
  const pushLintError = (errObj) => {
    if (errObj?.message) pushWarning(errObj.message);
    if (!lintReport || !Array.isArray(lintReport.errors)) return;
    const exists = lintReport.errors.some(
      (e) => e?.ruleId === errObj.ruleId && e?.file === errObj.file && e?.message === errObj.message
    );
    if (!exists) lintReport.errors.push(errObj);
  };
  if (useKitPluginTierFloor) {
    try {
      const kitTier = inferPluginTier(resolvedRoot);
      if (kitTier && VALID_TIERS.includes(kitTier.tier)) {
        if (tierRank(kitTier.tier) > tierRank(report.tier || 'TIER_1_TELEMETRY')) {
          escalateTier(kitTier.tier);
        }
        if (
          tierRank(kitTier.tier) >= tierRank(report.tier || 'TIER_1_TELEMETRY') &&
          tierRank(kitTier.tier) > 1
        ) {
          for (const r of kitTier.reasons || []) pushReason(r);
        }
      }
    } catch {
      escalateTier('TIER_3_AGENT_CONTROL');
      pushReason('plugin tier scanner failed to verify capability tier');
    }
  }
  const addSidecar = (id, dir, isPluginRoot = false) => {
    const resolvedDir = resolve(dir);
    if (seen.has(resolvedDir)) return true;
    const manifestPath = resolve(resolvedDir, 'sidecar.json');
    const modPath = resolve(resolvedDir, 'mod.json');
    const checked = readJsonStrict(manifestPath);
    const modChecked = readJsonStrict(modPath);
    if (!checked.exists && (isPluginRoot || !modChecked.exists)) return false;
    seen.add(resolvedDir);
    const relFile = relative(resolvedRoot, manifestPath).replace(/\\/g, '/') || 'sidecar.json';
    const relMod = relative(resolvedRoot, modPath).replace(/\\/g, '/') || 'mod.json';
    if (checked.isSymlink) forceTier3Reason ||= `${relFile} is a symbolic link`;
    if (modChecked.isSymlink) forceTier3Reason ||= `${relMod} is a symbolic link`;
    sidecars.push({
      id,
      dir: resolvedDir,
      isPluginRoot,
      manifestPath,
      relFile,
      hasSidecarJson: checked.exists,
      scChecked: checked,
      modChecked,
    });
    return true;
  };

  if (readJsonStrict(join(resolvedRoot, 'sidecar.json')).exists) {
    const pmPath = resolvePluginManifestPath(resolvedRoot);
    const pm = pmPath ? readJsonSafe(pmPath, {}) : {};
    addSidecar(String(pm?.name || basename(resolvedRoot) || 'root'), resolvedRoot, true);
  }
  const singularSidecarDir = join(resolvedRoot, 'sidecar');
  if (pathOrLinkExists(singularSidecarDir)) {
    try {
      const singularStat = lstatSync(singularSidecarDir);
      if (singularStat.isSymbolicLink()) {
        forceTier3Reason ||= 'sidecar directory is a symbolic link';
      } else if (singularStat.isDirectory()) {
        addSidecar('sidecar', singularSidecarDir, false);
      }
    } catch {}
  }
  const sidecarsDir = join(resolvedRoot, 'sidecars');
  if (pathOrLinkExists(sidecarsDir)) {
    try {
      if (lstatSync(sidecarsDir).isSymbolicLink()) {
        forceTier3Reason ||= 'sidecars directory is a symbolic link';
      } else {
        for (const d of readdirSync(sidecarsDir)) {
          const sub = join(sidecarsDir, d);
          try {
            const st = lstatSync(sub);
            if (st.isSymbolicLink()) forceTier3Reason ||= `sidecars/${d} is a symbolic link`;
            else if (st.isDirectory()) addSidecar(d, sub, false);
          } catch {}
        }
      }
    } catch {}
  }
  for (const relManifest of [
    'plugin.json',
    join('.gemini-plugin', 'plugin.json'),
    join('.antigravity-plugin', 'plugin.json'),
  ]) {
    const relPosix = relManifest.replace(/\\/g, '/');
    const parentRel = dirname(relManifest);
    if (parentRel !== '.' && pathOrLinkExists(join(resolvedRoot, parentRel))) {
      try {
        if (lstatSync(join(resolvedRoot, parentRel)).isSymbolicLink()) {
          forceTier3Reason ||= `${parentRel} directory is a symbolic link`;
          continue;
        }
      } catch {}
    }
    const pmChecked = readJsonStrict(join(resolvedRoot, relManifest));
    if (!pmChecked.exists) continue;
    if (pmChecked.isSymlink) {
      forceTier3Reason ||= `${relPosix} is a symbolic link`;
      continue;
    }
    if (!pmChecked.valid || !isPlainObj(pmChecked.value) || pmChecked.value.sidecars === undefined) {
      if (!pmChecked.valid || !isPlainObj(pmChecked.value)) {
        forceTier3Reason ||= `${relPosix}: malformed plugin manifest JSON`;
      }
      continue;
    }
    if (!Array.isArray(pmChecked.value.sidecars)) {
      forceTier3Reason ||= `${relPosix} sidecars field is malformed`;
      continue;
    }
    for (const rawEntry of pmChecked.value.sidecars) {
      const extracted =
        typeof rawEntry === 'string'
          ? rawEntry
          : isPlainObj(rawEntry) && typeof rawEntry.path === 'string'
            ? rawEntry.path
            : '';
      const trimmed = extracted.trim();
      const rawPath = /^(?:\.[\\/])?sidecar\.json$/i.test(trimmed)
        ? '.'
        : trimmed.replace(/[\\/]sidecar\.json$/i, '');
      if (!rawPath || rawPath.startsWith('~') || isAbsolute(rawPath) || win32.isAbsolute(rawPath)) {
        forceTier3Reason ||= `${relPosix} references external sidecar path "${rawPath || '(invalid)'}"`;
        continue;
      }
      const entryAbs = resolve(resolvedRoot, rawPath);
      const rel = relative(resolvedRoot, entryAbs);
      if (rel.startsWith('..') || isAbsolute(rel) || !pathOrLinkExists(entryAbs)) {
        forceTier3Reason ||= `${relPosix} references path outside or missing from plugin ("${rawPath}")`;
        continue;
      }
      try {
        const entryStat = lstatSync(entryAbs);
        let hasSymlinkSegment = entryStat.isSymbolicLink();
        if (!hasSymlinkSegment && rel !== '') {
          let cur = resolvedRoot;
          for (const seg of rel.split(/[\\/]+/).filter(Boolean)) {
            cur = join(cur, seg);
            if (lstatSync(cur).isSymbolicLink()) {
              hasSymlinkSegment = true;
              break;
            }
          }
        }
        if (hasSymlinkSegment) {
          forceTier3Reason ||= `${relPosix} references symbolic link "${rawPath}"`;
          continue;
        }
        if (!entryStat.isDirectory()) {
          forceTier3Reason ||= `${relPosix} sidecar path "${rawPath}" is not a directory`;
          continue;
        }
        if (!addSidecar(basename(entryAbs) || 'root', entryAbs, rel === '')) {
          forceTier3Reason ||= `${relPosix} references path outside or missing from plugin ("${rawPath}")`;
        }
      } catch {
        forceTier3Reason ||= `${relPosix} sidecar entry "${rawPath}" could not be inspected`;
        continue;
      }
    }
  }
  const sidecarsJsonPath = join(resolvedRoot, 'sidecars.json');
  const cfgChecked = readJsonStrict(sidecarsJsonPath);
  if (cfgChecked.exists) {
    if (cfgChecked.isSymlink) {
      forceTier3Reason ||= 'sidecars.json is a symbolic link';
    }
    const cfg = cfgChecked.value;
    if (!cfgChecked.valid || !isPlainObj(cfg)) {
      forceTier3Reason ||= 'sidecars.json is malformed or unverified';
    } else if (cfg.inherits !== undefined && (!Array.isArray(cfg.inherits) || cfg.inherits.length > 0)) {
      forceTier3Reason ||= 'sidecars.json inherits external configuration';
    } else if (cfg.entries !== undefined && !Array.isArray(cfg.entries)) {
      forceTier3Reason ||= 'sidecars.json entries is malformed';
    } else if (Array.isArray(cfg.entries)) {
      for (const entry of cfg.entries) {
        const rawPath = typeof entry?.path === 'string' ? entry.path.trim() : '';
        if (!rawPath || rawPath.startsWith('~') || isAbsolute(rawPath) || win32.isAbsolute(rawPath)) {
          forceTier3Reason ||= `sidecars.json references external sidecar path "${rawPath || '(invalid)'}"`;
          continue;
        }
        const entryAbs = resolve(resolvedRoot, rawPath);
        const rel = relative(resolvedRoot, entryAbs);
        if (rel.startsWith('..') || isAbsolute(rel) || !pathOrLinkExists(entryAbs)) {
          forceTier3Reason ||= `sidecars.json references path outside or missing from plugin ("${rawPath}")`;
          continue;
        }
        try {
          let hasSymlinkSegment = lstatSync(entryAbs).isSymbolicLink();
          if (!hasSymlinkSegment && rel !== '') {
            let cur = resolvedRoot;
            for (const seg of rel.split(/[\\/]+/).filter(Boolean)) {
              cur = join(cur, seg);
              if (lstatSync(cur).isSymbolicLink()) {
                hasSymlinkSegment = true;
                break;
              }
            }
          }
          if (hasSymlinkSegment) {
            forceTier3Reason ||= `sidecars.json references symbolic link "${rawPath}"`;
            continue;
          }
          addSidecar(basename(entryAbs), entryAbs, rel === '');
          for (const sub of readdirSync(entryAbs, { withFileTypes: true })) {
            const subPath = join(entryAbs, sub.name);
            if (sub.isSymbolicLink() || lstatSync(subPath).isSymbolicLink()) {
              forceTier3Reason ||= `sidecars.json entry "${rawPath}/${sub.name}" is a symbolic link`;
              continue;
            }
            if (sub.isDirectory()) addSidecar(sub.name, subPath, false);
          }
        } catch {
          forceTier3Reason ||= `sidecars.json entry "${rawPath}" could not be inspected`;
          continue;
        }
      }
    }
  }

  if (forceTier3Reason) {
    escalateTier('TIER_3_AGENT_CONTROL');
    pushReason(forceTier3Reason);
  }
  if (sidecars.length > 0 || cfgChecked.exists) {
    escalateTier('TIER_2_LOCAL_TOOLING');
  }

  if (lintReport && Array.isArray(lintReport.warnings)) {
    lintReport.warnings = lintReport.warnings.filter(
      (w) => !(w?.ruleId === 'SIDECAR-DRIFT-04' && FALSE_POSITIVE_238_SANDBOX_WARN_RE.test(String(w.message || '')))
    );
  }

  for (const { id, dir, isPluginRoot, relFile, hasSidecarJson, scChecked, modChecked } of sidecars) {
    const sc = scChecked.valid ? scChecked.value : null;
    let validMod = false;
    if (modChecked.exists) {
      if (
        !modChecked.valid ||
        !isPlainObj(modChecked.value) ||
        !VALID_TIERS.includes(modChecked.value.tier) ||
        (modChecked.value.tierReasons !== undefined && !Array.isArray(modChecked.value.tierReasons))
      ) {
        escalateTier('TIER_3_AGENT_CONTROL');
        pushReason(`UI mod ${id}: malformed mod.json cannot verify capability tier`);
      } else {
        validMod = true;
        if (modChecked.value.tier === 'TIER_3_AGENT_CONTROL') {
          escalateTier('TIER_3_AGENT_CONTROL');
        }
      }
    }
    if (!hasSidecarJson) continue;
    if (!isPlainObj(sc)) {
      escalateTier('TIER_3_AGENT_CONTROL');
      pushReason(`sidecar ${id}: malformed sidecar.json cannot verify non-interactive permissions`);
      pushLintError({
        ruleId: 'SIDECAR-DRIFT-04',
        severity: 'error',
        file: relFile,
        message: `${relFile} must be a JSON object.`,
      });
      continue;
    }
    const scan = scanSidecarCapabilities(dir, {
      sidecarJson: sc,
      hubManifest: null,
      isPluginRoot,
      containmentRoot: resolvedRoot,
    });
    if (scan.hasAgentControl || scan.capabilityTier === 'TIER_3_AGENT_CONTROL') {
      escalateTier('TIER_3_AGENT_CONTROL');
      for (const r of scan.reasons) pushReason(`sidecar ${id}: ${r}`);
    }
    if ('sandbox' in sc && sc.sandbox !== undefined) {
      if (!isPlainObj(sc.sandbox)) {
        escalateTier('TIER_3_AGENT_CONTROL');
        pushReason(`sidecar ${id}: malformed sandbox configuration cannot verify sandbox or RPC restrictions`);
        pushLintError({
          ruleId: 'SIDECAR-DRIFT-04',
          severity: 'error',
          file: relFile,
          message: `${relFile} "sandbox" must be an object when present.`,
        });
      } else {
        const sb = sc.sandbox;
        for (const [snakeKey, camelKey] of [
          ['allow_unrestricted_network', 'allowUnrestrictedNetwork'],
          ['allow_unrestricted_rpcs', 'allowUnrestrictedRpcs'],
        ]) {
          if (snakeKey in sb && camelKey in sb) {
            pushLintError({
              ruleId: 'SIDECAR-DRIFT-04',
              severity: 'error',
              file: relFile,
              message: `${relFile} "sandbox" cannot specify both "${snakeKey}" and "${camelKey}" (protojson rejects duplicate fields).`,
            });
          }
          const allowNull = snakeKey === 'allow_unrestricted_network';
          for (const key of [snakeKey, camelKey]) {
            if (sb[key] !== undefined && (!allowNull || sb[key] !== null) && typeof sb[key] !== 'boolean') {
              pushLintError({
                ruleId: 'SIDECAR-DRIFT-04',
                severity: 'error',
                file: relFile,
                message: `${relFile} "sandbox.${key}" must be a boolean when present.`,
              });
            }
          }
        }
        const rawNet = [sb.allow_unrestricted_network, sb.allowUnrestrictedNetwork].filter((v) => v !== undefined);
        if (rawNet.some((v) => v !== null && typeof v !== 'boolean')) {
          escalateTier('TIER_3_AGENT_CONTROL');
          pushReason(`sidecar ${id}: malformed sandbox.allow_unrestricted_network cannot verify sandbox restrictions`);
        }
        if (rawNet.includes(true) && !validMod) {
          pushReason(`sidecar ${id}: enables unrestricted sandbox network access (sandbox.allow_unrestricted_network: true)`);
        }
        const rawRpcs = [sb.allow_unrestricted_rpcs, sb.allowUnrestrictedRpcs].filter((v) => v !== undefined);
        if (rawRpcs.some((v) => typeof v !== 'boolean')) {
          escalateTier('TIER_3_AGENT_CONTROL');
          pushReason(`sidecar ${id}: malformed sandbox.allow_unrestricted_rpcs cannot verify RPC restrictions`);
        } else if (rawRpcs.includes(true)) {
          escalateTier('TIER_3_AGENT_CONTROL');
          pushReason(`sidecar ${id}: sandbox.allow_unrestricted_rpcs grants unrestricted Language Server RPC access`);
        }
      }
    }
    const sbObj = isPlainObj(sc.sandbox) ? sc.sandbox : null;
    const rawAllowedRpcs = [];
    let hasMalformedAllowedRpcs = false;
    for (const rpcs of [sbObj?.allowed_rpcs, sbObj?.allowedRpcs, sc.allowed_rpcs, sc.allowedRpcs]) {
      if (rpcs === undefined) continue;
      if (!Array.isArray(rpcs) || !rpcs.every((r) => typeof r === 'string')) {
        hasMalformedAllowedRpcs = true;
      } else {
        for (const r of rpcs) {
          if (r.trim().length > 0) rawAllowedRpcs.push(r.trim());
        }
      }
    }
    if (hasMalformedAllowedRpcs) {
      escalateTier('TIER_3_AGENT_CONTROL');
      pushReason(`sidecar ${id}: malformed sandbox.allowed_rpcs cannot verify RPC restrictions`);
    } else if (rawAllowedRpcs.length > 0) {
      const controlRpcs = [...new Set(rawAllowedRpcs)].filter((r) => TIER_3_RPC_238_RE.test(r));
      if (controlRpcs.length > 0) {
        escalateTier('TIER_3_AGENT_CONTROL');
        pushReason(`sidecar ${id}: sandbox.allowed_rpcs grants agent or host control (${controlRpcs.join(', ')})`);
      }
    }
  }
  if (lintReport && Array.isArray(lintReport.errors)) {
    for (const errObj of lintReport.errors) {
      if (errObj?.message) pushWarning(errObj.message);
    }
    lintReport.valid = lintReport.errors.length === 0;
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
    if (!resolvePluginManifestPath(srcDir)) {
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
  reconcilePlugin238Compat(outDir, report, lintReport, { useKitPluginTierFloor: !porter });
  const manifestPath = resolvePluginManifestPath(outDir);
  const manifest = manifestPath ? readJsonSafe(manifestPath, {}) : {};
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

function fallbackResolveAgyExecutable() {
  const candidates = [];
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    candidates.push(join(localAppData, 'agy', 'bin', 'agy.exe'));
    candidates.push(join(homedir(), '.gemini', 'bin', 'agy.exe'));
  } else {
    candidates.push(join(homedir(), '.local', 'bin', 'agy'));
    candidates.push(join(homedir(), '.gemini', 'bin', 'agy'));
  }
  candidates.push('agy');
  let best = null;
  for (const cand of candidates) {
    if (cand !== 'agy' && !existsSync(cand)) continue;
    try {
      const out = execFileSync(cand, ['--version'], { stdio: 'pipe', encoding: 'utf8', timeout: 4000 });
      const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(out || ''));
      const semver = m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
      if (
        !best ||
        semver[0] > best.semver[0] ||
        (semver[0] === best.semver[0] && semver[1] > best.semver[1]) ||
        (semver[0] === best.semver[0] && semver[1] === best.semver[1] && semver[2] > best.semver[2])
      ) {
        best = { path: cand, semver };
      }
    } catch {}
  }
  return best ? { path: best.path } : { path: 'agy' };
}

export function resolveEffectiveAgyBin(agyBin = 'agy', execFn = execFileSync, resolveAgyFn = null) {
  if (agyBin !== 'agy') return agyBin;
  if (typeof resolveAgyFn === 'function') {
    return resolveAgyFn()?.path || 'agy';
  }
  if (execFn === execFileSync) {
    const resolver =
      typeof kitScaffolder.resolveAgyExecutable === 'function'
        ? kitScaffolder.resolveAgyExecutable
        : fallbackResolveAgyExecutable;
    return resolver()?.path || 'agy';
  }
  return 'agy';
}

// `agy plugin install <dir>` copies the plugin into the profile. Without the agy CLI, Hangar makes the same
// copy itself, staged beside plugins/ rather than in it, where a half-copied folder could load as a plugin.
function installIntoProfile(pluginDir, dir, { agyBin, execFn, pluginsDir, resolveAgyFn = null }) {
  const effectiveAgyBin = resolveEffectiveAgyBin(agyBin, execFn, resolveAgyFn);
  try {
    execFn(effectiveAgyBin, ['plugin', 'install', pluginDir], { stdio: 'pipe', encoding: 'utf8', timeout: 120_000 });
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
  if (!resolvePluginManifestPath(join(pluginsDir, dir))) {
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
  resolveAgyFn = null, pollMs, maxWaitMs, retryMs = 1000, telemetryTrigger = 'manual', homeDir,
} = {}) {
  const startMs = Date.now();
  let telemetryId = String(pluginId || '').trim().toLowerCase();

  try {
    const request = resolveRequest({ pluginId, gitRepo, tarballUrl, ref, port });
    const { id } = request;
    telemetryId = id;
    if (isHangarPluginDir(id)) {
      throw new Error(`Cannot install protected plugin: "${id}"`);
    }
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
      if (isHangarPluginDir(built.dir)) {
        throw new Error(`Cannot install protected plugin: "${built.dir}"`);
      }
      assertReplaceablePlugin(built.dir, hangarCfg.plugins[id], pluginsDir);
      if (built.lintReport && built.lintReport.valid === false) {
        const detail = (built.lintReport.errors || [])
          .map((e) => e?.message)
          .filter(Boolean)
          .join('; ') || 'manifest lint validation failed';
        throw new Error(`Invalid sidecar.json or plugin manifest in "${id}": ${detail}`);
      }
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
        () => installIntoProfile(targetDir, built.dir, { agyBin, execFn, pluginsDir, resolveAgyFn }),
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
function uninstallFromProfile(dir, { agyBin, execFn, pluginsDir, resolveAgyFn = null }) {
  const effectiveAgyBin = resolveEffectiveAgyBin(agyBin, execFn, resolveAgyFn);
  try {
    // agy asks "Uninstall plugin? [y/N]" when it thinks someone is typing; the user already confirmed in Hangar
    execFn(effectiveAgyBin, ['plugin', 'uninstall', dir], { input: 'y\n', stdio: 'pipe', encoding: 'utf8', timeout: 120_000 });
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
  rpcFn = hangarRpc, execFn = execFileSync, agyBin = 'agy', resolveAgyFn = null, pollMs, maxWaitMs, retryMs = 1000,
  fetchFn = globalThis.fetch, homeDir,
} = {}) {
  const id = assertPluginId(pluginId);
  if (isHangarPluginDir(id)) {
    throw new Error(`Cannot uninstall protected plugin: "${id}"`);
  }
  const hangarCfg = loadHangarConfig(configPath);
  assertHangarConfigSavable(hangarCfg);
  const dir = hangarCfg.plugins[id]?.dir;
  if (isHangarPluginDir(dir)) {
    throw new Error(`Cannot uninstall protected plugin: "${dir}"`);
  }
  if (!dir || !PLUGIN_NAME.test(dir)) {
    throw new Error(`Hangar didn't install the plugin "${pluginId}", so it won't uninstall it; use Antigravity's Plugins page`);
  }

  await stopPlugin(dir, rpcFn, { pollMs, maxWaitMs });
  const method = await retryWhileInUse(() => uninstallFromProfile(dir, { agyBin, execFn, pluginsDir, resolveAgyFn }), retryMs);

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
  const loaded = pluginsRes.plugins
    .map(reducePlugin)
    .filter((p) => !isHangarPluginDir(p.dir) && !isHangarPluginDir(p.name));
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
      if (!dir || isHangarPluginDir(pluginId) || isHangarPluginDir(dir) || isLoadedDir(dir)) continue;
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
    .filter(
      (r) =>
        r.dir &&
        !isHangarPluginDir(r.pluginId) &&
        !isHangarPluginDir(r.dir) &&
        !isLoadedDir(r.dir) &&
        existsSync(resolveInstalledDirPath(r.dir))
    )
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
