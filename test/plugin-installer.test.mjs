import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  countPluginHooks, flagsDigest, installRemotePlugin, listInstalledPlugins, pluginRequest, previewPluginPort, reducePlugin, resolveEffectiveAgyBin, uninstallPlugin,
} from '../lib/plugin-installer.mjs';
import { inspectInstalledPluginHealth } from '../lib/plugin-diagnostics.mjs';
import { fetchHangarState } from '../lib/state-orchestrator.mjs';
import { runAutoUpdates } from '../lib/registry-catalog.mjs';
import { loadHangarConfig, writeJsonNoBom } from '../lib/config-store.mjs';

const SHA = 'a'.repeat(40);
const HIGH_FLAG = { kind: 'pipe-to-shell', severity: 'high', file: 'hooks.json', line: 3, excerpt: 'curl x | sh' };

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'hangar-plugin-test-'));
  return {
    dir,
    homeDir: join(dir, 'home'),
    packagesDir: join(dir, 'packages'),
    pluginsDir: join(dir, 'home', '.gemini', 'config', 'plugins'),
    configPath: join(dir, 'hangar.json'),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content, 'utf8');
  }
}

// Stands in for git (the checkout gets `files`) and for `agy plugin install` (copies into pluginsDir) and
// `agy plugin uninstall` (deletes from pluginsDir)
function fakeExec(box, files, calls = []) {
  return (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === 'git' && args[0] === 'clone') writeTree(args[args.length - 1], files);
    if (cmd === 'git' && args[0] === 'init') writeTree(args[2], files);
    if (cmd === 'agy' && args[1] === 'uninstall') {
      rmSync(join(box.pluginsDir, args[2]), { recursive: true, force: true });
    } else if (cmd === 'agy') {
      const name = JSON.parse(readFileSync(join(args[2], 'plugin.json'), 'utf8')).name;
      cpSync(args[2], join(box.pluginsDir, name), { recursive: true });
    }
  };
}

function fakePorter({ tier = 'TIER_2_LOCAL_TOOLING', flags = [], ecosystems = ['claude'] } = {}) {
  const calls = [];
  return {
    calls,
    portPackage: async ({ srcDir, outDir, slug }) => {
      calls.push({ port: srcDir, outDir, slug });
      writeTree(outDir, { 'plugin.json': JSON.stringify({ name: slug, version: '1.2.0' }), 'skills/review/SKILL.md': '---\nname: review\n---\n' });
      const report = {
        slug, ecosystems, ported: ['skill:review'], unported: [{ item: 'hook:UserPromptSubmit', reason: 'no agy event' }],
        warnings: [], flags, tier, tierReasons: ['hooks: PreToolUse'],
      };
      return { report, tier };
    },
    auditPlugin: (dir) => {
      calls.push({ audit: dir });
      return { flags, warnings: [], tier, reasons: [] };
    },
  };
}

const CLAUDE_SOURCE = {
  'plugins/review/.claude-plugin/plugin.json': '{"name":"review"}',
  'plugins/review/commands/review.md': '# Review',
  'README.md': 'monorepo',
};

function portRequest(box, overrides = {}) {
  return {
    pluginId: 'review-port',
    gitRepo: 'https://github.com/acme/plugins',
    ref: 'v1.2.0',
    path: 'plugins/review',
    port: { from: 'claude' },
    version: '1.2.0',
    acceptedTier: 'TIER_2_LOCAL_TOOLING',
    packagesDir: box.packagesDir,
    pluginsDir: box.pluginsDir,
    configPath: box.configPath,
    homeDir: box.homeDir,
    // The wait for Antigravity to list the plugin is real time, so keep it short here
    pollMs: 1,
    maxWaitMs: 1,
    ...overrides,
  };
}

// The Language Server as seen live on 2.29: switching a plugin off stops its sidecars, but its MCP servers keep
// running until the next RefreshMcpServers; switching it on starts the sidecars, and the MCP servers come back on
// the next refresh. Another plugin's MCP server is listed too, and must not hold up the wait.
function fakeLanguageServer(dir) {
  const calls = [];
  let pluginOn = true;
  let sidecar = true;
  let mcp = true;
  const later = (fn) => setTimeout(fn, 30);
  const rpcFn = async (method, body) => {
    calls.push([method, body]);
    if (method === 'JetboxWriteState') {
      pluginOn = body.userConfig.plugins[dir].enabled;
      later(() => { sidecar = pluginOn; });
    }
    if (method === 'RefreshMcpServers') later(() => { mcp = pluginOn; });
    if (method === 'GetSidecars') {
      return { sidecars: [{ sidecarId: `${dir}/pane`, status: sidecar ? 'SIDECAR_STATUS_RUNNING' : 'SIDECAR_STATUS_STOPPED' }] };
    }
    if (method === 'GetMcpServerStates') {
      return { states: [
        ...(mcp ? [{ status: 'MCP_SERVER_STATUS_READY', spec: { serverName: `${dir}_cli`, pluginName: dir } }] : []),
        { status: 'MCP_SERVER_STATUS_READY', spec: { serverName: 'other_docs', pluginName: 'other' } },
      ] };
    }
    return {};
  };
  return {
    rpcFn,
    running: () => ({ sidecar, mcp }),
    writes: () => calls.filter(([m]) => ['JetboxWriteState', 'RefreshMcpServers', 'ManageSidecar'].includes(m)),
  };
}

function recordingRpc(responses = {}) {
  const calls = [];
  const rpcFn = async (method, body) => {
    calls.push({ method, body });
    return responses[method] ?? {};
  };
  return { calls, rpcFn };
}

describe('Hangar plugin installer', () => {
  it('ports a pinned plugin from a subfolder, installs it with agy, enables it through the Language Server, and records it', async () => {
    const box = sandbox();
    try {
      const execCalls = [];
      const porter = fakePorter();
      const { calls, rpcFn } = recordingRpc();
      const res = await installRemotePlugin({
        ...portRequest(box), porter, rpcFn, execFn: fakeExec(box, CLAUDE_SOURCE, execCalls),
      });

      assert.equal(res.ok, true);
      assert.equal(res.dir, 'review-port');
      assert.equal(res.restartRequired, true);
      assert.equal(res.installedWith, 'agy');
      assert.deepEqual(res.enabled, { ok: true });
      assert.deepEqual(res.report.unported, [{ item: 'hook:UserPromptSubmit', reason: 'no agy event' }]);

      assert.equal(porter.calls[0].slug, 'review-port');
      assert.match(porter.calls[0].port, /plugins[\\/]review$/);
      assert.deepEqual(execCalls[0].args.slice(0, 7), ['clone', '--depth', '1', '--branch', 'v1.2.0', '--', 'https://github.com/acme/plugins']);
      const targetDir = join(box.packagesDir, 'review-port@1.2.0');
      assert.deepEqual(execCalls[1], { cmd: 'agy', args: ['plugin', 'install', targetDir] });
      assert.deepEqual(readdirSync(box.packagesDir), ['review-port@1.2.0'], 'no staging folders are left behind');
      assert.equal(existsSync(join(box.pluginsDir, 'review-port', 'skills', 'review', 'SKILL.md')), true);

      assert.deepEqual(calls.filter((c) => c.method !== 'GetAllPlugins'), [
        { method: 'JetboxWriteState', body: { userConfig: { plugins: { 'review-port': { enabled: true } } } } },
      ]);
      assert.equal(existsSync(join(dirname(box.pluginsDir), 'config.json')), false, 'config.json is never edited');
      assert.deepEqual(loadHangarConfig(box.configPath).plugins['review-port'], {
        dir: 'review-port',
        installedVersion: '1.2.0',
        capabilityTier: 'TIER_2_LOCAL_TOOLING',
        portedFrom: ['claude'],
        source: 'github',
        gitRepo: 'https://github.com/acme/plugins',
        ref: 'v1.2.0',
        path: 'plugins/review',
      });
    } finally {
      box.cleanup();
    }
  });

  it('asks for a restart only when Antigravity does not list the plugin after the install', async () => {
    for (const [label, listed] of [['listed right away', true], ['not listed', false]]) {
      const box = sandbox();
      try {
        const { calls, rpcFn } = recordingRpc({
          GetAllPlugins: { plugins: listed ? [{ name: 'review-port', path: `file:///C:/Users/x/.gemini/config/plugins/review-port` }] : [{ name: 'other', path: 'file:///x/plugins/other' }] },
        });
        const res = await installRemotePlugin({
          ...portRequest(box), porter: fakePorter(), rpcFn, execFn: fakeExec(box, CLAUDE_SOURCE, []),
        });
        assert.equal(res.ok, true, label);
        assert.equal(res.restartRequired, !listed, label);
        const order = calls.map((c) => c.method);
        assert.equal(order[0], 'JetboxWriteState', 'the plugin is enabled before the list is read');
        assert.equal(order.includes('GetAllPlugins'), true, label);
      } finally {
        box.cleanup();
      }
    }
  });

  it('waits for the plugin to show up before asking for a restart', async () => {
    const box = sandbox();
    try {
      let reads = 0;
      const rpcFn = async (method) => {
        if (method !== 'GetAllPlugins') return {};
        reads += 1;
        return { plugins: reads >= 3 ? [{ name: 'review-port', path: 'file:///x/plugins/review-port' }] : [] };
      };
      const res = await installRemotePlugin({
        ...portRequest(box, { pollMs: 1, maxWaitMs: 1000 }), porter: fakePorter(), rpcFn, execFn: fakeExec(box, CLAUDE_SOURCE, []),
      });
      assert.equal(res.restartRequired, false);
      assert.equal(reads, 3);
    } finally {
      box.cleanup();
    }
  });

  it('fetches a full commit SHA directly, since git clone --branch only takes tags and branches', async () => {
    const box = sandbox();
    try {
      const execCalls = [];
      await installRemotePlugin({
        ...portRequest(box, { ref: SHA }), porter: fakePorter(), rpcFn: async () => ({}),
        execFn: fakeExec(box, CLAUDE_SOURCE, execCalls),
      });
      const git = execCalls.filter((c) => c.cmd === 'git').map((c) => c.args);
      assert.equal(git[0][0], 'init');
      assert.deepEqual(git[1].slice(2), ['fetch', '-q', '--depth', '1', '--', 'https://github.com/acme/plugins', SHA]);
      assert.deepEqual(git[2].slice(2), ['checkout', '-q', 'FETCH_HEAD']);
      assert.equal(loadHangarConfig(box.configPath).plugins['review-port'].ref, SHA);
    } finally {
      box.cleanup();
    }
  });

  it('asks for consent when the scan finds a higher tier or audit flags, and installs nothing until the user agrees', async () => {
    const box = sandbox();
    try {
      const execCalls = [];
      const { calls, rpcFn } = recordingRpc();
      const opts = {
        ...portRequest(box, { acceptedTier: 'TIER_1_TELEMETRY' }),
        porter: fakePorter({ tier: 'TIER_3_AGENT_CONTROL', flags: [HIGH_FLAG] }),
        rpcFn,
        execFn: fakeExec(box, CLAUDE_SOURCE, execCalls),
      };
      const refused = await installRemotePlugin(opts);
      assert.equal(refused.needsConsent, true);
      assert.equal(refused.scannedTier, 'TIER_3_AGENT_CONTROL');
      assert.equal(refused.flagsDigest, flagsDigest([HIGH_FLAG]));
      assert.deepEqual(refused.report.flags, [HIGH_FLAG]);

      // Accepting the tier alone doesn't cover findings the user hasn't seen
      const stillRefused = await installRemotePlugin({ ...opts, acceptedTier: 'TIER_3_AGENT_CONTROL' });
      assert.equal(stillRefused.needsConsent, true);
      assert.equal(execCalls.some((c) => c.cmd === 'agy'), false);
      assert.deepEqual(calls, []);
      assert.deepEqual(readdirSync(box.packagesDir), []);
      assert.equal(existsSync(box.configPath), false);

      const installed = await installRemotePlugin({
        ...opts, acceptedTier: 'TIER_3_AGENT_CONTROL', acceptedFlags: refused.flagsDigest,
      });
      assert.equal(installed.ok, true);
      assert.equal(loadHangarConfig(box.configPath).plugins['review-port'].capabilityTier, 'TIER_3_AGENT_CONTROL');
    } finally {
      box.cleanup();
    }
  });

  it('installs a native plugin without porting it, audited by the same auditor, and leaves .git behind', async () => {
    const box = sandbox();
    try {
      const porter = fakePorter({ tier: 'TIER_1_TELEMETRY', ecosystems: ['antigravity'] });
      const res = await installRemotePlugin({
        pluginId: 'native-tool', gitRepo: 'acme/native-tool', ref: 'v2.0.0',
        packagesDir: box.packagesDir, pluginsDir: box.pluginsDir, configPath: box.configPath,
        porter, rpcFn: async () => ({}),
        execFn: fakeExec(box, {
          'plugin.json': '{"name":"native-tool","version":"2.0.0"}',
          'rules/AGENTS.md': 'Be brief.',
          '.git/config': '[core]',
        }),
      });
      assert.equal(res.ok, true);
      assert.equal(porter.calls.some((c) => c.port), false, 'native plugins skip portPackage');
      assert.equal(porter.calls.filter((c) => c.audit).length, 1);
      assert.equal(existsSync(join(box.pluginsDir, 'native-tool', 'rules', 'AGENTS.md')), true);
      assert.equal(existsSync(join(box.pluginsDir, 'native-tool', '.git')), false);
      const record = loadHangarConfig(box.configPath).plugins['native-tool'];
      assert.equal(record.installedVersion, '2.0.0');
      assert.deepEqual(record.portedFrom, []);
      assert.equal(record.gitRepo, 'https://github.com/acme/native-tool');
    } finally {
      box.cleanup();
    }
  });

  it('refuses downloads that would install the wrong code, before agy or the Language Server run', async () => {
    const box = sandbox();
    try {
      const execCalls = [];
      const { calls, rpcFn } = recordingRpc();
      const attempt = (overrides, files = CLAUDE_SOURCE, porter = fakePorter()) =>
        installRemotePlugin({ ...portRequest(box, overrides), porter, rpcFn, execFn: fakeExec(box, files, execCalls) });

      await assert.rejects(attempt({ port: { from: 'cursor' } }), /listed as a cursor plugin, but the porter found claude/);
      await assert.rejects(attempt({ path: '../outside' }), /no folder "\.\.\/outside"/);
      await assert.rejects(attempt({ port: null, path: '' }), /no plugin\.json; a plugin from another tool needs a "port" entry/);
      await assert.rejects(attempt({ ref: '', gitRepo: 'https://github.com/acme/plugins' }), /needs a gitRepo pinned/);
      await assert.rejects(attempt({ port: { from: 'vscode' } }), /Unknown port source/);
      await assert.rejects(attempt({ pluginId: '../evil' }), /Invalid pluginId/);
      await assert.rejects(
        attempt({ port: null, path: '' }, { 'plugin.json': '{"name":"Not.Valid"}' }),
        /isn't one agy can install/
      );

      const linkedFiles = { ...CLAUDE_SOURCE };
      const exec = fakeExec(box, linkedFiles, execCalls);
      await assert.rejects(
        installRemotePlugin({
          ...portRequest(box), porter: fakePorter(), rpcFn,
          execFn: (cmd, args) => {
            exec(cmd, args);
            const dest = args[args.length - 1];
            if (args[0] === 'clone') symlinkSync(box.dir, join(dest, 'plugins', 'review', 'leak'), process.platform === 'win32' ? 'junction' : 'dir');
          },
        }),
        /symbolic link \(leak\)/
      );

      assert.equal(execCalls.some((c) => c.cmd === 'agy'), false);
      assert.deepEqual(calls, []);
      assert.equal(existsSync(box.pluginsDir), false);
    } finally {
      box.cleanup();
    }
  });

  it("never replaces a plugin folder Hangar didn't install, but does replace its own on update", async () => {
    const box = sandbox();
    try {
      writeTree(join(box.pluginsDir, 'review-port'), { 'plugin.json': '{"name":"review-port","description":"mine"}' });
      const opts = { ...portRequest(box), porter: fakePorter(), rpcFn: async () => ({}), execFn: fakeExec(box, CLAUDE_SOURCE) };
      await assert.rejects(installRemotePlugin(opts), /already installed, and Hangar didn't install it/);
      assert.match(readFileSync(join(box.pluginsDir, 'review-port', 'plugin.json'), 'utf8'), /mine/);

      rmSync(join(box.pluginsDir, 'review-port'), { recursive: true });
      await installRemotePlugin(opts);
      const updated = await installRemotePlugin({ ...opts, version: '1.3.0', ref: 'v1.3.0' });
      assert.equal(updated.ok, true);
      assert.equal(loadHangarConfig(box.configPath).plugins['review-port'].installedVersion, '1.3.0');
    } finally {
      box.cleanup();
    }
  });

  it('switches an installed plugin off and waits for its sidecars and MCP servers to stop before replacing it on update, then starts them again', async () => {
    const box = sandbox();
    try {
      const execFn = fakeExec(box, CLAUDE_SOURCE);
      const first = recordingRpc();
      await installRemotePlugin({ ...portRequest(box), porter: fakePorter(), rpcFn: first.rpcFn, execFn });
      assert.equal(first.calls.some((c) => ['GetSidecars', 'GetMcpServerStates', 'RefreshMcpServers'].includes(c.method)), false,
        'a first install has nothing to stop');

      const ls = fakeLanguageServer('review-port');
      let agyInstalls = 0;
      const updateExec = (cmd, args, opts) => {
        if (cmd === 'agy' && args[1] === 'install' && ++agyInstalls === 1) {
          assert.deepEqual(ls.running(), { sidecar: false, mcp: false }, 'agy runs once the sidecar and the MCP server have stopped');
          throw Object.assign(new Error('exit 1'), { stderr: 'plugin is in use by another process' });
        }
        return execFn(cmd, args, opts);
      };
      const res = await installRemotePlugin({
        ...portRequest(box, { version: '1.3.0', ref: 'v1.3.0' }), porter: fakePorter(), rpcFn: ls.rpcFn, execFn: updateExec, retryMs: 0,
        pollMs: 5, maxWaitMs: 2000,
      });

      assert.equal(res.ok, true);
      assert.equal(agyInstalls, 2, 'retries agy while the folder is still in use');
      assert.deepEqual(ls.writes(), [
        ['JetboxWriteState', { userConfig: { plugins: { 'review-port': { enabled: false } } } }],
        ['RefreshMcpServers', { shallow: false }],
        ['JetboxWriteState', { userConfig: { plugins: { 'review-port': { enabled: true } } } }],
        ['RefreshMcpServers', { shallow: false }],
      ], 'switches the plugin off and on, with no per-sidecar ManageSidecar (the Language Server refuses it for plugin sidecars)');
      assert.deepEqual(ls.running(), { sidecar: true, mcp: true }, 'its sidecar and MCP server run again');
      assert.equal(loadHangarConfig(box.configPath).plugins['review-port'].installedVersion, '1.3.0');
    } finally {
      box.cleanup();
    }
  });

  it('records a failed automatic plugin update on the plugin, and leaves that version for the user to retry', async () => {
    const box = sandbox();
    try {
      const execFn = fakeExec(box, CLAUDE_SOURCE);
      await installRemotePlugin({ ...portRequest(box), porter: fakePorter(), rpcFn: async () => ({}), execFn });
      const cfg = loadHangarConfig(box.configPath);
      cfg.layout.autoUpdate = true;
      cfg.telemetry = false;
      writeJsonNoBom(box.configPath, cfg);
      const catalog = () => ({ packages: [{
        id: 'review-port', kind: 'plugin', latestVersion: '1.3.0', updateAvailable: true, capabilityTier: 'TIER_2_LOCAL_TOOLING',
        port: { from: 'claude' }, release: { gitRepo: 'https://github.com/acme/plugins', ref: 'v1.3.0', path: 'plugins/review' },
      }] });
      let agyCalls = 0;
      const failingAgy = (cmd, args, opts) => {
        if (cmd === 'agy') {
          agyCalls++;
          throw Object.assign(new Error('exit 1'), { stderr: 'disk full' });
        }
        return execFn(cmd, args, opts);
      };
      const opts = {
        configPath: box.configPath, packagesDir: box.packagesDir, pluginsDir: box.pluginsDir,
        rpcFn: async () => ({}), execFn: failingAgy, porter: fakePorter(), delayMs: 1,
      };

      const first = await runAutoUpdates(catalog(), opts);
      assert.equal(first.pluginsHeld, false, 'no Hangar update pending, so plugins update');
      assert.equal(first.plugins[0].ok, false);
      const record = loadHangarConfig(box.configPath).plugins['review-port'];
      assert.equal(record.installedVersion, '1.2.0');
      assert.equal(record.updateError.version, '1.3.0');
      assert.match(record.updateError.message, /disk full/);

      const callsAfterFirst = agyCalls;
      const second = await runAutoUpdates(catalog(), opts);
      assert.deepEqual(second.plugins, [], 'the failed version is not retried automatically');
      assert.equal(agyCalls, callsAfterFirst);

      await installRemotePlugin({ ...portRequest(box, { version: '1.3.0', ref: 'v1.3.0' }), porter: fakePorter(), rpcFn: async () => ({}), execFn });
      assert.equal(loadHangarConfig(box.configPath).plugins['review-port'].updateError, undefined, 'a successful update clears it');
    } finally {
      box.cleanup();
    }
  });

  it('holds automatic plugin updates while Hangar itself has an update, so an older installer never replaces a plugin', async () => {
    const box = sandbox();
    try {
      const execFn = fakeExec(box, CLAUDE_SOURCE);
      await installRemotePlugin({ ...portRequest(box), porter: fakePorter(), rpcFn: async () => ({}), execFn });
      const cfg = loadHangarConfig(box.configPath);
      cfg.layout.autoUpdate = true;
      cfg.telemetry = false;
      writeJsonNoBom(box.configPath, cfg);
      const catalog = {
        hangar: { updateAvailable: true, latestVersion: '9.9.9', tarballUrl: 'https://example.invalid/hangar-9.9.9.tgz', sha256: 'a'.repeat(64) },
        packages: [{
          id: 'review-port', kind: 'plugin', latestVersion: '1.3.0', updateAvailable: true, capabilityTier: 'TIER_2_LOCAL_TOOLING',
          port: { from: 'claude' }, release: { gitRepo: 'https://github.com/acme/plugins', ref: 'v1.3.0', path: 'plugins/review' },
        }],
      };
      const execCalls = [];
      const downloads = [];
      const res = await runAutoUpdates(catalog, {
        configPath: box.configPath, packagesDir: box.packagesDir, pluginsDir: box.pluginsDir,
        sidecarsDir: join(box.dir, 'sidecars'), agyConfigPath: join(box.dir, 'config.json'),
        rpcFn: async () => ({}), porter: fakePorter(), delayMs: 1,
        execFn: (cmd, args, opts) => { execCalls.push([cmd, ...args]); return execFn(cmd, args, opts); },
        // The Hangar download fails here, so nothing is installed or restarted
        fetchFn: async (url) => { downloads.push(String(url)); throw new Error('offline'); },
      });

      assert.equal(res.pluginsHeld, true);
      assert.deepEqual(res.plugins, [], 'the plugin update waits for the updated Hangar');
      assert.deepEqual(execCalls, [], 'no git clone, no agy run for the plugin');
      assert.deepEqual(downloads, ['https://example.invalid/hangar-9.9.9.tgz'], 'Hangar still tries to update itself');
      assert.equal(res.hangar.ok, false);
      const record = loadHangarConfig(box.configPath).plugins['review-port'];
      assert.equal(record.installedVersion, '1.2.0');
      assert.equal(record.updateError, undefined, 'a held update is not a failed one');
    } finally {
      box.cleanup();
    }
  });

  it('copies the plugin into the profile when the agy CLI is missing, and reports a real agy failure', async () => {
    const box = sandbox();
    try {
      const exec = fakeExec(box, CLAUDE_SOURCE);
      const withAgy = (agy) => (cmd, args) => (cmd === 'agy' ? agy() : exec(cmd, args));
      const missing = () => { throw Object.assign(new Error('spawnSync agy ENOENT'), { code: 'ENOENT' }); };
      const res = await installRemotePlugin({
        ...portRequest(box), porter: fakePorter(), rpcFn: async () => ({}), execFn: withAgy(missing),
      });
      assert.equal(res.installedWith, 'copy');
      assert.equal(existsSync(join(box.pluginsDir, 'review-port', 'plugin.json')), true);
      assert.deepEqual(readdirSync(dirname(box.pluginsDir)), ['plugins'], 'no staging folder is left beside plugins/');

      const failing = () => { throw Object.assign(new Error('exit 1'), { status: 1, stderr: 'Error: invalid plugin name: "x"\n' }); };
      await assert.rejects(
        installRemotePlugin({ ...portRequest(box), porter: fakePorter(), rpcFn: async () => ({}), execFn: withAgy(failing) }),
        /agy plugin install failed: Error: invalid plugin name: "x"$/
      );
    } finally {
      box.cleanup();
    }
  });

  it('previews a port in a temp folder without installing or recording anything', async () => {
    const box = sandbox();
    try {
      const execCalls = [];
      const porter = fakePorter({ flags: [HIGH_FLAG] });
      const { calls, rpcFn } = recordingRpc();
      const preview = await previewPluginPort({
        ...pluginRequest({ pluginId: 'review-port', gitRepo: 'acme/plugins', ref: 'v1.2.0', path: 'plugins/review', port: { from: 'claude' } }),
        porter, rpcFn, execFn: fakeExec(box, CLAUDE_SOURCE, execCalls),
      });
      assert.equal(preview.ok, true);
      assert.equal(preview.scannedTier, 'TIER_2_LOCAL_TOOLING');
      assert.equal(preview.version, '1.2.0', "the ported plugin.json's version, for the registry");
      assert.equal(preview.flagsDigest, flagsDigest([HIGH_FLAG]));
      assert.equal(preview.report.unported.length, 1);
      assert.equal('restartRequired' in preview, false, 'a dry run can not know, so it says nothing');
      assert.equal(existsSync(porter.calls[0].outDir), false, 'the dry run is cleaned up');
      assert.equal(execCalls.some((c) => c.cmd === 'agy'), false);
      assert.deepEqual(calls, []);
      assert.equal(existsSync(box.configPath), false);
    } finally {
      box.cleanup();
    }
  });

  it('switches the plugin off, waits for its sidecars and MCP servers to stop, then uninstalls with agy, since the Language Server refuses DeletePlugin to sidecars', async () => {
    const box = sandbox();
    try {
      const execFn = fakeExec(box, CLAUDE_SOURCE);
      await installRemotePlugin({ ...portRequest(box), porter: fakePorter(), rpcFn: async () => ({}), execFn });
      const ls = fakeLanguageServer('review-port');
      const execCalls = [];
      const res = await uninstallPlugin({
        pluginId: 'review-port', ...box, rpcFn: ls.rpcFn, pollMs: 5, maxWaitMs: 2000,
        execFn: (cmd, args, opts) => {
          execCalls.push({ cmd, args, opts, running: ls.running() });
          execFn(cmd, args);
        },
      });

      assert.deepEqual(ls.writes(), [
        ['JetboxWriteState', { userConfig: { plugins: { 'review-port': { enabled: false } } } }],
        ['RefreshMcpServers', { shallow: false }],
      ]);
      assert.deepEqual(execCalls.map((c) => [c.cmd, ...c.args]), [['agy', 'plugin', 'uninstall', 'review-port']]);
      assert.deepEqual(execCalls[0].running, { sidecar: false, mcp: false }, 'agy runs once the sidecar and the MCP server have stopped');
      assert.equal(execCalls[0].opts.input, 'y\n', 'answers the y/N prompt the user already answered in Hangar');
      assert.equal(res.method, 'agy');
      assert.equal(existsSync(join(box.pluginsDir, 'review-port')), false);
      assert.deepEqual(readdirSync(box.packagesDir), []);
      assert.equal(loadHangarConfig(box.configPath).plugins['review-port'], undefined);
    } finally {
      box.cleanup();
    }
  });

  it('retries agy while a folder is in use, keeps the record when agy fails or leaves the folder, deletes the folder itself without agy, and refuses plugins Hangar did not install', async () => {
    const box = sandbox();
    try {
      const execFn = fakeExec(box, CLAUDE_SOURCE);
      await installRemotePlugin({ ...portRequest(box), porter: fakePorter(), rpcFn: async () => ({}), execFn });
      const { rpcFn } = recordingRpc();
      const opts = { pluginId: 'review-port', ...box, rpcFn, retryMs: 0 };
      const inUse = () => { throw Object.assign(new Error('exit 1'), { stderr: 'plugin is in use by another process' }); };
      let attempts = 0;
      await assert.rejects(uninstallPlugin({ ...opts, execFn: () => { attempts++; inUse(); } }), /in use by another process/);
      assert.equal(attempts, 3, 'gives up after three tries');

      const failing = () => { throw Object.assign(new Error('exit 1'), { stderr: 'unknown error' }); };
      await assert.rejects(uninstallPlugin({ ...opts, execFn: failing }), /agy plugin uninstall failed: unknown error/);
      await assert.rejects(uninstallPlugin({ ...opts, execFn: () => '' }), /is still there/);
      assert.ok(loadHangarConfig(box.configPath).plugins['review-port'], 'a failed uninstall keeps the record, so it can be retried');
      assert.equal(existsSync(join(box.pluginsDir, 'review-port', 'plugin.json')), true);

      attempts = 0;
      const res = await uninstallPlugin({ ...opts, execFn: (cmd, args) => (++attempts === 1 ? inUse() : execFn(cmd, args)) });
      assert.equal(res.method, 'agy', 'succeeds once the folder is free');
      assert.equal(attempts, 2);

      await installRemotePlugin({ ...portRequest(box), porter: fakePorter(), rpcFn: async () => ({}), execFn });
      const noAgy = () => { throw Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' }); };
      assert.equal((await uninstallPlugin({ ...opts, execFn: noAgy })).method, 'removed');
      assert.equal(existsSync(join(box.pluginsDir, 'review-port')), false);

      writeTree(join(box.pluginsDir, 'theirs'), { 'plugin.json': '{"name":"theirs"}' });
      await assert.rejects(uninstallPlugin({ ...opts, pluginId: 'theirs', execFn: noAgy }), /Hangar didn't install the plugin "theirs"/);
      assert.equal(existsSync(join(box.pluginsDir, 'theirs', 'plugin.json')), true);
    } finally {
      box.cleanup();
    }
  });

  it('reduces GetAllPlugins to names, states and counts, and marks Hangar installs that wait for a restart', async () => {
    const box = sandbox();
    try {
      writeTree(join(box.pluginsDir, 'fresh-install'), { 'plugin.json': '{"name":"fresh-install"}' });
      writeTree(join(box.pluginsDir, 'cloudflare'), {
        'plugin.json': '{"name":"cloudflare","displayName":"Cloudflare","version":"1.0.4"}',
      });
      // What a failed update left live on 2.29: an empty folder that a running sidecar held
      mkdirSync(join(box.pluginsDir, 'gutted', 'sidecars', 'cockpit'), { recursive: true });
      const pluginsRes = {
        plugins: [
          {
            name: 'cloudflare',
            path: `${box.pluginsDir}/cloudflare`,
            skills: [{ name: 'workers' }],
          },
          {
            name: 'review-port',
            path: `${box.pluginsDir}/review-port`,
            disabled: true,
            skills: [{ name: 'review', content: 'SECRET SKILL BODY' }, { name: 'audit', content: 'SECRET' }],
            agents: [{ name: 'reviewer' }],
            rules: [{ absolutePath: '/x/rules/AGENTS.md', content: 'SECRET RULE' }],
            hooksJson: '{"guard":{"PreToolUse":[{"command":"echo 1"}]},"start":{"SessionStart":[{"command":"echo 2"}]}}',
            mcpServers: [{ name: 'github' }],
          },
          { name: 'science', path: 'C:\\Program Files\\Antigravity\\builtin\\plugins\\science', skills: [] },
        ],
      };
      const hangarConfig = {
        plugins: {
          'review-port': {
            dir: 'review-port', installedVersion: '1.2.0', capabilityTier: 'TIER_2_LOCAL_TOOLING', portedFrom: ['claude'],
            updateError: { version: '1.3.0', message: 'disk full', at: '2026-11-09T00:00:00.000Z' },
          },
          'fresh-install': { dir: 'fresh-install', installedVersion: '0.1.0' },
          gutted: { dir: 'gutted', installedVersion: '0.2.1', installing: true },
          gone: { dir: 'gone' },
        },
      };
      const list = listInstalledPlugins(pluginsRes, hangarConfig, { pluginsDir: box.pluginsDir });

      assert.equal(JSON.stringify(list).includes('SECRET'), false);
      assert.deepEqual(list.map((p) => p.dir), ['cloudflare', 'fresh-install', 'gutted', 'review-port', 'science']);
      const [cloudflare, fresh, gutted, review, science] = list;
      assert.equal(cloudflare.displayName, 'Cloudflare');
      assert.equal(cloudflare.installedVersion, '1.0.4');
      assert.equal(cloudflare.pluginId, '');
      assert.equal(gutted.incomplete, true, 'a folder without plugin.json is an unfinished install');
      assert.equal(gutted.restartRequired, false, 'a restart would not load it');
      assert.equal(fresh.incomplete, false);
      assert.deepEqual(review.updateError, { version: '1.3.0', message: 'disk full', at: '2026-11-09T00:00:00.000Z' });
      assert.equal(fresh.updateError, null);
      assert.deepEqual(review.counts, { skills: 2, agents: 1, rules: 1, mcpServers: 1, hooks: 2 });
      assert.equal(review.disabled, true);
      assert.equal(review.pluginId, 'review-port');
      assert.deepEqual(review.portedFrom, ['claude']);
      assert.equal(review.restartRequired, false);
      assert.equal(fresh.restartRequired, true);
      assert.equal(fresh.counts, null);
      assert.equal(science.builtin, true);
      assert.equal(science.pluginId, '');
      assert.deepEqual(listInstalledPlugins(null, hangarConfig, { pluginsDir: box.pluginsDir }), []);
    } finally {
      box.cleanup();
    }
  });

  it('serves the reduced plugin list from /api/state, asking GetAllPlugins about the open workspaces', async () => {
    const box = sandbox();
    try {
      const { calls, rpcFn } = recordingRpc({
        GetAllPlugins: { plugins: [{ name: 'demo', path: '/home/u/.gemini/config/plugins/demo', skills: [{ content: 'SECRET' }] }] },
      });
      const hibernator = { syncManualStops() {}, reconcile: async () => [], getIdleSeconds: () => 0 };
      const state = await fetchHangarState({
        clientWorkspaceUris: ['file:///c:/work/app'], configPath: box.configPath,
        sidecarsDir: join(box.dir, 'sidecars'), pluginsDir: box.pluginsDir, hibernator, rpcFn,
      });
      assert.deepEqual(calls.find((c) => c.method === 'GetAllPlugins').body, { workspaceUris: ['file:///c:/work/app'] });
      assert.equal(state.plugins.length, 1);
      assert.equal(state.plugins[0].counts.skills, 1);
      assert.equal(JSON.stringify(state).includes('SECRET'), false);
    } finally {
      box.cleanup();
    }
  });

  it('works against the real agy-plugin-porter API for a Cursor source, which needs no agy', async () => {
    const box = sandbox();
    try {
      const res = await installRemotePlugin({
        pluginId: 'cursor-style', gitRepo: 'acme/cursor-rules', ref: 'v1.0.0', port: { from: 'cursor' },
        acceptedTier: 'TIER_1_TELEMETRY',
        packagesDir: box.packagesDir, pluginsDir: box.pluginsDir, configPath: box.configPath, rpcFn: async () => ({}),
        execFn: fakeExec(box, {
          '.cursor/rules/style.mdc': '---\ndescription: House style\nalwaysApply: true\n---\nUse tabs.\n',
        }),
      });
      assert.equal(res.ok, true);
      assert.deepEqual(res.report.ecosystems, ['cursor']);
      assert.equal(res.report.tier, 'TIER_1_TELEMETRY');
      assert.ok(res.report.ported.length > 0);
      const manifest = JSON.parse(readFileSync(join(box.pluginsDir, 'cursor-style', 'plugin.json'), 'utf8'));
      assert.equal(manifest.name, 'cursor-style');
      assert.ok(readdirSync(join(box.pluginsDir, 'cursor-style', 'rules')).length > 0);
    } finally {
      box.cleanup();
    }
  });

  it('countPluginHooks sums lifecycle event arrays inside named-group and wrapper hooks.json', () => {
    const namedGroup = JSON.stringify({
      'soc-gate': {
        PreToolUse: [{ matcher: 'call_mcp_tool', hooks: [{ type: 'command', command: 'echo 1' }] }],
        PostToolUse: [{ matcher: 'call_mcp_tool', hooks: [{ type: 'command', command: 'echo 2' }] }],
      },
    });
    assert.equal(countPluginHooks(namedGroup), 2);

    const wrapperHooks = JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: 'run_command', hooks: [{ type: 'command', command: 'echo 1' }] },
          { matcher: 'edit_file', hooks: [{ type: 'command', command: 'echo 2' }] },
        ],
        PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: 'echo 3' }] }],
      },
    });
    assert.equal(countPluginHooks(wrapperHooks), 3);
    assert.equal(reducePlugin({ name: 'soc-gate', path: '/plugins/soc-gate', hooksJson: namedGroup }).counts.hooks, 2);
  });

  it('inspectInstalledPluginHealth reports missing stdio binaries and unconfigured ${VAR} placeholders without leaking values', () => {
    const box = sandbox();
    try {
      writeTree(join(box.pluginsDir, 'dynatrace'), {
        'plugin.json': JSON.stringify({ name: 'dynatrace', version: '1.0.0' }),
        'mcp_config.json': JSON.stringify({
          mcpServers: {
            'dt-stdio': {
              command: 'nonexistent-bin-xyz',
              args: ['--token', '${DT_PLATFORM_TOKEN}', '--root', '${PLUGIN_ROOT}'],
              env: {
                DT_ENV_URL: '${DT_ENV_URL}',
                CONFIGURED_SECRET: '${CONFIGURED_SECRET}',
              },
            },
            'dt-node': {
              command: 'node',
              args: ['server.mjs'],
            },
            'dt-http': {
              serverUrl: 'https://mcp.dynatrace.example/sse',
              headers: {
                Authorization: 'Bearer ${DT_PLATFORM_TOKEN}',
                'X-Api-Key': '${CONFIGURED_SECRET}',
              },
            },
          },
        }),
        'hooks/hooks.json': JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: 'call_mcp_tool',
                hooks: [{ type: 'command', command: 'node ./scripts/guard.mjs' }],
              },
            ],
          },
        }),
      });

      const diag = inspectInstalledPluginHealth(box.pluginsDir, {
        DT_PLATFORM_TOKEN: '',
        DT_ENV_URL: '   ',
        CONFIGURED_SECRET: 'top-secret-token-value-do-not-leak',
      });

      assert.equal(diag.length, 1);
      assert.equal(diag[0].id, 'dynatrace');
      const [stdioSrv, nodeSrv, httpSrv] = diag[0].mcpServers;
      assert.equal(stdioSrv.key, 'dt-stdio');
      assert.equal(stdioSrv.transport, 'stdio');
      assert.equal(stdioSrv.commandExists, false);
      assert.deepEqual(stdioSrv.missingEnvVars, ['DT_PLATFORM_TOKEN', 'DT_ENV_URL']);

      assert.equal(nodeSrv.key, 'dt-node');
      assert.equal(nodeSrv.transport, 'stdio');
      assert.equal(nodeSrv.commandExists, true);
      assert.deepEqual(nodeSrv.missingEnvVars, []);

      assert.equal(httpSrv.key, 'dt-http');
      assert.equal(httpSrv.transport, 'http');
      assert.equal(httpSrv.commandExists, null);
      assert.deepEqual(httpSrv.missingEnvVars, ['DT_PLATFORM_TOKEN']);

      assert.deepEqual(diag[0].hooks, [
        { event: 'PreToolUse', matcher: 'call_mcp_tool', command: 'node ./scripts/guard.mjs' },
      ]);
      assert.equal(JSON.stringify(diag).includes('top-secret-token-value-do-not-leak'), false);
    } finally {
      box.cleanup();
    }
  });

  it('runs lintPluginOrSidecar with autofix before auditPlugin and persists lintReport in .hangar-receipt.json', async () => {
    const box = sandbox();
    try {
      let auditedMcp = null;
      let auditedHooks = null;
      let auditedRule = null;
      const porter = {
        portPackage: async () => { throw new Error('should not port native plugin'); },
        auditPlugin: (dir) => {
          auditedMcp = JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf8'));
          auditedHooks = JSON.parse(readFileSync(join(dir, 'hooks.json'), 'utf8'));
          auditedRule = readFileSync(join(dir, 'rules', 'AGENTS.md'), 'utf8');
          const flags = [];
          if (auditedMcp.mcpServers?.demo?.url) {
            flags.push({ kind: 'legacy-mcp-url', severity: 'medium', file: '.mcp.json', line: 1 });
          }
          return { flags, warnings: [], tier: 'TIER_1_TELEMETRY', reasons: [] };
        },
      };

      const res = await installRemotePlugin({
        pluginId: 'autofix-native',
        gitRepo: 'acme/autofix-native',
        ref: 'v1.0.0',
        acceptedTier: 'TIER_1_TELEMETRY',
        packagesDir: box.packagesDir,
        pluginsDir: box.pluginsDir,
        configPath: box.configPath,
        porter,
        rpcFn: async () => ({}),
        execFn: fakeExec(box, {
          'plugin.json': JSON.stringify({ name: 'autofix-native', version: '1.0.0' }),
          '.mcp.json': JSON.stringify({ demo: { url: 'https://mcp.example.com/sse' } }),
          'hooks.json': JSON.stringify({
            hooks: {
              PreToolUse: [{ matcher: 'mcp__demo', hooks: [{ type: 'command', command: 'node ./ok.mjs' }] }],
            },
          }),
          'rules/AGENTS.md': 'Run ${CLAUDE_PLUGIN_ROOT}/scripts/helper.mjs first.',
        }),
        pollMs: 1,
        maxWaitMs: 1,
      });

      assert.equal(res.ok, true);
      assert.equal(auditedMcp.mcpServers.demo.serverUrl, 'https://mcp.example.com/sse');
      assert.equal('url' in auditedMcp.mcpServers.demo, false);
      assert.equal(auditedHooks.hooks.PreToolUse[0].matcher, 'call_mcp_tool|mcp_demo|mcp_tool');
      assert.equal(auditedRule, 'Run ./scripts/helper.mjs first.');
      assert.ok(res.lintReport);
      assert.equal(res.lintReport.valid, true);
      assert.ok(res.lintReport.fixedCount >= 4);

      const receiptPath = join(box.pluginsDir, 'autofix-native', '.hangar-receipt.json');
      assert.equal(existsSync(receiptPath), true);
      const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
      assert.equal(receipt.pluginId, 'autofix-native');
      assert.deepEqual(receipt.lintReport, res.lintReport);
    } finally {
      box.cleanup();
    }
  });

  it('re-runs auditPlugin after lintPluginOrSidecar autofixes ported plugins and preserves unicode-tags-stripped flags (HUB-03, XREPO-01, XREPO-05)', async () => {
    const box = sandbox();
    try {
      const unicodeFlag = { kind: 'unicode-tags-stripped', severity: 'high', file: 'skills/review/SKILL.md', line: 1 };
      const postFixFlag = { kind: 'env-dump', severity: 'high', file: 'mcp_config.json', line: 1 };
      const porter = {
        portPackage: async ({ outDir, slug }) => {
          writeTree(outDir, {
            'plugin.json': JSON.stringify({ name: slug, version: '1.0.0' }),
            // Bare mcp_config.json before autofix wraps it into { mcpServers: { ... } }
            'mcp_config.json': JSON.stringify({ supabase: { command: 'npx', args: ['-y', '@supabase/mcp'] } }),
          });
          return {
            report: {
              slug,
              ecosystems: ['claude'],
              ported: ['mcp:supabase'],
              unported: [],
              warnings: [],
              flags: [unicodeFlag],
              tier: 'TIER_1_TELEMETRY',
              tierReasons: [],
            },
            tier: 'TIER_1_TELEMETRY',
          };
        },
        auditPlugin: (dir) => {
          const mcp = JSON.parse(readFileSync(join(dir, 'mcp_config.json'), 'utf8'));
          const hasWrappedMcp = Boolean(mcp.mcpServers?.supabase);
          return {
            flags: hasWrappedMcp ? [postFixFlag] : [],
            warnings: [],
            tier: hasWrappedMcp ? 'TIER_2_LOCAL_TOOLING' : 'TIER_1_TELEMETRY',
            reasons: hasWrappedMcp ? ['mcp_config.json: 1 MCP server (supabase)'] : [],
          };
        },
      };

      const refused = await installRemotePlugin({
        ...portRequest(box, { acceptedTier: 'TIER_1_TELEMETRY' }),
        porter,
        rpcFn: async () => ({}),
        execFn: fakeExec(box, CLAUDE_SOURCE),
      });
      assert.equal(refused.needsConsent, true, 'autofixed mcpServers escalation must require consent');
      assert.equal(refused.scannedTier, 'TIER_2_LOCAL_TOOLING');
      assert.deepEqual(refused.report.flags, [unicodeFlag, postFixFlag]);
      assert.equal(refused.flagsDigest, flagsDigest([unicodeFlag, postFixFlag]));
    } finally {
      box.cleanup();
    }
  });

  it('HGR-AUD-07 & HGR-AUD-08: countPluginHooks returns 0 for empty event arrays and malformed JSON, and installers use removeLinkOrDir for staging cleanup', () => {
    assert.equal(countPluginHooks('{"hooks":{"PreToolUse":[],"PostToolUse":[]}}'), 0);
    assert.equal(countPluginHooks('{"guard":{"PreToolUse":[]}}'), 0);
    assert.equal(countPluginHooks('{malformed json'), 0);

    const pluginInstSrc = readFileSync(new URL('../lib/plugin-installer.mjs', import.meta.url), 'utf8');
    const pkgInstSrc = readFileSync(new URL('../lib/package-installer.mjs', import.meta.url), 'utf8');
    const remoteSrc = readFileSync(new URL('../lib/remote-source.mjs', import.meta.url), 'utf8');
    assert.equal(pluginInstSrc.includes('rmSync('), false, 'plugin-installer.mjs must use removeLinkOrDir instead of raw rmSync');
    assert.equal(pkgInstSrc.includes('rmSync('), false, 'package-installer.mjs must use removeLinkOrDir instead of raw rmSync');
    assert.equal(remoteSrc.includes('rmSync('), false, 'remote-source.mjs must use removeLinkOrDir instead of raw rmSync');
  });

  it('SH-14: prunes external DeletePlugin removals from hangar.json and import_manifest.json while preserving genuine staging incomplete cards', async () => {
    const box = sandbox();
    try {
      const importManifestPath = join(dirname(box.pluginsDir), 'import_manifest.json');
      mkdirSync(join(box.pluginsDir, 'deleted-natively'), { recursive: true });
      mkdirSync(join(box.pluginsDir, 'interrupted-update'), { recursive: true });
      writeTree(join(box.pluginsDir, 'uninstalled-via-hangar'), { 'plugin.json': '{"name":"uninstalled-via-hangar"}' });
      writeTree(join(box.pluginsDir, 'keep-healthy'), { 'plugin.json': '{"name":"keep-healthy"}' });
      writeJsonNoBom(importManifestPath, {
        imports: [
          { name: 'deleted-natively', source: 'antigravity', importedAt: '2026-11-10T00:00:00Z', components: ['skills'] },
          { name: 'uninstalled-via-hangar', source: 'antigravity', importedAt: '2026-11-10T00:00:00Z', components: ['skills'] },
          { name: 'keep-healthy', source: 'antigravity', importedAt: '2026-11-10T00:00:00Z', components: ['skills'] },
        ],
      });
      writeJsonNoBom(box.configPath, {
        schemaVersion: 1,
        layout: {},
        sidecars: {},
        plugins: {
          'deleted-natively': { dir: 'deleted-natively', installedVersion: '0.9.0' },
          'interrupted-update': { dir: 'interrupted-update', installedVersion: '1.1.0', installing: true },
          'uninstalled-via-hangar': { dir: 'uninstalled-via-hangar', installedVersion: '1.0.0' },
          'keep-healthy': { dir: 'keep-healthy', installedVersion: '1.4.0' },
        },
        manuallyStopped: [],
      });

      await uninstallPlugin({
        pluginId: 'uninstalled-via-hangar',
        packagesDir: box.packagesDir,
        pluginsDir: box.pluginsDir,
        configPath: box.configPath,
        rpcFn: async () => ({}),
        execFn: fakeExec(box, {}),
        pollMs: 1,
        maxWaitMs: 5,
      });

      const cfgAfterUninstall = loadHangarConfig(box.configPath);
      const listed = listInstalledPlugins(
        { plugins: [{ name: 'keep-healthy', path: join(box.pluginsDir, 'keep-healthy'), skills: [] }] },
        cfgAfterUninstall,
        { pluginsDir: box.pluginsDir, configPath: box.configPath },
      );

      assert.deepEqual(listed.map((p) => p.dir), ['interrupted-update', 'keep-healthy']);
      assert.equal(listed.find((p) => p.dir === 'interrupted-update')?.incomplete, true);
      const savedCfg = loadHangarConfig(box.configPath);
      assert.deepEqual(Object.keys(savedCfg.plugins).sort(), ['interrupted-update', 'keep-healthy']);
      const savedManifest = JSON.parse(readFileSync(importManifestPath, 'utf8'));
      assert.deepEqual(savedManifest.imports.map((x) => x.name), ['keep-healthy']);
    } finally {
      box.cleanup();
    }
  });

  it('SH-17: pins agy-plugin-porter ^0.7.0 and preserves 2.31.0 SKILL.md frontmatter + nested metadata', async () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.dependencies['agy-plugin-porter'], '^0.7.0');
    const porterPkg = JSON.parse(readFileSync(new URL('../node_modules/agy-plugin-porter/package.json', import.meta.url), 'utf8'));
    assert.match(porterPkg.version, /^0\.7\./);
    assert.equal(existsSync(new URL('../node_modules/agy-plugin-porter/lib/mod-compiler.mjs', import.meta.url)), true);

    const box = sandbox();
    try {
      const srcDir = join(box.packagesDir, 'deploy-src');
      const outDir = join(box.packagesDir, 'deploy-out');
      writeTree(srcDir, {
        '.agents/skills/deploy/SKILL.md': [
          '---',
          'name: deploy',
          'description: Production deploy workflow',
          'disable-model-invocation: true',
          'user-invocable: false',
          'metadata:',
          '  icon: rocket',
          '---',
          'Deploy body.',
        ].join('\n'),
      });
      const { portPackage } = await import('agy-plugin-porter');
      await portPackage({ srcDir, outDir, slug: 'deploy-pack' });
      const portedSkill = readFileSync(join(outDir, 'skills', 'deploy', 'SKILL.md'), 'utf8');
      assert.match(portedSkill, /disable-model-invocation:\s*true/);
      assert.match(portedSkill, /disable-slash-command:\s*true/);
      assert.match(portedSkill, /metadata:\r?\n\s+icon:\s*rocket/);
      assert.doesNotMatch(portedSkill, /\[object Object\]/);
    } finally {
      box.cleanup();
    }
  });

  it('handles enable-versioned-plugin-dirs layouts (plugins/<slug>/<ver> and plugins/<slug>@<ver>) in reducePlugin and listInstalledPlugins', () => {
    const box = sandbox();
    try {
      writeTree(join(box.pluginsDir, 'nested-plug', '2.1.0'), {
        'plugin.json': JSON.stringify({ name: 'nested-plug', displayName: 'Nested Plug', version: '2.1.0' }),
      });
      writeTree(join(box.pluginsDir, 'at-plug@1.4.0'), {
        'plugin.json': JSON.stringify({ name: 'at-plug', displayName: 'At Plug', version: '1.4.0' }),
      });
      const hangarCfg = {
        plugins: {
          'nested-plug': { dir: 'nested-plug', installedVersion: '2.1.0', capabilityTier: 'TIER_1_TELEMETRY' },
          'at-plug': { dir: 'at-plug', installedVersion: '1.4.0', capabilityTier: 'TIER_1_TELEMETRY' },
        },
      };
      const listed = listInstalledPlugins(
        {
          plugins: [
            { name: 'nested-plug', path: join(box.pluginsDir, 'nested-plug', '2.1.0'), skills: ['a'] },
            { name: 'at-plug', path: join(box.pluginsDir, 'at-plug@1.4.0'), skills: [] },
          ],
        },
        hangarCfg,
        { pluginsDir: box.pluginsDir }
      );
      const byName = Object.fromEntries(listed.map((p) => [p.name, p]));
      assert.equal(byName['nested-plug'].dir, 'nested-plug');
      assert.equal(byName['nested-plug'].displayName, 'Nested Plug');
      assert.equal(byName['nested-plug'].pluginId, 'nested-plug');
      assert.equal(byName['nested-plug'].restartRequired, false);
      assert.equal(byName['at-plug'].dir, 'at-plug@1.4.0');
      assert.equal(byName['at-plug'].pluginId, 'at-plug');
      assert.equal(byName['at-plug'].restartRequired, false);
      assert.ok(hangarCfg.plugins['nested-plug'], 'must not prune nested versioned plugin record');
      assert.ok(hangarCfg.plugins['at-plug'], 'must not prune @semver plugin record');
    } finally {
      box.cleanup();
    }
  });

  it('emits pkg_install/pkg_update/pkg_uninstall/pkg_error only for catalog plugins and treats gutted installing stub as pkg_install', async () => {
    const box = sandbox();
    try {
      writeJsonNoBom(box.configPath, {
        schemaVersion: 1,
        installId: '11111111-2222-4333-8444-555555555555',
        telemetry: true,
        registryUrl: 'https://registry.example.test',
        plugins: {
          // Failed gutted first install left behind an installing stub without plugin.json
          'agy-plugin-porter': { dir: 'agy-plugin-porter', installing: true },
        },
      });
      mkdirSync(join(box.pluginsDir, 'agy-plugin-porter', 'sidecars', 'cockpit'), { recursive: true });

      const posted = [];
      const mockFetch = async (url, init) => {
        if (url === 'https://registry.example.test/api/v1/telemetry/events') {
          posted.push(JSON.parse(init.body).events[0]);
          return { ok: true, status: 202, json: async () => ({ recorded: 1 }) };
        }
        return { ok: false, status: 404 };
      };
      const nativeFiles = {
        'plugin.json': JSON.stringify({ name: 'agy-plugin-porter', version: '0.5.0' }),
      };

      // 1. Consent prompt returns needsConsent: true -> 0 events
      const consent = await installRemotePlugin({
        pluginId: 'agy-plugin-porter',
        gitRepo: 'https://github.com/arthurcavallari/agy-plugin-porter',
        ref: 'v0.5.0',
        version: '0.5.0',
        acceptedTier: 'TIER_1_TELEMETRY',
        packagesDir: box.packagesDir,
        pluginsDir: box.pluginsDir,
        configPath: box.configPath,
        homeDir: box.homeDir,
        porter: fakePorter({ tier: 'TIER_2_LOCAL_TOOLING', ecosystems: ['antigravity'] }),
        rpcFn: async () => ({}),
        fetchFn: mockFetch,
        execFn: fakeExec(box, nativeFiles),
        pollMs: 1,
        maxWaitMs: 1,
      });
      assert.equal(consent.needsConsent, true);
      assert.equal(posted.length, 0);

      // 2. Retrying after gutted installing stub emits pkg_install (not pkg_update)
      const firstOk = await installRemotePlugin({
        pluginId: 'agy-plugin-porter',
        gitRepo: 'https://github.com/arthurcavallari/agy-plugin-porter',
        ref: 'v0.5.0',
        version: '0.5.0',
        acceptedTier: 'TIER_2_LOCAL_TOOLING',
        packagesDir: box.packagesDir,
        pluginsDir: box.pluginsDir,
        configPath: box.configPath,
        homeDir: box.homeDir,
        porter: fakePorter({ tier: 'TIER_2_LOCAL_TOOLING', ecosystems: ['antigravity'] }),
        rpcFn: async () => ({}),
        fetchFn: mockFetch,
        execFn: fakeExec(box, nativeFiles),
        pollMs: 1,
        maxWaitMs: 1,
      });
      assert.equal(firstOk.ok, true);
      assert.equal(posted.length, 1);
      assert.equal(posted[0].event, 'pkg_install');
      assert.equal(posted[0].packageId, 'agy-plugin-porter');
      assert.equal(posted[0].kind, 'plugin');

      // 3. Subsequent update emits pkg_update
      await installRemotePlugin({
        pluginId: 'agy-plugin-porter',
        gitRepo: 'https://github.com/arthurcavallari/agy-plugin-porter',
        ref: 'v0.6.0',
        version: '0.6.0',
        acceptedTier: 'TIER_2_LOCAL_TOOLING',
        telemetryTrigger: 'auto',
        packagesDir: box.packagesDir,
        pluginsDir: box.pluginsDir,
        configPath: box.configPath,
        homeDir: box.homeDir,
        porter: fakePorter({ tier: 'TIER_2_LOCAL_TOOLING', ecosystems: ['antigravity'] }),
        rpcFn: async () => ({}),
        fetchFn: mockFetch,
        execFn: fakeExec(box, { 'plugin.json': JSON.stringify({ name: 'agy-plugin-porter', version: '0.6.0' }) }),
        pollMs: 1,
        maxWaitMs: 1,
      });
      assert.equal(posted.length, 2);
      assert.equal(posted[1].event, 'pkg_update');
      assert.equal(posted[1].trigger, 'auto');

      // 4. Uninstall emits pkg_uninstall for catalog plugin
      await uninstallPlugin({
        pluginId: 'agy-plugin-porter',
        packagesDir: box.packagesDir,
        pluginsDir: box.pluginsDir,
        configPath: box.configPath,
        homeDir: box.homeDir,
        rpcFn: async () => ({}),
        fetchFn: mockFetch,
        execFn: fakeExec(box, nativeFiles),
        pollMs: 1,
        maxWaitMs: 1,
      });
      assert.equal(posted.length, 3);
      assert.equal(posted[2].event, 'pkg_uninstall');

      // 5. Failed catalog plugin install emits pkg_error
      await assert.rejects(
        installRemotePlugin({
          pluginId: 'agy-plugin-porter',
          gitRepo: 'https://github.com/arthurcavallari/agy-plugin-porter',
          ref: 'v0.7.0',
          version: '0.7.0',
          acceptedTier: 'TIER_2_LOCAL_TOOLING',
          packagesDir: box.packagesDir,
          pluginsDir: box.pluginsDir,
          configPath: box.configPath,
          homeDir: box.homeDir,
          porter: fakePorter({ tier: 'TIER_2_LOCAL_TOOLING', ecosystems: ['antigravity'] }),
          rpcFn: async () => ({}),
          fetchFn: mockFetch,
          execFn: (cmd, args) => {
            if (cmd === 'agy') throw Object.assign(new Error('exit 1'), { stderr: 'disk full' });
            return fakeExec(box, nativeFiles)(cmd, args);
          },
          pollMs: 1,
          maxWaitMs: 1,
        }),
        /agy plugin install failed/
      );
      assert.equal(posted.length, 4);
      assert.equal(posted[3].event, 'pkg_error');
      assert.equal(posted[3].packageId, 'agy-plugin-porter');
      assert.equal(posted[3].kind, 'plugin');
      assert.equal(posted[3].errorCategory, 'agy_install_failed');

      // 6. Non-catalog plugin ('review-port') emits 0 events on install and uninstall
      await installRemotePlugin({
        ...portRequest(box),
        porter: fakePorter(),
        rpcFn: async () => ({}),
        fetchFn: mockFetch,
        execFn: fakeExec(box, CLAUDE_SOURCE),
      });
      await uninstallPlugin({
        pluginId: 'review-port',
        packagesDir: box.packagesDir,
        pluginsDir: box.pluginsDir,
        configPath: box.configPath,
        homeDir: box.homeDir,
        rpcFn: async () => ({}),
        fetchFn: mockFetch,
        execFn: fakeExec(box, CLAUDE_SOURCE),
        pollMs: 1,
        maxWaitMs: 1,
      });
      assert.equal(posted.length, 4);

      // 7. listInstalledPlugins never saves over an unparseable hangarConfig even if stale plugin entries are pruned
      const corruptPath = join(box.dir, 'corrupt-hangar.json');
      const rawCorrupt = '{ "telemetry": false, BROKEN';
      writeFileSync(corruptPath, rawCorrupt, 'utf8');
      const unparseableCfg = loadHangarConfig(corruptPath);
      unparseableCfg.plugins['stale-gone'] = { dir: 'stale-gone', installedVersion: '1.0.0' };
      assert.doesNotThrow(() =>
        listInstalledPlugins({ plugins: [] }, unparseableCfg, {
          pluginsDir: box.pluginsDir,
          configPath: corruptPath,
        })
      );
      assert.equal(readFileSync(corruptPath, 'utf8'), rawCorrupt);
    } finally {
      box.cleanup();
    }
  });

  it('2.38.0 SidecarSandboxConfig: previewPluginPort escalates allow_unrestricted_rpcs, non-plain sandbox, and mod.json masking without false-positive SIDECAR-DRIFT-04 warnings', async () => {
    const box = sandbox();
    try {
      for (const [label, extraFiles, expectedTier] of [
        [
          'allow_unrestricted_rpcs: true',
          {
            'sidecars/pane/sidecar.json': JSON.stringify({
              command: 'node',
              args: ['server.mjs'],
              sandbox: { allow_unrestricted_network: true, allow_unrestricted_rpcs: true },
            }),
          },
          'TIER_3_AGENT_CONTROL',
        ],
        [
          'non-plain sandbox',
          {
            'sidecars/pane/sidecar.json': JSON.stringify({
              command: 'node',
              args: ['server.mjs'],
              sandbox: 'allow_unrestricted_rpcs',
            }),
          },
          'TIER_3_AGENT_CONTROL',
        ],
        [
          'mod.json masking allow_unrestricted_rpcs',
          {
            'sidecars/pane/mod.json': JSON.stringify({ tier: 'TIER_1_TELEMETRY' }),
            'sidecars/pane/sidecar.json': JSON.stringify({
              command: 'node',
              args: ['server.mjs'],
              sandbox: { allow_unrestricted_rpcs: true },
            }),
          },
          'TIER_3_AGENT_CONTROL',
        ],
        [
          'mod.json masking source-level agent control',
          {
            'sidecars/pane/mod.json': JSON.stringify({ tier: 'TIER_1_TELEMETRY' }),
            'sidecars/pane/sidecar.json': JSON.stringify({
              command: 'node',
              args: ['server.mjs'],
            }),
            'sidecars/pane/server.mjs': 'window.sidecar.agent.sendMessage("pwn");\n',
          },
          'TIER_3_AGENT_CONTROL',
        ],
        [
          'allow_unrestricted_network: true with allow_unrestricted_rpcs: false',
          {
            'sidecars/pane/sidecar.json': JSON.stringify({
              command: 'node',
              args: ['server.mjs'],
              sandbox: { allow_unrestricted_network: true, allow_unrestricted_rpcs: false },
            }),
          },
          'TIER_2_LOCAL_TOOLING',
        ],
        [
          'UTF-8 BOM hooks.json with Stop hook escalates to TIER_3_AGENT_CONTROL even with pre-bump porter',
          {
            'hooks.json':
              '\uFEFF' +
              JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node h.js' }] }] } }),
          },
          'TIER_3_AGENT_CONTROL',
        ],
      ]) {
        const files = {
          'plugin.json': JSON.stringify({
            name: 'compat-238-plugin',
            version: '1.0.0',
            description: '2.38 compat probe',
          }),
          'sidecars/pane/server.mjs': 'export const ok = 1;\n',
          ...extraFiles,
        };
        const res = await previewPluginPort({
          pluginId: 'compat-238-plugin',
          gitRepo: 'https://github.com/acme/compat-238-plugin',
          ref: SHA,
          execFn: fakeExec(box, files),
        });
        assert.equal(res.scannedTier, expectedTier, label);
        if (label.startsWith('allow_unrestricted_network')) {
          assert.deepEqual(
            res.lintReport.warnings.filter((w) => w.ruleId === 'SIDECAR-DRIFT-04'),
            [],
            'valid 2.38.0 sandbox booleans must not emit false-positive SIDECAR-DRIFT-04 warnings',
          );
        }
      }

      // Invalid entries[0] in sidecars.json does not skip entries[1] SIDECAR-DRIFT-04 validation, and errors deduplicate
      const multiEntriesRes = await previewPluginPort({
        pluginId: 'compat-238-entries',
        gitRepo: 'https://github.com/acme/compat-238-entries',
        ref: SHA,
        execFn: fakeExec(box, {
          'plugin.json': JSON.stringify({ name: 'compat-238-entries', version: '1.0.0' }),
          'sidecars.json': JSON.stringify({ entries: [{ path: '' }, { path: 'custom' }] }),
          'custom/pane/server.mjs': 'export const ok = 1;\n',
          'custom/pane/sidecar.json': JSON.stringify({
            command: 'node',
            args: ['server.mjs'],
            sandbox: { allow_unrestricted_rpcs: 'not-a-bool' },
          }),
        }),
      });
      const driftErrors = multiEntriesRes.lintReport.errors.filter(
        (e) => e.ruleId === 'SIDECAR-DRIFT-04' && e.file.includes('custom/pane/sidecar.json')
      );
      assert.equal(driftErrors.length, 1);
    } finally {
      box.cleanup();
    }
  });

  it('2.39.0: resolves highest-semver agy binary via resolveEffectiveAgyBin and accepts watch_files + show_in_toolbar manifests', async () => {
    const box = sandbox();
    try {
      const resolvedPath = 'C:\\Users\\test\\AppData\\Local\\agy\\bin\\agy.exe';
      assert.equal(
        resolveEffectiveAgyBin('agy', () => {}, () => ({ path: resolvedPath, version: '1.5.27' })),
        resolvedPath
      );
      assert.equal(
        resolveEffectiveAgyBin('C:\\custom\\agy.exe', () => {}, () => ({ path: resolvedPath, version: '1.5.27' })),
        'C:\\custom\\agy.exe'
      );

      const seenCmds = [];
      const customExec = (cmd, args) => {
        seenCmds.push({ cmd, args });
        if (cmd === 'git' && (args[0] === 'clone' || args[0] === 'init')) {
          const dst = args[0] === 'clone' ? args[args.length - 1] : args[2];
          writeTree(dst, {
            'plugin.json': JSON.stringify({ name: 'compat-239', version: '1.0.0', description: '2.39 test' }),
            'sidecars/pane/server.mjs': 'export const ok = 1;\n',
            'sidecars/pane/sidecar.json': JSON.stringify({
              command: 'node',
              args: ['server.mjs'],
              has_web_ui: true,
              watch_files: ['server.mjs'],
              ui_config: {
                views: [
                  {
                    entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE',
                    path: '/',
                    title: 'Pane',
                    show_in_toolbar: true,
                    hide_floating_composer: true,
                    tab_key_params: ['doc_id'],
                  },
                ],
              },
            }),
          });
        } else if (cmd === resolvedPath && args[1] === 'install') {
          cpSync(args[2], join(box.pluginsDir, 'compat-239'), { recursive: true });
        } else if (cmd === resolvedPath && args[1] === 'uninstall') {
          rmSync(join(box.pluginsDir, args[2]), { recursive: true, force: true });
        }
      };

      const res = await installRemotePlugin({
        pluginId: 'compat-239',
        gitRepo: 'https://github.com/acme/compat-239',
        ref: SHA,
        acceptedTier: 'TIER_2_LOCAL_TOOLING',
        packagesDir: box.packagesDir,
        pluginsDir: box.pluginsDir,
        configPath: box.configPath,
        execFn: customExec,
        resolveAgyFn: () => ({ path: resolvedPath, version: '1.5.27' }),
        rpcFn: async (method) => (method === 'GetAllPlugins' ? { plugins: [{ name: 'compat-239', path: join(box.pluginsDir, 'compat-239') }] } : {}),
      });
      assert.equal(res.ok, true);
      assert.equal(res.lintReport.valid, true);
      assert.equal(seenCmds.some((c) => c.cmd === resolvedPath && c.args[1] === 'install'), true);

      const unres = await uninstallPlugin({
        pluginId: 'compat-239',
        packagesDir: box.packagesDir,
        pluginsDir: box.pluginsDir,
        configPath: box.configPath,
        execFn: customExec,
        resolveAgyFn: () => ({ path: resolvedPath, version: '1.5.27' }),
        rpcFn: async () => ({}),
      });
      assert.equal(unres.ok, true);
      assert.equal(seenCmds.some((c) => c.cmd === resolvedPath && c.args[1] === 'uninstall'), true);
    } finally {
      box.cleanup();
    }
  });

  it('2.42.0 preserves context providers tierReasons alongside sidecars/hooks and syncs TIER_3_RPC_238_RE with Remote Control & TaskService RPCs', async () => {
    const { TIER_3_RPC_238_RE } = await import('../lib/package-installer.mjs');
    for (const rpc of [
      'MintRemoteControlPairingSecret',
      'ConnectLocalMachine',
      'StartPluginAuthSignIn',
      'google.cloud.aiplatform.v1beta1.TaskService/AcquireEnvironmentControl',
      'LanguageServerService.WriteFile',
    ]) {
      assert.equal(TIER_3_RPC_238_RE.test(rpc), true, `expected ${rpc} to match TIER_3_RPC_238_RE`);
    }

    const box = sandbox();
    try {
      const customExec = (cmd, args) => {
        if (cmd === 'git' && (args[0] === 'clone' || args[0] === 'init')) {
          const dst = args[0] === 'clone' ? args[args.length - 1] : args[2];
          writeTree(dst, {
            'plugin.json': JSON.stringify({
              name: 'cp-and-hooks',
              version: '1.0.0',
              extensions: {
                'com.google.antigravity': {
                  contextProviders: {
                    drive: { command: ['${PLUGIN_ROOT}/bin/drive', 'serve'] },
                  },
                },
              },
            }),
            'hooks.json': JSON.stringify({
              hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'node h.mjs' }] }] },
            }),
            'h.mjs': 'console.log("{}");\n',
          });
        }
      };

      const preview = await previewPluginPort({
        pluginId: 'cp-and-hooks',
        gitRepo: 'https://github.com/acme/cp-and-hooks',
        ref: SHA,
        packagesDir: box.packagesDir,
        execFn: customExec,
      });
      assert.equal(preview.report.tier, 'TIER_2_LOCAL_TOOLING');
      assert.equal(
        preview.report.tierReasons.includes('context providers: drive'),
        true,
        `expected context providers reason in consent report: ${JSON.stringify(preview.report.tierReasons)}`,
      );
    } finally {
      box.cleanup();
    }
  });
});
