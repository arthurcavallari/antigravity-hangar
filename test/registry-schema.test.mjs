import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateRegistry } from '../scripts/validate-registry.mjs';

const read = (file) => JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'));

describe('registry.json validation', () => {
  it('accepts the shipped registry.json, whose hangar version matches package.json', () => {
    assert.deepEqual(validateRegistry(read('registry.json'), { packageVersion: read('package.json').version }), []);
  });

  it('rejects entries that would break or endanger installs', () => {
    const base = read('registry.json');
    const pkg = base.packages[0];
    const errorsFor = (overrides, opts = {}) =>
      validateRegistry({ ...base, packages: [{ ...pkg, ...overrides }] }, opts).join('\n');

    assert.match(errorsFor({ id: '../evil' }), /id must match/);
    assert.match(errorsFor({ id: 'hangar' }), /reserved/);
    assert.match(errorsFor({ capabilityTier: 'TIER_0' }), /capabilityTier must be one of/);
    assert.match(errorsFor({ latestVersion: 'latest' }), /latestVersion must be semver/);
    assert.match(errorsFor({ release: { gitRepo: 'http://github.com/a/b' } }), /gitRepo must be an https URL/);
    assert.match(errorsFor({ funding: 'http://github.com/sponsors/a' }), /funding must be an https URL/);
    assert.match(errorsFor({ funding: 'javascript:alert(1)' }), /funding must be an https URL/);
    assert.match(
      validateRegistry({ ...base, hangar: { ...base.hangar, funding: 'http://evil.test' } }).join('\n'),
      /hangar\.funding must be an https URL/
    );
    assert.match(errorsFor({ release: { tarballUrl: 'https://x.test/a.tgz' } }), /requires a 64-hex sha256/);
    assert.match(errorsFor({ workspaceTriggers: { files: ['../../.ssh/id_rsa'] } }), /relative paths inside the workspace/);
    assert.match(errorsFor({ workspaceTriggers: { files: ['C:/Windows/win.ini'] } }), /relative paths inside the workspace/);
    assert.match(validateRegistry({ ...base, packages: [pkg, pkg] }).join('\n'), /duplicate/);
    assert.match(validateRegistry({ ...base, featuredIds: ['nope'] }).join('\n'), /unknown package "nope"/);
    assert.match(validateRegistry(base, { packageVersion: '9.9.9' }).join('\n'), /must match package\.json version/);
    assert.match(errorsFor({ license: '' }), /license must be an SPDX/);
    assert.match(errorsFor({ license: 'MIT <b>' }), /license must be an SPDX/);
    assert.match(errorsFor({ license: ['MIT'] }), /license must be an SPDX/);
    assert.match(errorsFor({ homepage: 'http://github.com/a/b' }), /homepage must be an https URL/);
    assert.match(errorsFor({ homepage: 'javascript:alert(1)' }), /homepage must be an https URL/);
  });

  it('accepts an SPDX license and an https homepage', () => {
    const base = read('registry.json');
    const pkg = base.packages[0];
    const homepage = 'https://github.com/acme/plugins/tree/main/x';
    for (const license of ['MIT', 'Apache-2.0', 'CC-BY-SA-4.0', 'Apache-2.0 OR MIT', 'GPL-2.0-only WITH Classpath-exception-2.0']) {
      assert.deepEqual(validateRegistry({ ...base, packages: [{ ...pkg, license, homepage }] }), [], license);
    }
  });

  it('accepts plugin entries, including ports pinned to a ref, and reads a missing kind as a sidecar', () => {
    const base = read('registry.json');
    const pkg = base.packages[0];
    const port = {
      ...pkg,
      id: 'core-workflows',
      kind: 'plugin',
      port: { from: 'claude' },
      release: { gitRepo: 'https://github.com/acme/plugins', ref: 'a'.repeat(40), path: 'plugins/commit-commands' },
    };
    const native = { ...pkg, id: 'native-plugin', kind: 'plugin', release: { gitRepo: 'https://github.com/acme/native', ref: 'v1.2.0' } };
    assert.deepEqual(validateRegistry({ ...base, packages: [pkg, port, native] }), []);
    assert.deepEqual(validateRegistry({ ...base, packages: [{ ...pkg, kind: 'sidecar' }] }), []);
  });

  it('rejects plugin fields that would install the wrong code or an unpinned port', () => {
    const base = read('registry.json');
    const pkg = base.packages[0];
    const plugin = {
      ...pkg,
      kind: 'plugin',
      port: { from: 'claude' },
      release: { gitRepo: 'https://github.com/acme/plugins', ref: 'v1.0.0' },
    };
    const errorsFor = (overrides) => validateRegistry({ ...base, packages: [{ ...plugin, ...overrides }] }).join('\n');
    const releaseErrors = (release) => errorsFor({ release: { ...plugin.release, ...release } });

    assert.match(errorsFor({ kind: 'extension' }), /kind must be "sidecar" or "plugin"/);
    assert.match(errorsFor({ kind: undefined }), /port needs kind "plugin"/);
    assert.match(errorsFor({ port: { from: 'vscode' } }), /port\.from must be one of/);
    assert.match(errorsFor({ release: { gitRepo: plugin.release.gitRepo } }), /release\.ref is required when port is set/);
    assert.match(
      errorsFor({ release: { tarballUrl: 'https://x.test/a.tgz', sha256: 'a'.repeat(64), ref: 'v1.0.0' } }),
      /release\.gitRepo is required when port is set/
    );
    assert.match(releaseErrors({ ref: 'abc1234' }), /full 40-character commit SHA/);
    assert.match(releaseErrors({ ref: '--upload-pack=touch /tmp/pwned' }), /full 40-character commit SHA/);
    assert.match(releaseErrors({ ref: 'v1/../../x' }), /full 40-character commit SHA/);
    assert.match(releaseErrors({ path: '../outside' }), /relative path inside the package/);
    assert.match(releaseErrors({ path: 'C:/Windows' }), /relative path inside the package/);
    assert.match(
      validateRegistry({ ...base, packages: [{ ...pkg, release: { ...pkg.release, path: 'cockpit' } }] }).join('\n'),
      /only supported with kind "plugin"/
    );
  });

  it('SH-18: keeps package.json, plugin.json, registry.json, and lockfileVersion 3 package-lock.json aligned on sidecar-kit ^1.14.0 and agy-plugin-porter ^0.7.0', () => {
    const pkgRaw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const lockRaw = readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8');
    const pkg = JSON.parse(pkgRaw);
    const lock = JSON.parse(lockRaw);
    const reg = read('registry.json');
    const pluginManifest = read('plugin.json');
    const installedKit = read('node_modules/antigravity-sidecar-kit/package.json');

    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.equal(pluginManifest.version, pkg.version);
    assert.equal(reg.hangar.latestVersion, pkg.version);
    assert.equal(pkg.dependencies['antigravity-sidecar-kit'], '^1.14.0');
    assert.equal(pkg.dependencies['agy-plugin-porter'], '^0.7.0');
    assert.match(installedKit.version, /^1\.14\./);
    assert.equal(lock.lockfileVersion, 3);
    assert.equal(lock.version, pkg.version);
    assert.equal(lock.packages[''].version, pkg.version);
    assert.match(lock.packages['node_modules/antigravity-sidecar-kit']?.version || '', /^1\.14\./);
    assert.match(lock.packages['node_modules/agy-plugin-porter']?.version || '', /^0\.7\./);
    assert.equal(pkgRaw.includes('file:'), false, 'package.json must not contain file: specifiers');
    assert.equal(lockRaw.includes('file:'), false, 'package-lock.json must not contain file: specifiers');
    assert.equal(lockRaw.includes('"link":'), false, 'package-lock.json must not contain link entries');
    assert.equal(Object.keys(lock.packages).some((k) => k.startsWith('..')), false, 'package-lock.json must not reference parent paths');
    assert.deepEqual(validateRegistry(reg, { packageVersion: pkg.version }), []);
  });
});
