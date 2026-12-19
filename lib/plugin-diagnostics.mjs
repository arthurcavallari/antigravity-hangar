/**
 * @fileoverview Runtime health inspector for installed Antigravity plugins.
 * Scans MCP server definitions and lifecycle hooks for missing binaries on PATH
 * and unconfigured ${VAR} environment variable placeholders without exposing secret values.
 */

import { existsSync, readdirSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { readJsonSafe } from 'antigravity-sidecar-kit/config';
import { getCurrentRequestContext, isLoopbackOrigin, verifySidecarToken } from 'antigravity-sidecar-kit/state-sync';
import { GLOBAL_PLUGINS_DIR, isHangarPluginDir } from './constants.mjs';

const PLUGIN_ORIGIN_RE = /^plugin:\/\/[a-z0-9][a-z0-9._-]*-\d+\/?$/i;

export function isAuthorizedSidecarRequest(reqOrData = {}, rawCtx = {}) {
  const ctx = (rawCtx && (rawCtx.req || rawCtx.headers || rawCtx.query || rawCtx.origin !== undefined)) ? rawCtx : (getCurrentRequestContext?.() || rawCtx || {});
  const req = ctx?.req || (ctx?.headers ? ctx : reqOrData?.req || (reqOrData?.headers || reqOrData?.url ? reqOrData : null));
  const headers = req?.headers || ctx?.headers || reqOrData?.headers || null;
  const origin = headers?.origin ?? ctx?.origin ?? reqOrData?.origin;
  if (origin !== undefined && !isLoopbackOrigin(origin) && !PLUGIN_ORIGIN_RE.test(String(origin))) return false;
  const expectedToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';
  if (!expectedToken) return true;
  const rawHeaderTok = headers?.['x-sidecar-token'] ?? headers?.['X-Sidecar-Token'];
  const headerTok = Array.isArray(rawHeaderTok) ? rawHeaderTok[0] : (rawHeaderTok || '');
  let urlTok =
    ctx?.query?.token ??
    ctx?.query?.get?.('token') ??
    reqOrData?.query?.token ??
    reqOrData?.query?.get?.('token') ??
    reqOrData?.token ??
    '';
  if (!urlTok && req?.url) {
    try {
      urlTok = new URL(req.url, 'http://127.0.0.1').searchParams.get('token') || '';
    } catch {}
  }
  return verifySidecarToken(String(headerTok || urlTok || ''), expectedToken);
}

const BUILTIN_PATH_VARS = new Set([
  'PLUGIN_ROOT',
  'PLUGIN_DATA',
  'CLAUDE_PLUGIN_ROOT',
  'extensionPath',
  'workspaceFolder',
  'GEMINI_PROJECT_DIR',
  'CLAUDE_PROJECT_DIR',
  'HOME',
  'USERPROFILE',
]);
const MENDEL_FLAG_RE = /\$\{flag:[^}]+\}/g;
const PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;
const BARE_MCP_META_KEYS = new Set(['$schema', 'version', 'description']);
const PLUGIN_MANIFEST_RELS = [
  'plugin.json',
  join('.antigravity-plugin', 'plugin.json'),
  join('.gemini-plugin', 'plugin.json'),
];

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function hasDirectPluginManifest(dir) {
  return Boolean(dir && existsSync(dir) && PLUGIN_MANIFEST_RELS.some((rel) => existsSync(join(dir, rel))));
}

export function resolveEffectivePluginRoot(pluginDir) {
  if (!pluginDir || !existsSync(pluginDir)) return pluginDir || '';
  if (hasDirectPluginManifest(pluginDir)) return pluginDir;
  try {
    const subdirs = readdirSync(pluginDir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith('.') && (e.isDirectory() || e.isSymbolicLink()))
      .filter((e) => hasDirectPluginManifest(join(pluginDir, e.name)))
      .sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true, sensitivity: 'base' }));
    if (subdirs.length > 0) return join(pluginDir, subdirs[0].name);
  } catch {
    // Fall back to pluginDir when unreadable
  }
  return pluginDir;
}

export function hasPluginManifestOnDisk(pluginDir) {
  if (!pluginDir || !existsSync(pluginDir)) return false;
  return hasDirectPluginManifest(resolveEffectivePluginRoot(pluginDir));
}

const PATH_LOOKUP_TTL_MS = 15_000;
const pathLookupCache = new Map();
const HEALTH_CACHE_TTL_MS = 5_000;
let cachedGlobalHealth = { ts: 0, pluginsDir: '', result: null };
let pluginDiagnosticsCacheGen = 0;

export function getPluginDiagnosticsCacheGen() {
  return pluginDiagnosticsCacheGen;
}

export function invalidatePluginDiagnosticsCache() {
  pluginDiagnosticsCacheGen++;
  pathLookupCache.clear();
  cachedGlobalHealth = { ts: 0, pluginsDir: '', result: null };
}

export function checkCommandExists(command, env = process.env, pluginDir = '') {
  const raw = String(command || '').trim();
  if (!raw) return false;
  const tokenMatch = raw.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))/);
  const firstToken = tokenMatch ? (tokenMatch[1] ?? tokenMatch[2] ?? tokenMatch[3] ?? raw) : raw;
  const expanded = firstToken
    .replace(MENDEL_FLAG_RE, '')
    .replace(/\$\{(?:CLAUDE_PLUGIN_ROOT|PLUGIN_ROOT|extensionPath)\}/g, pluginDir || '.')
    .replace(/\$\{\/\}/g, '/');
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat', '.com'] : [''];
  if (expanded.includes('/') || expanded.includes('\\') || expanded.startsWith('.')) {
    const candidate = isAbsolute(expanded) ? expanded : resolve(pluginDir || '.', expanded);
    return exts.some((ext) => existsSync(candidate + ext));
  }
  if ((expanded === 'node' || expanded.toLowerCase() === 'node.exe') && existsSync(process.execPath)) return true;

  const rawPath = env?.PATH ?? env?.Path ?? process.env.PATH ?? process.env.Path ?? '';
  const cacheKey = `${rawPath}\0${expanded}`;
  const now = Date.now();
  const cached = pathLookupCache.get(cacheKey);
  if (cached && now - cached.ts < PATH_LOOKUP_TTL_MS) {
    return cached.exists;
  }
  const dirs = String(rawPath)
    .split(delimiter)
    .map((d) => d.trim())
    .filter(Boolean);
  let exists = false;
  for (const dir of dirs) {
    for (const ext of exts) {
      if (existsSync(join(dir, expanded + ext))) {
        exists = true;
        break;
      }
    }
    if (exists) break;
  }
  if (pathLookupCache.size >= 256) pathLookupCache.clear();
  pathLookupCache.set(cacheKey, { ts: now, exists });
  return exists;
}

function collectPlaceholders(node, out = new Set()) {
  if (typeof node === 'string') {
    const cleaned = node.replace(MENDEL_FLAG_RE, '');
    for (const match of cleaned.matchAll(PLACEHOLDER_RE)) {
      const name = match[1];
      const fallback = match[2];
      if (fallback !== undefined && fallback.trim() !== '') continue;
      if (name && !BUILTIN_PATH_VARS.has(name)) out.add(name);
    }
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectPlaceholders(item, out);
    return out;
  }
  if (isPlainObject(node)) {
    for (const val of Object.values(node)) collectPlaceholders(val, out);
  }
  return out;
}

function findMissingEnvVars(serverEntry, env = process.env) {
  const vars = collectPlaceholders(serverEntry);
  if (isPlainObject(serverEntry?.env)) {
    for (const [k, v] of Object.entries(serverEntry.env)) {
      if (typeof v === 'string' && v.trim() === '' && !BUILTIN_PATH_VARS.has(k)) {
        vars.add(k);
      }
    }
  }
  const missing = [];
  for (const name of vars) {
    const val = env?.[name];
    if (typeof val !== 'string' || val.trim() === '') {
      missing.push(name);
    }
  }
  return missing;
}

function extractMcpServers(pluginDir, env = process.env) {
  const servers = [];
  const seenKeys = new Set();
  for (const rel of ['mcp_config.json', '.mcp.json', 'mcp.json', ...PLUGIN_MANIFEST_RELS]) {
    const mcpPath = join(pluginDir, rel);
    if (!existsSync(mcpPath)) continue;
    const raw = readJsonSafe(mcpPath, null);
    if (!isPlainObject(raw)) continue;
    const isPluginManifest = rel.endsWith('plugin.json');
    if (isPluginManifest && !isPlainObject(raw.mcpServers)) continue;
    const hasWrapper = isPlainObject(raw.mcpServers);
    const map = hasWrapper ? raw.mcpServers : raw;
    for (const [key, entry] of Object.entries(map)) {
      if (!hasWrapper && BARE_MCP_META_KEYS.has(key)) continue;
      if (seenKeys.has(key) || !isPlainObject(entry)) continue;
      seenKeys.add(key);
      const isHttp = Boolean(
        (entry.serverUrl || entry.url || entry.httpUrl || entry.type === 'http' || entry.type === 'sse') &&
          !entry.command
      );
      const transport = isHttp ? 'http' : 'stdio';
      const commandExists = isHttp ? null : checkCommandExists(entry.command, env, pluginDir);
      const missingEnvVars = findMissingEnvVars(entry, env);
      servers.push({ key, transport, commandExists, missingEnvVars });
    }
  }
  return servers;
}

function collectEventBuckets(parsedHooks) {
  if (!isPlainObject(parsedHooks)) return [];
  const root = isPlainObject(parsedHooks.hooks) ? parsedHooks.hooks : parsedHooks;
  const buckets = [];
  for (const [key, val] of Object.entries(root)) {
    if (Array.isArray(val)) {
      buckets.push([key, val]);
    } else if (isPlainObject(val)) {
      for (const [ev, arr] of Object.entries(val)) {
        if (Array.isArray(arr)) buckets.push([ev, arr]);
      }
    }
  }
  return buckets;
}

function extractHooks(pluginDir) {
  const hooks = [];
  for (const rel of ['hooks.json', 'hooks/hooks.json', ...PLUGIN_MANIFEST_RELS]) {
    const hooksPath = join(pluginDir, rel);
    if (!existsSync(hooksPath)) continue;
    const raw = readJsonSafe(hooksPath, null);
    if (rel.endsWith('plugin.json') && !isPlainObject(raw?.hooks)) continue;
    const target = rel.endsWith('plugin.json') ? { hooks: raw.hooks } : raw;
    for (const [event, entries] of collectEventBuckets(target)) {
      for (const entry of entries) {
        if (!isPlainObject(entry)) continue;
        const matcher = typeof entry.matcher === 'string' ? entry.matcher : '*';
        if (Array.isArray(entry.hooks)) {
          for (const h of entry.hooks) {
            if (isPlainObject(h) && typeof h.command === 'string') {
              hooks.push({ event, matcher, command: h.command });
            }
          }
        } else if (typeof entry.command === 'string') {
          hooks.push({ event, matcher, command: entry.command });
        }
      }
    }
    if (hooks.length > 0) break;
  }
  return hooks;
}

export function readPluginManifestMeta(pluginDir) {
  if (!pluginDir || !existsSync(pluginDir)) return { displayName: '', version: '' };
  const effectiveDir = resolveEffectivePluginRoot(pluginDir);
  for (const rel of PLUGIN_MANIFEST_RELS) {
    const manifestPath = join(effectiveDir, rel);
    if (!existsSync(manifestPath)) continue;
    const raw = readJsonSafe(manifestPath, null);
    if (!isPlainObject(raw)) continue;
    const rawDisplay = typeof raw.displayName === 'string'
      ? raw.displayName
      : (typeof raw.display_name === 'string' ? raw.display_name : '');
    const displayName = rawDisplay.trim();
    const version = typeof raw.version === 'string' ? raw.version.trim().replace(/^v(?=\d)/i, '') : '';
    return { displayName, version };
  }
  return { displayName: '', version: '' };
}

export function inspectInstalledPluginHealth(pluginsDir = GLOBAL_PLUGINS_DIR, env = process.env) {
  if (!pluginsDir || !existsSync(pluginsDir)) return [];
  const isDefaultCall = pluginsDir === GLOBAL_PLUGINS_DIR && env === process.env;
  const now = Date.now();
  if (isDefaultCall && cachedGlobalHealth.result && cachedGlobalHealth.pluginsDir === pluginsDir && now - cachedGlobalHealth.ts < HEALTH_CACHE_TTL_MS) {
    return cachedGlobalHealth.result;
  }
  let entries = [];
  try {
    entries = readdirSync(pluginsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const results = [];
  const sorted = entries
    .filter((e) => !e.name.startsWith('.') && !isHangarPluginDir(e.name) && (e.isDirectory() || e.isSymbolicLink()))
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of sorted) {
    const pluginDir = join(pluginsDir, entry.name);
    if (!existsSync(pluginDir)) continue;
    const effectiveDir = resolveEffectivePluginRoot(pluginDir);
    const { displayName, version } = readPluginManifestMeta(effectiveDir);
    const mcpServers = extractMcpServers(effectiveDir, env);
    const hooks = extractHooks(effectiveDir);
    const healthy = mcpServers.every(
      (s) => (s.transport === 'http' || s.commandExists === true) && s.missingEnvVars.length === 0
    );
    results.push({
      id: entry.name,
      displayName,
      version,
      healthy,
      mcpServers,
      hooks,
    });
  }
  if (isDefaultCall) {
    cachedGlobalHealth = { ts: now, pluginsDir, result: results };
  }
  return results;
}
