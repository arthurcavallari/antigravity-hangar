/**
 * @fileoverview Package installer, local folder linker, capability tier inspector,
 * and uninstaller for Antigravity Hangar.
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, unlinkSync,
} from 'node:fs';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { readJsonSafe, updateAgySidecarConfig } from 'antigravity-sidecar-kit/config';
import { killSidecarProcessByPortOrPid } from 'antigravity-sidecar-kit/rpc';
import { bundleSidecarKit, createSidecarLink, KIT_ROOT, removeLinkOrDir } from 'antigravity-sidecar-kit/setup';
import {
  CONFIG_JSON_PATH, GLOBAL_SIDECARS_DIR, HANGAR_CONFIG_PATH,
  HANGAR_PACKAGES_DIR, HANGAR_REQUIRED_FILES, HANGAR_VERSION, RESERVED_SIDECAR_IDS,
  SEED_REGISTRY, SIDECAR_ID,
} from './constants.mjs';
import {
  assertHangarConfigSavable, loadHangarConfig, saveHangarConfig, updateSidecarRule,
} from './config-store.mjs';
import { hangarRpc } from './ls-rpc.mjs';
import {
  assertSafeGitSpec, downloadRemoteSource, parseGitRepoSpec, pathExists, swapIntoPlace,
} from './remote-source.mjs';
import {
  classifyInstallError, isCatalogPackageId, isManagedSidecarInstall, reportTelemetryEvent,
} from './telemetry.mjs';

export const TRUSTED_FIRST_PARTY_SDKS = new Set(['antigravity-sidecar-kit', 'sidecar_sdk', 'agy-plugin-porter']);

const TIER_RANK = { TIER_1_TELEMETRY: 1, TIER_2_LOCAL_TOOLING: 2, TIER_3_AGENT_CONTROL: 3 };
export const tierRank = (tier) => TIER_RANK[tier] || 1;

export function verifyTarballSha256(buffer, expectedSha256 = '') {
  const expected = String(expectedSha256 || '').trim().toLowerCase();
  if (!expected) return true;
  const actual = createHash('sha256').update(buffer).digest('hex').toLowerCase();
  if (actual !== expected) {
    const err = new Error(`TARBALL_HASH_MISMATCH: expected ${expectedSha256}, got ${actual}`);
    err.code = 'TARBALL_HASH_MISMATCH';
    throw err;
  }
  return actual;
}

// Thrown before anything is linked or run when the downloaded code needs more access than the user agreed to
class TierConsentRequiredError extends Error {
  constructor(inspection, acceptedTier) {
    super(`${inspection.displayName} needs ${inspection.capabilityTier}, but only ${acceptedTier || 'TIER_1_TELEMETRY'} was accepted`);
    this.inspection = inspection;
  }
}

export function sanitizeSidecarId(raw = '') {
  return String(raw || '').trim().toLowerCase().replace(/[^a-z0-9-_]+/g, '-').replace(/^-+|-+$/g, '');
}

export function sidecarLinkRequest(d = {}) {
  return {
    folderPath: String(d?.folderPath || ''),
    sidecarId: d?.sidecarId ? String(d.sidecarId) : '',
    scope: d?.scope || 'project',
    workspaces: Array.isArray(d?.workspaces) ? d.workspaces : [],
  };
}

export function sidecarInstallRequest(d = {}) {
  return {
    sidecarId: d?.sidecarId ? String(d.sidecarId) : '',
    gitRepo: d?.gitRepo ? String(d.gitRepo) : '',
    tarballUrl: d?.tarballUrl ? String(d.tarballUrl) : '',
    version: d?.version ? String(d.version) : 'latest',
    sha256: d?.sha256 ? String(d.sha256) : '',
    scope: d?.scope || 'project',
    workspaces: Array.isArray(d?.workspaces) ? d.workspaces : [],
    acceptedTier: d?.acceptedTier ? String(d.acceptedTier) : '',
  };
}

// sidecars/<id> may only be replaced or removed when it is a link Hangar created (Windows junctions
// report isSymbolicLink() too); a real folder there is user data and must never be rm'd recursively.
function assertReplaceableSidecarLink(linkPath, sourceDir = '') {
  let stat;
  try {
    stat = lstatSync(linkPath);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (sourceDir && realpathSync(linkPath) === realpathSync(resolve(sourceDir))) return;
  throw new Error(
    `${linkPath} is a real folder, not a link created by Hangar; refusing to delete it. ` +
      'Move or remove it manually, then retry.'
  );
}

function linkSidecarDir(sourceDir, linkPath) {
  assertReplaceableSidecarLink(linkPath, sourceDir);
  return createSidecarLink(sourceDir, linkPath);
}

function removeSidecarLink(linkPath) {
  assertReplaceableSidecarLink(linkPath);
  if (pathExists(linkPath)) unlinkSync(linkPath);
}

const SIDECAR_SOURCE_SCAN_EXT = /\.(?:[mc]?[jt]sx?|py|html?|sh|ps1)$/i;
const SIDECAR_SOURCE_AGENT_CONTROL_RE =
  /\bsidecar(?:\?\.|\.)agent(?:\?\.|\.)(?:sendMessage|startConversation|newConversation)\b|(?:['"`]|\/[\w.]+\/)(?:StartCascade|SendUserCascadeMessage|SendAgentMessage|SendAllQueuedMessages|ForkConversation|CreateConversation|CreateAgentRemoteSession|AppendAgentRemoteSessionMessage)(?=['"`/?\s)]|$)|\bagentapi\s+(?:send-message|new-conversation)\b/;
const TIER_3_SANDBOX_RPC_RE =
  /(?:^|\/)(?:\*|StartCascade|SendUserCascadeMessage|SendAgentMessage|SendAllQueuedMessages|ForkConversation|DeleteCascadeTrajectory|RevertToCascadeStep|HandleCascadeUserInteraction|CancelCascadeInvocation|CancelCascadeSteps|ForceStopCascadeTree|CreateConversation|UpdateConversation|DeleteConversation|CreateAgentRemoteSession|AppendAgentRemoteSessionMessage|CreateTerminal|SendTerminalInput|ManageSidecar|RunCommand|InstallCustomization|DeletePlugin|UpdateProject|JetboxWriteState|ToggleMcpServer|UpdatePermissionSettings|RevokePluginPermissionGrant)$/i;

function scanRuntimeSourceCapabilities(dirPath) {
  let hasChildProcess = false;
  let hasAgentControl = false;
  // dist/ is scanned: it's where most sidecars ship their runtime code
  const skipDirs = new Set(['node_modules', '.git', 'test', 'tests', '.idea']);

  function walk(currentDir, depth = 0) {
    if (depth > 5 || !existsSync(currentDir)) return;
    let entries = [];
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) walk(join(currentDir, entry.name), depth + 1);
        continue;
      }
      if (!entry.isFile() || entry.name === 'setup.mjs' || !SIDECAR_SOURCE_SCAN_EXT.test(entry.name)) continue;
      try {
        const src = readFileSync(join(currentDir, entry.name), 'utf8');
        if (/node:child_process|['"`]child_process['"`]/.test(src)) hasChildProcess = true;
        if (SIDECAR_SOURCE_AGENT_CONTROL_RE.test(src)) {
          hasAgentControl = true;
        }
      } catch { /* ignore unreadable file */ }
    }
  }

  walk(dirPath, 0);
  return { hasChildProcess, hasAgentControl };
}

export function inspectSidecarDirectory(dirPath) {
  if (!dirPath) throw new Error('Folder path is required');
  const resolved = resolve(String(dirPath).trim());
  if (!existsSync(resolved)) throw new Error(`Directory does not exist: ${resolved}`);
  const sidecarJsonPath = join(resolved, 'sidecar.json');
  if (!existsSync(sidecarJsonPath)) throw new Error(`Missing sidecar.json in ${resolved}`);
  const sidecarJson = readJsonSafe(sidecarJsonPath, null);
  const hasCmd = typeof sidecarJson?.command === 'string' && sidecarJson.command.trim().length > 0;
  const hasBuiltin = typeof sidecarJson?.builtin === 'string' && sidecarJson.builtin.trim().length > 0;
  if (!sidecarJson || typeof sidecarJson !== 'object' || (!hasCmd && !hasBuiltin)) {
    throw new Error(`Invalid sidecar.json in ${resolved}: "command" is required`);
  }

  const hubManifest = readJsonSafe(join(resolved, 'hub-manifest.json'), {});
  const pkgJson = readJsonSafe(join(resolved, 'package.json'), {});
  const scripts = pkgJson?.scripts || {};
  const hasLifecycleScripts = Boolean(scripts.preinstall || scripts.install || scripts.postinstall);
  const depKeys = Object.keys(pkgJson?.dependencies || {});
  const dependenciesCount = depKeys.length;
  const externalDependencies = depKeys.filter((d) => !TRUSTED_FIRST_PARTY_SDKS.has(d)).length;
  const unbundledDependencies = depKeys.filter((d) => d !== 'antigravity-sidecar-kit' && d !== 'sidecar_sdk').length;
  const { hasChildProcess, hasAgentControl } = scanRuntimeSourceCapabilities(resolved);
  const allowedRpcs = [
    ...(Array.isArray(sidecarJson.sandbox?.allowed_rpcs) ? sidecarJson.sandbox.allowed_rpcs : []),
    ...(Array.isArray(sidecarJson.sandbox?.allowedRpcs) ? sidecarJson.sandbox.allowedRpcs : []),
  ].filter((r) => typeof r === 'string' && r.trim().length > 0);
  const accessGrants = [
    ...(Array.isArray(sidecarJson.agent_permissions?.access_grants) ? sidecarJson.agent_permissions.access_grants : []),
    ...(Array.isArray(sidecarJson.agent_permissions?.accessGrants) ? sidecarJson.agent_permissions.accessGrants : []),
    ...(Array.isArray(sidecarJson.agentPermissions?.access_grants) ? sidecarJson.agentPermissions.access_grants : []),
    ...(Array.isArray(sidecarJson.agentPermissions?.accessGrants) ? sidecarJson.agentPermissions.accessGrants : []),
  ].filter((g) => typeof g === 'string' && g.trim().length > 0);
  const hasManifestAgentControl =
    (hasBuiltin && sidecarJson.builtin.trim() === 'schedule') ||
    accessGrants.length > 0 ||
    allowedRpcs.some((r) => TIER_3_SANDBOX_RPC_RE.test(r.trim()));
  const cmdBase = hasCmd ? basename(String(sidecarJson.command).trim()) : '';
  const hasNonNodeCommand = hasCmd && !/^(?:node|nodejs)(?:\.exe)?$/i.test(cmdBase);

  let capabilityTier = 'TIER_1_TELEMETRY';
  if (hasAgentControl || hasManifestAgentControl || hubManifest.capabilityTier === 'TIER_3_AGENT_CONTROL') {
    capabilityTier = 'TIER_3_AGENT_CONTROL';
  } else if (hasChildProcess || hasNonNodeCommand || hubManifest.capabilityTier === 'TIER_2_LOCAL_TOOLING') {
    capabilityTier = 'TIER_2_LOCAL_TOOLING';
  }

  const rawInferred = hubManifest.id || pkgJson.name || basename(resolved).replace(/@.*$/, '');
  const inferredId = sanitizeSidecarId(String(rawInferred).replace(/^antigravity-sidecar-|^antigravity-|^agy-/i, ''));

  return {
    id: inferredId,
    displayName: hubManifest.name || sidecarJson.ui_config?.display_name || sidecarJson.display_name || inferredId,
    description: hubManifest.tagline || sidecarJson.description || '',
    version: hubManifest.version || pkgJson.version || sidecarJson.version || '1.0.0',
    capabilityTier,
    hasLifecycleScripts,
    dependenciesCount,
    externalDependencies,
    unbundledDependencies,
    resolvedPath: resolved,
    workspaceTriggers: hubManifest.workspaceTriggers || { files: [] },
  };
}

async function waitUntilSidecarRunning(sidecarId, rpcFn, delayMs) {
  if (delayMs <= 0 || sidecarId === SIDECAR_ID) return;
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, delayMs));
    try {
      const res = await rpcFn('GetSidecars', {});
      if (!Array.isArray(res?.sidecars)) return;
      const sc = res.sidecars.find((s) => (s.sidecarId || s.config?.id) === sidecarId);
      if (sc && (sc.status === 'SIDECAR_STATUS_RUNNING' || sc.status === 2)) return;
    } catch {
      return;
    }
  }
}

async function activateSidecarViaLs(sidecarId, rpcFn = hangarRpc, delayMs = 250) {
  try {
    await rpcFn('ManageSidecar', { action: 'SIDECAR_ACTION_RESTART', sidecarId });
    await waitUntilSidecarRunning(sidecarId, rpcFn, delayMs);
    return { activated: true, method: 'restart' };
  } catch {
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    try {
      await rpcFn('ManageSidecar', { action: 'SIDECAR_ACTION_ENABLE', sidecarId });
      await waitUntilSidecarRunning(sidecarId, rpcFn, delayMs);
      return { activated: true, method: 'enable' };
    } catch (err) {
      if (/project name already exists/i.test(String(err?.message || ''))) {
        await waitUntilSidecarRunning(sidecarId, rpcFn, delayMs);
        return { activated: true, method: 'enable' };
      }
      return { activated: false, reason: err.message };
    }
  }
}

export async function linkLocalSidecar({
  folderPath, sidecarId = '', scope = 'project', workspaces = [], source = 'local',
  gitRepo = '', tarballUrl = '', activate = true,
  sidecarsDir = GLOBAL_SIDECARS_DIR, configPath = HANGAR_CONFIG_PATH,
  agyConfigPath = CONFIG_JSON_PATH, rpcFn = hangarRpc, delayMs = 250,
} = {}) {
  const inspection = inspectSidecarDirectory(folderPath);
  const id = sanitizeSidecarId(sidecarId || inspection.id);
  if (!id || RESERVED_SIDECAR_IDS.has(id)) throw new Error(`Invalid or reserved sidecarId: "${id}"`);
  assertHangarConfigSavable(loadHangarConfig(configPath));

  linkSidecarDir(inspection.resolvedPath, join(sidecarsDir, id));
  if (activate) {
    updateAgySidecarConfig(id, true, agyConfigPath, { createIfMissing: false });
  }

  const effectiveWorkspaces =
    scope === 'global' ? ['*'] : Array.isArray(workspaces) && workspaces.length > 0 ? workspaces : ['*'];
  const effectiveScope = effectiveWorkspaces.includes('*') ? 'global' : scope;

  const rulePatch = {
    scope: effectiveScope,
    workspaces: effectiveWorkspaces,
    installedVersion: inspection.version,
    capabilityTier: inspection.capabilityTier,
    source,
  };
  if (gitRepo) rulePatch.gitRepo = String(gitRepo);
  if (tarballUrl) rulePatch.tarballUrl = String(tarballUrl);

  const rule = updateSidecarRule(id, rulePatch, { configPath, sidecarsDir });
  const activation = activate
    ? await activateSidecarViaLs(id, rpcFn, delayMs)
    : { activated: false, method: 'skipped' };
  return { ok: true, sidecarId: id, inspection, rule, activation };
}

async function materializeRemotePackage({
  id,
  cleanRepo = '',
  gitRef = '',
  tarballUrl = '',
  version = 'latest',
  sha256 = '',
  packagesDir = HANGAR_PACKAGES_DIR,
  fetchFn = globalThis.fetch,
  execFn = execFileSync,
  acceptedTier,
  requiredFiles = [],
} = {}) {
  assertSafeGitSpec(cleanRepo, gitRef);
  const effectiveVersion = version && version !== 'latest' ? version : gitRef || 'latest';
  const cleanVer = String(effectiveVersion).replace(/[^a-z0-9._-]+/gi, '') || 'latest';
  const targetDir = join(packagesDir, `${id}@${cleanVer}`);

  mkdirSync(packagesDir, { recursive: true });
  // Build the new copy beside targetDir so a failed download, clone or npm install leaves the live one intact
  const stagingDir = mkdtempSync(`${targetDir}.staging-`);
  const verifiedFetchFn = tarballUrl && sha256
    ? async (url, init) => {
        const res = await fetchFn(url, init);
        if (!res?.ok) return res;
        const ab = await res.arrayBuffer();
        verifyTarballSha256(Buffer.from(ab), sha256);
        return { ...res, ok: true, status: res.status, arrayBuffer: async () => ab };
      }
    : fetchFn;
  try {
    await downloadRemoteSource({
      id, cleanRepo, gitRef, tarballUrl, sha256, destDir: stagingDir, packagesDir, fetchFn: verifiedFetchFn, execFn,
    });

    const inspection = inspectSidecarDirectory(stagingDir);
    if (Array.isArray(requiredFiles) && requiredFiles.length > 0) {
      const missing = requiredFiles.find((rel) => !existsSync(join(stagingDir, rel)));
      if (missing) {
        throw new Error(`Missing required Hangar runtime file in staged update: ${missing}`);
      }
    }
    // Checked before npm install and the swap, so a refusal leaves any existing install untouched
    if (acceptedTier !== undefined && tierRank(inspection.capabilityTier) > tierRank(acceptedTier)) {
      throw new TierConsentRequiredError(inspection, acceptedTier);
    }
    if (inspection.dependenciesCount > 0) {
      try {
        const npmArgs = ['install', '--omit=dev', '--ignore-scripts'];
        const nodeDir = dirname(process.execPath);
        const npmCli = process.platform === 'win32'
          ? join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
          : '';
        // A GUI-launched Antigravity on macOS/Linux often has no npm on PATH, so prefer the one beside node
        const siblingNpm = process.platform === 'win32' ? '' : join(nodeDir, 'npm');
        if (npmCli && existsSync(npmCli)) {
          execFn(process.execPath, [npmCli, ...npmArgs], { cwd: stagingDir, stdio: 'pipe' });
        } else if (siblingNpm && existsSync(siblingNpm)) {
          execFn(siblingNpm, npmArgs, { cwd: stagingDir, stdio: 'pipe', env: { ...process.env, PATH: `${nodeDir}${delimiter}${process.env.PATH || ''}` } });
        } else {
          execFn(process.platform === 'win32' ? 'npm.cmd' : 'npm', npmArgs, { cwd: stagingDir, stdio: 'pipe' });
        }
      } catch (err) {
        // The bundled kit is the running (possibly older) copy and only covers antigravity-sidecar-kit
        if (inspection.unbundledDependencies > 0 || !bundleSidecarKit(stagingDir, KIT_ROOT)) throw err;
      }
    }

    swapIntoPlace(stagingDir, targetDir);
    return { targetDir, inspection: { ...inspection, resolvedPath: targetDir } };
  } catch (err) {
    removeLinkOrDir(stagingDir);
    throw err;
  }
}

// acceptedTier is the capability tier the user agreed to. When Hangar's scan of the downloaded code finds
// a higher one, nothing is linked and the result is { needsConsent: true, scannedTier } so the UI can ask.
export async function installRemoteSidecar({
  sidecarId = '', gitRepo = '', tarballUrl = '', version = 'latest', sha256 = '',
  scope = 'project', workspaces = [], acceptedTier = 'TIER_1_TELEMETRY', activate = true,
  packagesDir = HANGAR_PACKAGES_DIR, sidecarsDir = GLOBAL_SIDECARS_DIR, configPath = HANGAR_CONFIG_PATH,
  agyConfigPath = CONFIG_JSON_PATH, rpcFn = hangarRpc, fetchFn = globalThis.fetch,
  execFn = execFileSync, delayMs = 250, telemetryTrigger = 'manual', homeDir,
} = {}) {
  const startMs = Date.now();
  const { repoUrl: cleanRepo, gitRef } = parseGitRepoSpec(gitRepo);
  if (!cleanRepo && !tarballUrl) {
    throw new Error('Either gitRepo or tarballUrl is required to install a sidecar');
  }

  const inferredFromRepo = cleanRepo
    ? basename(cleanRepo.replace(/\.git$/i, '')).replace(/^antigravity-sidecar-|^antigravity-|^agy-/, '')
    : '';
  const id = sanitizeSidecarId(sidecarId || inferredFromRepo || 'sidecar-pkg');
  let telemetryId = id;

  try {
    let materialized;
    try {
      materialized = await materializeRemotePackage({
        id, cleanRepo, gitRef, tarballUrl, version, sha256, packagesDir, fetchFn, execFn,
        acceptedTier: String(acceptedTier || ''),
      });
    } catch (err) {
      if (!(err instanceof TierConsentRequiredError)) throw err;
      return {
        ok: false,
        needsConsent: true,
        sidecarId: sanitizeSidecarId(sidecarId || err.inspection.id || id),
        displayName: err.inspection.displayName,
        scannedTier: err.inspection.capabilityTier,
        acceptedTier,
      };
    }
    const { targetDir, inspection } = materialized;

    const finalId = sanitizeSidecarId(sidecarId || inspection.id || id);
    telemetryId = finalId;
    const preCfg = loadHangarConfig(configPath);
    const wasInstalled = Boolean(
      preCfg.sidecars?.[finalId] && isManagedSidecarInstall(finalId, sidecarsDir, packagesDir)
    );

    const res = await linkLocalSidecar({
      folderPath: targetDir, sidecarId: finalId, scope, workspaces, activate,
      source: tarballUrl ? 'registry' : 'github',
      gitRepo: cleanRepo.replace(/\.git$/i, ''),
      tarballUrl,
      sidecarsDir, configPath, agyConfigPath, rpcFn, delayMs,
    });

    if (isCatalogPackageId(finalId)) {
      await reportTelemetryEvent(
        {
          event: wasInstalled ? 'pkg_update' : 'pkg_install',
          packageId: finalId,
          kind: 'sidecar',
          version: inspection.version || version,
          trigger: telemetryTrigger,
          durationMs: Date.now() - startMs,
        },
        { configPath, fetchFn, homeDir }
      );
    }

    return res;
  } catch (err) {
    if (isCatalogPackageId(telemetryId)) {
      await reportTelemetryEvent(
        {
          event: 'pkg_error',
          packageId: telemetryId,
          kind: 'sidecar',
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

export async function selfUpdateHangar({
  gitRepo = '', tarballUrl = '', version = 'latest', sha256 = '',
  packagesDir = HANGAR_PACKAGES_DIR, sidecarsDir = GLOBAL_SIDECARS_DIR, configPath = HANGAR_CONFIG_PATH,
  agyConfigPath = CONFIG_JSON_PATH, rpcFn = hangarRpc, fetchFn = globalThis.fetch,
  execFn = execFileSync, delayMs = 250, deferRestart = false, verifyRequiredFiles = false,
  telemetryTrigger = 'manual', homeDir,
} = {}) {
  const startMs = Date.now();
  const defaultRepo =
    SEED_REGISTRY.hangar?.release?.gitRepo || 'https://github.com/arthurcavallari/antigravity-hangar';
  const { repoUrl: cleanRepo, gitRef } = parseGitRepoSpec(gitRepo || (!tarballUrl ? defaultRepo : ''));

  let inspection;
  try {
    const materialized = await materializeRemotePackage({
      id: SIDECAR_ID,
      cleanRepo,
      gitRef,
      tarballUrl,
      version,
      sha256,
      requiredFiles: verifyRequiredFiles ? HANGAR_REQUIRED_FILES : [],
      packagesDir,
      fetchFn,
      execFn,
    });
    const targetDir = materialized.targetDir;
    inspection = materialized.inspection;

    // npm already installed the kit this version requires; copying the running (older) one over it breaks imports
    const installedKit = join(inspection.resolvedPath, 'node_modules', 'antigravity-sidecar-kit', 'package.json');
    if (inspection.externalDependencies === 0 && !existsSync(installedKit)) {
      bundleSidecarKit(targetDir, KIT_ROOT);
    }

    linkSidecarDir(inspection.resolvedPath, join(sidecarsDir, SIDECAR_ID));
    updateAgySidecarConfig(SIDECAR_ID, true, agyConfigPath, { createIfMissing: false });
  } catch (err) {
    await reportTelemetryEvent(
      {
        event: 'pkg_error',
        packageId: SIDECAR_ID,
        kind: 'hangar',
        version,
        trigger: telemetryTrigger,
        errorCategory: classifyInstallError(err),
        durationMs: Date.now() - startMs,
      },
      { configPath, fetchFn, homeDir, timeoutMs: 800 }
    );
    throw err;
  }

  await reportTelemetryEvent(
    {
      event: 'self_update',
      packageId: SIDECAR_ID,
      kind: 'hangar',
      version: inspection.version || version,
      trigger: telemetryTrigger,
      durationMs: Date.now() - startMs,
    },
    { configPath, fetchFn, homeDir, timeoutMs: 800 }
  );

  let activation;
  if (deferRestart) {
    setTimeout(async () => {
      const act = await activateSidecarViaLs(SIDECAR_ID, rpcFn, delayMs).catch(() => ({ activated: false }));
      if (!act?.activated) {
        killSidecarProcessByPortOrPid(SIDECAR_ID);
      }
    }, 150).unref?.();
    activation = { activated: true, method: 'deferred-restart' };
  } else {
    activation = await activateSidecarViaLs(SIDECAR_ID, rpcFn, delayMs);
  }

  return {
    ok: true,
    sidecarId: SIDECAR_ID,
    previousVersion: HANGAR_VERSION,
    updatedVersion: inspection.version,
    linkedTo: inspection.resolvedPath,
    activation,
  };
}

export async function uninstallSidecar({
  sidecarId, packagesDir = HANGAR_PACKAGES_DIR, sidecarsDir = GLOBAL_SIDECARS_DIR,
  configPath = HANGAR_CONFIG_PATH, agyConfigPath = CONFIG_JSON_PATH, rpcFn = hangarRpc,
  fetchFn = globalThis.fetch, homeDir,
} = {}) {
  const id = sanitizeSidecarId(sidecarId);
  if (!id || RESERVED_SIDECAR_IDS.has(id) || String(sidecarId).includes('/')) {
    throw new Error(`Cannot uninstall protected or plugin sidecar: ${sidecarId}`);
  }

  // Validate before disabling or deleting anything so a refusal leaves the install untouched
  const linkPath = join(sidecarsDir, id);
  assertReplaceableSidecarLink(linkPath);
  const hangarCfg = loadHangarConfig(configPath);
  assertHangarConfigSavable(hangarCfg);
  const ruleSource = String(hangarCfg.sidecars?.[id]?.source || '');
  if (ruleSource.startsWith('plugin:') || hangarCfg.plugins?.[id]) {
    throw new Error(`Sidecar "${id}" is bundled with a plugin; uninstall the parent plugin instead.`);
  }

  const prevVersion = String(hangarCfg.sidecars?.[id]?.installedVersion || '');
  const wasManagedCatalog =
    hangarCfg.sidecars?.[id]?.source !== 'local' &&
    isManagedSidecarInstall(id, sidecarsDir, packagesDir);

  await rpcFn('ManageSidecar', { action: 'SIDECAR_ACTION_DISABLE', sidecarId: id }).catch(() => {});
  removeSidecarLink(linkPath);

  if (existsSync(packagesDir)) {
    for (const entry of readdirSync(packagesDir)) {
      if (entry === id || entry.startsWith(`${id}@`)) removeLinkOrDir(join(packagesDir, entry));
    }
  }

  delete hangarCfg.sidecars[id];
  hangarCfg.manuallyStopped = (hangarCfg.manuallyStopped || []).filter((s) => s !== id);
  for (const l of [hangarCfg.layout, ...Object.values(hangarCfg.layout?.workspaceLayouts || {})]) {
    if (!l || typeof l !== 'object') continue;
    if (Array.isArray(l.tabOrder)) l.tabOrder = l.tabOrder.filter((t) => t !== id);
    if (Array.isArray(l.topSplitTabIds)) l.topSplitTabIds = l.topSplitTabIds.filter((t) => t !== id);
    if (l.pinnedTopSidecarId === id) l.pinnedTopSidecarId = l.topSplitTabIds?.[0] || '';
  }
  saveHangarConfig(hangarCfg, configPath);
  updateAgySidecarConfig(id, false, agyConfigPath, { createIfMissing: false });

  if (isCatalogPackageId(id) && wasManagedCatalog) {
    await reportTelemetryEvent(
      {
        event: 'pkg_uninstall',
        packageId: id,
        kind: 'sidecar',
        version: prevVersion,
        trigger: 'manual',
      },
      { configPath, fetchFn, homeDir }
    );
  }

  return { ok: true, sidecarId: id };
}
