/**
 * @fileoverview Package installer, local folder linker, capability tier inspector,
 * and uninstaller for Antigravity Hangar.
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, unlinkSync,
} from 'node:fs';
import { basename, dirname, join, posix, resolve, win32 } from 'node:path';
import { readJsonSafe, updateAgySidecarConfig } from 'antigravity-sidecar-kit/config';
import { killSidecarProcessByPortOrPid } from 'antigravity-sidecar-kit/rpc';
import { assertNoSymlinks, scanSidecarCapabilities } from 'antigravity-sidecar-kit/scanner';
import { bundleSidecarKit, createSidecarLink, KIT_ROOT, removeLinkOrDir } from 'antigravity-sidecar-kit/setup';
import {
  CONFIG_JSON_PATH, CONTEXT_MONITOR_PLUGIN_SIDECAR_ID, CONTEXT_MONITOR_SIDECAR_ID,
  GLOBAL_PLUGINS_DIR, GLOBAL_SIDECARS_DIR, HANGAR_CONFIG_PATH,
  HANGAR_PACKAGES_DIR, HANGAR_REQUIRED_FILES, HANGAR_VERSION, PLUGIN_ID, PLUGIN_SIDECAR_ID,
  RESERVED_SIDECAR_IDS, SEED_REGISTRY, SIDECAR_ID, isHangarSidecarId,
} from './constants.mjs';
import {
  assertHangarConfigSavable, loadHangarConfig, saveHangarConfig, syncHangarViewFlags, updateSidecarRule,
} from './config-store.mjs';
import { installHangarPluginBridge, removeAgySidecarEntry, updateAgyPluginConfig } from './hangar-setup.mjs';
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
export const TIER_3_RPC_238_RE =
  /(?:^|[/.])(?:\*|LanguageServerService|JetskiRemoteAgentProxyService|TaskService|ConversationService|StartCascade|SendUserCascadeMessage|SendAgentMessage|SendAllQueuedMessages|ForkConversation|DeleteCascadeTrajectory|RevertToCascadeStep|HandleCascadeUserInteraction|CancelCascadeInvocation|CancelCascadeSteps|ForceStopCascadeTree|CreateConversation|UpdateConversation|DeleteConversation|CreateAgentRemoteSession|AppendAgentRemoteSessionMessage|UpdateAgentRemoteSession|UploadAgentRemoteSessionAttachment|CancelAgentRemoteSessionMessage|CreateRemoteAgent|UpdateAgent|UpdateAgentConfig|DeleteAgent|EnableAgent|DisableAgent|SetAgentWorkspacePermissions|SetAgentTriggerPaused|RenewTriggerCredentials|SyncAgentEnvironment|CreateTerminal|SendTerminalInput|ManageSidecar|ManageConversationSidecar|RunCommand|InstallCustomization|DeletePlugin|UploadRemoteSkill|DeleteRemoteSkill|UploadSkill|DeleteSkill|UpdateAgentPlugins|SyncPluginInstallations|StartPluginOAuth|SaveRemoteUserCredential|DeleteRemoteUserCredential|SaveUserCredential|DeleteUserCredential|SetGeminiApiKey|ClaimBankedQuotaReset|CreateWorktree|CallMcpTool|CallMcpAppTool|LaunchMcpApp|UpdateProject|JetboxWriteState|ToggleMcpServer|UpdatePermissionSettings|RevokePluginPermissionGrant)(?:@[^\s/]+)?$/i;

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

function inferSidecarId(resolvedDir, hubManifest = {}, pkgJson = {}) {
  const rawInferred = hubManifest?.id || pkgJson?.name || basename(resolvedDir).replace(/@.*$/, '');
  return sanitizeSidecarId(String(rawInferred).replace(/^antigravity-sidecar-|^antigravity-|^agy-/i, ''));
}

function resolveLocalGrantedUris(
  resolvedFolder,
  {
    sidecarId = '',
    hubManifest = {},
    pkgJson = {},
    configPath = HANGAR_CONFIG_PATH,
    sidecarsDir = GLOBAL_SIDECARS_DIR,
  } = {}
) {
  let cfg = null;
  try {
    cfg = loadHangarConfig(configPath);
  } catch {
    return [];
  }
  const candidateId = sidecarId
    ? sanitizeSidecarId(sidecarId)
    : inferSidecarId(resolvedFolder, hubManifest, pkgJson);
  if (!candidateId) return [];
  const existingRule = cfg?.sidecars?.[candidateId];
  if (existingRule?.source !== 'local' || !Array.isArray(existingRule.grantedWorkspaceUris)) {
    return [];
  }
  const existingLink = join(sidecarsDir, candidateId);
  if (pathExists(existingLink)) {
    try {
      if (realpathSync(existingLink) !== realpathSync(resolvedFolder)) {
        return [];
      }
    } catch {
      return [];
    }
  }
  return existingRule.grantedWorkspaceUris;
}

export function inspectSidecarDirectory(
  dirPath,
  {
    ignoredWorkspaceUris = undefined,
    honorLocalGrants = false,
    configPath = HANGAR_CONFIG_PATH,
    sidecarsDir = GLOBAL_SIDECARS_DIR,
  } = {}
) {
  if (!dirPath) throw new Error('Folder path is required');
  const resolved = resolve(String(dirPath).trim());
  if (!existsSync(resolved)) throw new Error(`Directory does not exist: ${resolved}`);
  const sidecarJsonPath = join(resolved, 'sidecar.json');
  if (!existsSync(sidecarJsonPath)) throw new Error(`Missing sidecar.json in ${resolved}`);
  const sidecarJson = readJsonSafe(sidecarJsonPath, null);
  const hasCmd = typeof sidecarJson?.command === 'string' && sidecarJson.command.trim().length > 0;
  const hasBuiltin = typeof sidecarJson?.builtin === 'string' && sidecarJson.builtin.trim().length > 0;
  if (!sidecarJson || typeof sidecarJson !== 'object' || Array.isArray(sidecarJson) || (!hasCmd && !hasBuiltin)) {
    throw new Error(`Invalid sidecar.json in ${resolved}: "command" is required`);
  }

  const rawHubManifest = readJsonSafe(join(resolved, 'hub-manifest.json'), {});
  const hubManifest =
    rawHubManifest && typeof rawHubManifest === 'object' && !Array.isArray(rawHubManifest)
      ? rawHubManifest
      : {};
  const rawPkgJson = readJsonSafe(join(resolved, 'package.json'), {});
  const pkgJson =
    rawPkgJson && typeof rawPkgJson === 'object' && !Array.isArray(rawPkgJson)
      ? rawPkgJson
      : {};
  const scripts = pkgJson?.scripts || {};
  const hasLifecycleScripts = Boolean(scripts.preinstall || scripts.install || scripts.postinstall);
  const depKeys = Object.keys(pkgJson?.dependencies || {});
  const dependenciesCount = depKeys.length;
  const externalDependencies = depKeys.filter((d) => !TRUSTED_FIRST_PARTY_SDKS.has(d)).length;
  const unbundledDependencies = depKeys.filter((d) => d !== 'antigravity-sidecar-kit' && d !== 'sidecar_sdk').length;
  const effectiveIgnoredUris =
    ignoredWorkspaceUris !== undefined
      ? ignoredWorkspaceUris
      : honorLocalGrants
        ? resolveLocalGrantedUris(resolved, {
            hubManifest,
            pkgJson,
            configPath,
            sidecarsDir,
          })
        : [];
  const scanned = scanSidecarCapabilities(resolved, {
    sidecarJson,
    hubManifest,
    ignoredWorkspaceUris: effectiveIgnoredUris,
  });
  const tierReasons = Array.isArray(scanned.reasons) ? [...scanned.reasons] : [];
  const pushTierReason = (msg) => {
    if (msg && !tierReasons.includes(msg)) tierReasons.push(msg);
  };
  let forceTier3 = false;

  const hasSandboxKey = 'sandbox' in sidecarJson && sidecarJson.sandbox !== undefined;
  const isPlainSandbox =
    hasSandboxKey &&
    sidecarJson.sandbox !== null &&
    typeof sidecarJson.sandbox === 'object' &&
    !Array.isArray(sidecarJson.sandbox) &&
    (Object.getPrototypeOf(sidecarJson.sandbox) === Object.prototype ||
      Object.getPrototypeOf(sidecarJson.sandbox) === null);
  if (hasSandboxKey && !isPlainSandbox) {
    forceTier3 = true;
    pushTierReason('malformed sandbox configuration cannot verify sandbox or RPC restrictions');
  }

  if (isPlainSandbox) {
    const rawUnrestrictedRpcs = [
      sidecarJson.sandbox.allow_unrestricted_rpcs,
      sidecarJson.sandbox.allowUnrestrictedRpcs,
    ].filter((v) => v !== undefined);
    if (rawUnrestrictedRpcs.some((v) => typeof v !== 'boolean')) {
      forceTier3 = true;
      pushTierReason('malformed sandbox.allow_unrestricted_rpcs cannot verify RPC restrictions');
    } else if (rawUnrestrictedRpcs.includes(true)) {
      forceTier3 = true;
      pushTierReason('sandbox.allow_unrestricted_rpcs grants unrestricted Language Server RPC access');
    }

    const rawUnrestrictedNet = [
      sidecarJson.sandbox.allow_unrestricted_network,
      sidecarJson.sandbox.allowUnrestrictedNetwork,
    ].filter((v) => v !== undefined && v !== null);
    if (rawUnrestrictedNet.some((v) => typeof v !== 'boolean')) {
      forceTier3 = true;
      pushTierReason('malformed sandbox.allow_unrestricted_network cannot verify sandbox restrictions');
    } else if (rawUnrestrictedNet.includes(true)) {
      pushTierReason('enables unrestricted sandbox network access (sandbox.allow_unrestricted_network: true)');
    }
  }

  const rawAllowedRpcs = [];
  let hasMalformedAllowedRpcs = false;
  for (const rpcs of [
    ...(isPlainSandbox ? [sidecarJson.sandbox.allowed_rpcs, sidecarJson.sandbox.allowedRpcs] : []),
    sidecarJson.allowed_rpcs,
    sidecarJson.allowedRpcs,
  ]) {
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
    forceTier3 = true;
    pushTierReason('malformed sandbox.allowed_rpcs cannot verify RPC restrictions');
  } else if (rawAllowedRpcs.length > 0) {
    const controlRpcs = [...new Set(rawAllowedRpcs)].filter((r) => TIER_3_RPC_238_RE.test(r));
    if (controlRpcs.length > 0) {
      forceTier3 = true;
      pushTierReason(`sandbox.allowed_rpcs grants agent or host control (${controlRpcs.join(', ')})`);
    }
  }

  const capabilityTier = forceTier3 ? 'TIER_3_AGENT_CONTROL' : scanned.capabilityTier;
  const inferredId = inferSidecarId(resolved, hubManifest, pkgJson);

  return {
    id: inferredId,
    displayName: hubManifest.name || sidecarJson.ui_config?.display_name || sidecarJson.display_name || inferredId,
    description: hubManifest.tagline || sidecarJson.description || '',
    version: hubManifest.version || pkgJson.version || sidecarJson.version || '1.0.0',
    capabilityTier,
    tierReasons,
    hasLifecycleScripts,
    dependenciesCount,
    externalDependencies,
    unbundledDependencies,
    resolvedPath: resolved,
    workspaceTriggers: hubManifest.workspaceTriggers || { files: [] },
  };
}

async function waitUntilSidecarRunning(sidecarId, rpcFn, delayMs) {
  if (delayMs <= 0 || isHangarSidecarId(sidecarId)) return;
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
  if (!folderPath) throw new Error('Folder path is required');
  const resolvedFolder = resolve(String(folderPath).trim());
  const hangarCfg = loadHangarConfig(configPath);
  assertHangarConfigSavable(hangarCfg);
  const rawHub = readJsonSafe(join(resolvedFolder, 'hub-manifest.json'), {});
  const rawPkg = readJsonSafe(join(resolvedFolder, 'package.json'), {});
  const grantedUris =
    source === 'local'
      ? resolveLocalGrantedUris(resolvedFolder, {
          sidecarId,
          hubManifest: rawHub && typeof rawHub === 'object' && !Array.isArray(rawHub) ? rawHub : {},
          pkgJson: rawPkg && typeof rawPkg === 'object' && !Array.isArray(rawPkg) ? rawPkg : {},
          configPath,
          sidecarsDir,
        })
      : [];
  const inspection = inspectSidecarDirectory(folderPath, { ignoredWorkspaceUris: grantedUris });
  const id = sanitizeSidecarId(sidecarId || inspection.id);
  if (!id || RESERVED_SIDECAR_IDS.has(id)) throw new Error(`Invalid or reserved sidecarId: "${id}"`);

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

export function resolveNpmInvocation(
  npmArgs,
  {
    platform = process.platform,
    execPath = process.execPath,
    env = process.env,
    existsFn = existsSync,
  } = {}
) {
  const pathMod = platform === 'win32' ? win32 : posix;
  const nodeDir = pathMod.dirname(execPath);
  if (platform === 'win32') {
    const siblingNpmCli = pathMod.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (existsFn(siblingNpmCli)) {
      return { cmd: execPath, args: [siblingNpmCli, ...npmArgs], opts: { windowsHide: true } };
    }
    // Under Antigravity's Electron runtime (ELECTRON_RUN_AS_NODE), execPath is Antigravity.exe with no sibling npm-cli.js.
    // Prefer npm-cli.js + node.exe found on PATH; otherwise wrap npm.cmd via ComSpec to avoid Node's win32 .cmd EINVAL.
    const rawPath = String(env?.PATH ?? env?.Path ?? '');
    const pathDirs = rawPath
      .split(';')
      .map((entry) => entry.trim().replace(/^"+|"+$/g, ''))
      .filter(Boolean);
    const findNodeInPath = () => {
      for (const dir of pathDirs) {
        const candidateNode = pathMod.join(dir, 'node.exe');
        if (existsFn(candidateNode)) return candidateNode;
      }
      return execPath;
    };
    for (const dir of pathDirs) {
      const candidateCli = pathMod.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
      if (existsFn(candidateCli)) {
        const siblingNode = pathMod.join(dir, 'node.exe');
        const nodeBin = existsFn(siblingNode) ? siblingNode : findNodeInPath();
        return { cmd: nodeBin, args: [candidateCli, ...npmArgs], opts: { windowsHide: true } };
      }
    }
    const comspec = env?.ComSpec || env?.COMSPEC || 'cmd.exe';
    return {
      cmd: comspec,
      args: ['/d', '/s', '/c', 'npm.cmd', ...npmArgs],
      opts: { windowsHide: true },
    };
  }

  // A GUI-launched Antigravity on macOS/Linux often has no npm on PATH, so prefer the one beside node
  const siblingNpm = pathMod.join(nodeDir, 'npm');
  if (existsFn(siblingNpm)) {
    return {
      cmd: siblingNpm,
      args: npmArgs,
      opts: { env: { ...env, PATH: `${nodeDir}${pathMod.delimiter}${env?.PATH || ''}` } },
    };
  }
  return { cmd: 'npm', args: npmArgs, opts: {} };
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
    assertNoSymlinks(stagingDir);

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
        const { cmd, args, opts } = resolveNpmInvocation(npmArgs);
        execFn(cmd, args, { cwd: stagingDir, stdio: 'pipe', ...opts });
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
  packagesDir = HANGAR_PACKAGES_DIR, sidecarsDir = GLOBAL_SIDECARS_DIR,
  pluginsDir = sidecarsDir === GLOBAL_SIDECARS_DIR ? GLOBAL_PLUGINS_DIR : '',
  configPath = HANGAR_CONFIG_PATH,
  agyConfigPath = CONFIG_JSON_PATH, rpcFn = hangarRpc, fetchFn = globalThis.fetch,
  execFn = execFileSync, delayMs = 250, deferRestart = false, verifyRequiredFiles = false,
  telemetryTrigger = 'manual', homeDir, killProcessFn = killSidecarProcessByPortOrPid,
} = {}) {
  const startMs = Date.now();
  const defaultRepo =
    SEED_REGISTRY.hangar?.release?.gitRepo || 'https://github.com/arthurcavallari/antigravity-hangar';
  const { repoUrl: cleanRepo, gitRef } = parseGitRepoSpec(gitRepo || (!tarballUrl ? defaultRepo : ''));

  let inspection;
  let isPluginBundle = false;
  let migratedStandalone = false;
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

    const layout = loadHangarConfig(configPath).layout || {};
    const viewFlags = {
      pinToToolbar: layout.pinToToolbar === true,
      hideFloatingComposer: layout.hideFloatingComposer === true,
    };
    isPluginBundle =
      Boolean(pluginsDir) &&
      existsSync(join(inspection.resolvedPath, 'plugin.json')) &&
      existsSync(join(inspection.resolvedPath, 'sidecars', 'hangar', 'sidecar.json'));

    if (isPluginBundle) {
      syncHangarViewFlags(join(inspection.resolvedPath, 'sidecars', 'hangar', 'sidecar.json'), viewFlags);
      syncHangarViewFlags(join(inspection.resolvedPath, 'sidecar.json'), viewFlags);
      const pluginLinkPath = join(pluginsDir, PLUGIN_ID);
      // Install plugins/hangar as a real-directory bridge (Antigravity ignores symlinks/junctions in plugins/).
      // Fails closed on an unmanaged real directory before touching config or legacy links.
      const bridge = installHangarPluginBridge(inspection.resolvedPath, pluginLinkPath, {
        mode: 'copy',
        version: inspection.version || version,
        viewFlags,
        force: false,
      });
      try {
        await rpcFn('JetboxWriteState', {
          userConfig: { plugins: { [PLUGIN_ID]: { enabled: true } } },
        });
      } catch (rpcErr) {
        // Roll back plugins/hangar before rethrowing so failed activation cannot leave dual-enabled state
        bridge.rollback();
        throw rpcErr;
      }
      updateAgyPluginConfig(PLUGIN_ID, true, agyConfigPath, { createIfMissing: false });
      const legacyPath = sidecarsDir ? join(sidecarsDir, SIDECAR_ID) : '';
      let legacyIsSymlink = false;
      if (legacyPath) {
        try {
          legacyIsSymlink = lstatSync(legacyPath).isSymbolicLink();
        } catch {}
      }
      if (legacyIsSymlink) {
        removeSidecarLink(legacyPath);
        removeAgySidecarEntry([SIDECAR_ID], agyConfigPath);
        migratedStandalone = true;
      }
    } else {
      syncHangarViewFlags(join(inspection.resolvedPath, 'sidecar.json'), viewFlags);
      linkSidecarDir(inspection.resolvedPath, join(sidecarsDir, SIDECAR_ID));
      updateAgySidecarConfig(SIDECAR_ID, true, agyConfigPath, { createIfMissing: false });
    }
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

  const targetSidecarId = isPluginBundle ? PLUGIN_SIDECAR_ID : SIDECAR_ID;
  let activation;
  if (deferRestart) {
    setTimeout(async () => {
      const act = await activateSidecarViaLs(targetSidecarId, rpcFn, delayMs).catch(() => ({ activated: false }));
      if (act?.activated === true) {
        if (migratedStandalone) {
          await rpcFn('ManageSidecar', { action: 'SIDECAR_ACTION_DISABLE', sidecarId: SIDECAR_ID }).catch(() => {});
        }
      } else {
        killProcessFn(targetSidecarId);
      }
    }, 150).unref?.();
    activation = { activated: true, method: 'deferred-restart' };
  } else {
    activation = await activateSidecarViaLs(targetSidecarId, rpcFn, delayMs);
    if (activation?.activated === true && migratedStandalone) {
      await rpcFn('ManageSidecar', { action: 'SIDECAR_ACTION_DISABLE', sidecarId: SIDECAR_ID }).catch(() => {});
    }
  }

  return {
    ok: true,
    sidecarId: targetSidecarId,
    previousVersion: HANGAR_VERSION,
    updatedVersion: inspection.version,
    linkedTo: inspection.resolvedPath,
    ...(isPluginBundle ? { migratedStandalone } : {}),
    activation,
  };
}

export async function uninstallSidecar({
  sidecarId, packagesDir = HANGAR_PACKAGES_DIR, sidecarsDir = GLOBAL_SIDECARS_DIR,
  pluginsDir = GLOBAL_PLUGINS_DIR,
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
  const hasStandaloneLink = pathExists(linkPath);
  const hasPluginRecord = Boolean(hangarCfg.plugins?.[id]);
  if (ruleSource.startsWith('plugin:') || (hasPluginRecord && !hasStandaloneLink)) {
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
      if (entry === id || entry.startsWith(`${id}@`)) {
        const entryPath = join(packagesDir, entry);
        if (hasPluginRecord && existsSync(join(entryPath, 'plugin.json'))) continue;
        removeLinkOrDir(entryPath);
      }
    }
  }

  delete hangarCfg.sidecars[id];
  hangarCfg.manuallyStopped = (hangarCfg.manuallyStopped || []).filter((s) => s !== id);
  const migrateToPluginCm =
    id === CONTEXT_MONITOR_SIDECAR_ID &&
    (hasPluginRecord || (Boolean(pluginsDir) && existsSync(join(pluginsDir, CONTEXT_MONITOR_SIDECAR_ID))));
  for (const l of [hangarCfg.layout, ...Object.values(hangarCfg.layout?.workspaceLayouts || {})]) {
    if (!l || typeof l !== 'object') continue;
    const cleanList = (arr) =>
      migrateToPluginCm
        ? [...new Set(arr.map((t) => (t === id ? CONTEXT_MONITOR_PLUGIN_SIDECAR_ID : t)))]
        : arr.filter((t) => t !== id);
    if (Array.isArray(l.tabOrder)) l.tabOrder = cleanList(l.tabOrder);
    if (Array.isArray(l.topSplitTabIds)) l.topSplitTabIds = cleanList(l.topSplitTabIds);
    if (Array.isArray(l.pinnedTabIds)) l.pinnedTabIds = cleanList(l.pinnedTabIds);
    if (Array.isArray(l.openTabIds)) l.openTabIds = cleanList(l.openTabIds);
    if (Array.isArray(l.closedTabIds)) l.closedTabIds = l.closedTabIds.filter((t) => t !== id);
    if (l.pinnedTopSidecarId === id) {
      l.pinnedTopSidecarId = migrateToPluginCm
        ? CONTEXT_MONITOR_PLUGIN_SIDECAR_ID
        : (l.topSplitTabIds?.[0] || '');
    }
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
