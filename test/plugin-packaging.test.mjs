import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAssetHandler } from 'antigravity-sidecar-kit/server';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const readJson = (rel) => JSON.parse(readFileSync(join(ROOT, rel), 'utf8'));

describe('Hangar plugin packaging and P2 logo asset', () => {
  it('ships plugin.json, assets/logo.svg, and sidecars/hangar/sidecar.json aligned with package.json and root sidecar.json', () => {
    const pkg = readJson('package.json');
    const plugin = readJson('plugin.json');
    const rootSc = readJson('sidecar.json');
    const pluginSc = readJson('sidecars/hangar/sidecar.json');

    assert.equal(plugin.name, 'hangar');
    assert.equal(plugin.displayName, 'Hangar');
    assert.equal(plugin.version, pkg.version);
    assert.equal(plugin.description, rootSc.description);
    assert.equal(plugin.logo, 'assets/logo.svg');
    assert.deepEqual(plugin.author, { name: 'Arthur Cavallari' });
    assert.equal(plugin.license, 'MIT');

    assert.deepEqual(pluginSc.args, ['../../launch.mjs']);
    assert.deepEqual(rootSc.args, ['launch.mjs']);
    assert.deepEqual(
      { ...pluginSc, args: rootSc.args },
      rootSc,
      'sidecars/hangar/sidecar.json must match root sidecar.json except for args'
    );
    assert.equal('show_in_toolbar' in pluginSc.ui_config.views[0], false);
    assert.equal('show_in_toolbar' in rootSc.ui_config.views[0], false);

    assert.equal(pkg.files.includes('plugin.json'), true);
    assert.equal(pkg.files.includes('assets'), true);
    assert.equal(pkg.files.includes('sidecars'), true);

    for (const rel of ['plugin.json', 'sidecar.json', 'sidecars/hangar/sidecar.json', 'package.json']) {
      const buf = readFileSync(join(ROOT, rel));
      assert.equal(
        buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf,
        false,
        `${rel} must be UTF-8 without BOM`
      );
    }

    const svgPath = join(ROOT, 'assets', 'logo.svg');
    assert.equal(existsSync(svgPath), true);
    const svg = readFileSync(svgPath, 'utf8');
    assert.match(svg, /viewBox="0 0 128 128"/);
    assert.equal(svg.length < 4096, true);
    const svgWithoutXmlns = svg.replace(/\bxmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '');
    assert.equal(/<script|feGaussianBlur|https?:\/\//i.test(svgWithoutXmlns), false);

    // Verify logo asset handler serves valid SVG with image/svg+xml
    const handler = createAssetHandler(join(ROOT, 'assets'), 'logo.svg', 'image/svg+xml');
    const res = handler();
    assert.equal(res.status, 200);
    assert.equal(res.contentType, 'image/svg+xml');
    assert.match(String(res.body), /viewBox="0 0 128 128"/);

    const html = readFileSync(join(ROOT, 'ui', 'index.html'), 'utf8');
    assert.match(html, /<link\s+rel="icon"\s+type="image\/svg\+xml"\s+href="\/logo\.svg"\s*\/?>/i);
    const serverSrc = readFileSync(join(ROOT, 'server.mjs'), 'utf8');
    assert.match(serverSrc, /app\.page\(['"]\/logo\.svg['"]/);
    assert.match(serverSrc, /private,\s*max-age=300/);
    const hookSrc = readFileSync(join(ROOT, '.githooks', 'pre-commit'), 'utf8');
    assert.match(hookSrc, /sidecars\/hangar\/sidecar\.json/);
  });
});
