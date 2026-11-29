'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { stageArtifacts } = require('../scripts/stage-artifacts');
const { parseArgs, buildApps } = require('../scripts/build-apps');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yw build test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (relative, contents = 'fixture') => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
    return file;
  };
  write('package.json', JSON.stringify({ version: pkg.version }));
  const win = [`yachan-watch-${pkg.version}-portable.exe`, `yachan-watch-${pkg.version}-win-x64.zip`];
  const windowsOutputs = () => win.forEach((name) => write(path.join('dist', name), `binary:${name}`));
  return { root, write, win, windowsOutputs };
}

test('release scripts only build Windows and Android', () => {
  assert.ok(!pkg.build.linux && !pkg.build.mac);
  assert.deepEqual(pkg.build.win.target, ['portable', 'zip']);
  assert.ok(!pkg.scripts['dist:linux'] && !pkg.scripts['dist:mac']);
  assert.equal(pkg.scripts.dist, 'node scripts/build-apps.js win');
  assert.ok(pkg.scripts['release:win'] && pkg.scripts['release:android']);
});

test('builder defaults to Windows and rejects invalid or ambiguous arguments', () => {
  assert.deepEqual(parseArgs([]), { target: 'win', debug: false, check: false });
  assert.deepEqual(parseArgs(['android', '--debug', '--check']), { target: 'android', debug: true, check: true });
  for (const args of [['linux'], ['win', 'android'], ['win', '--debug'], ['--unknown']]) {
    assert.throws(() => parseArgs(args));
  }
});

test('Windows staging copies and verifies all outputs without removing old files', (t) => {
  const f = fixture(t);
  f.windowsOutputs();
  f.write(path.join('dist', 'release', 'older-version.exe'), 'keep me');
  f.write(path.join('dist', 'release', 'SHA256SUMS.txt'), 'older-hash  older-version.exe\n');
  const result = stageArtifacts('win', { root: f.root });
  assert.equal(result.artifacts.length, 2);
  for (const item of result.artifacts) {
    assert.deepEqual(fs.readFileSync(path.join(result.output, item.file)), fs.readFileSync(path.join(f.root, 'dist', item.file)));
  }
  assert.equal(fs.readFileSync(path.join(result.output, 'older-version.exe'), 'utf8'), 'keep me');
  assert.match(fs.readFileSync(path.join(result.output, 'SHA256SUMS.txt'), 'utf8'), /older-hash  older-version.exe/);
  assert.equal(stageArtifacts('win', { root: f.root, check: true }).checked, true);
  fs.appendFileSync(path.join(result.output, f.win[0]), 'tampered');
  assert.throws(() => stageArtifacts('win', { root: f.root, check: true }), /Checksum verification failed/);
});

test('staging fails before copying if any selected artifact is missing or empty', (t) => {
  const f = fixture(t);
  f.windowsOutputs();
  assert.throws(() => stageArtifacts('all', { root: f.root }), /app-release.apk/);
  assert.ok(!fs.existsSync(path.join(f.root, 'dist', 'release')));
  f.write(path.join('dist', f.win[1]), '');
  assert.throws(() => stageArtifacts('win', { root: f.root }), /missing or empty/);
});

test('Android staging does not silently substitute a debug or unsigned APK', (t) => {
  const f = fixture(t);
  f.write(path.join('android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk'));
  f.write(path.join('android', 'app', 'build', 'outputs', 'apk', 'release', 'app-release-unsigned.apk'));
  assert.throws(() => stageArtifacts('android', { root: f.root }), /app-release.apk/);
  const result = stageArtifacts('android', { root: f.root, debug: true });
  assert.equal(result.artifacts[0].file, `yachan-watch-${pkg.version}-debug.apk`);
});

test('release audit reports foreign artifacts without deleting them', (t) => {
  const f = fixture(t);
  f.windowsOutputs();
  stageArtifacts('win', { root: f.root });
  const foreign = f.write(path.join('dist', 'release', 'old.AppImage'));
  assert.throws(() => stageArtifacts('win', { root: f.root, check: true }), /Linux\/macOS/);
  assert.ok(fs.existsSync(foreign));
});

function dependencies(f) {
  for (const [name, bin] of [['electron-builder', 'electron-builder'], ['@capacitor/cli', 'cap']]) {
    f.write(path.join('node_modules', name, 'package.json'), JSON.stringify({ name, bin: { [bin]: 'cli.js' } }));
    f.write(path.join('node_modules', name, 'cli.js'));
  }
  f.write(path.join('node_modules', 'esbuild', 'package.json'), JSON.stringify({ name: 'esbuild', main: 'index.js' }));
  f.write(path.join('node_modules', 'esbuild', 'index.js'));
  f.write(path.join('node_modules', 'electron', 'dist', 'electron.exe'));
}

test('Windows build prepares fresh assets and never invokes Android tools', { skip: process.platform !== 'win32' }, (t) => {
  const f = fixture(t);
  dependencies(f);
  const calls = [];
  const run = (file, args) => {
    calls.push({ file, args });
    if (args.includes('--win')) f.windowsOutputs();
    return { status: 0 };
  };
  assert.deepEqual(buildApps(parseArgs(['--check']), { root: f.root, env: {}, run }), { checked: 'win' });
  assert.equal(calls.length, 0);
  const result = buildApps(parseArgs([]), { root: f.root, env: {}, run });
  assert.equal(result.artifacts.length, 2);
  assert.deepEqual(calls.map((call) => path.basename(call.args[0])), ['build-web.js', 'build-webui.js', 'cli.js']);
  assert.deepEqual(calls[2].args.slice(1), ['--win', 'portable', 'zip', '--x64']);
});

test('failed build commands stop immediately without staging older binaries', { skip: process.platform !== 'win32' }, (t) => {
  const f = fixture(t);
  dependencies(f);
  f.windowsOutputs();
  assert.throws(() => buildApps(parseArgs([]), {
    root: f.root, env: {}, run: () => { throw new Error('fixture build failed'); },
  }), /fixture build failed/);
  assert.ok(!fs.existsSync(path.join(f.root, 'dist', 'release')));
});

test('Android prerequisites block unsigned release before building', (t) => {
  const f = fixture(t);
  dependencies(f);
  const calls = [];
  assert.throws(() => buildApps(parseArgs(['android']), {
    root: f.root, env: {},
    run: (file, args) => { calls.push(args); return { stderr: 'openjdk version "21.0.1"' }; },
  }), (error) => /JDK 17/.test(error.message) && /ANDROID_HOME/.test(error.message) && /YACHAN_KEYSTORE_PASSWORD/.test(error.message));
  assert.deepEqual(calls, [['-version']]);
});

test('Android release uses Gradle and verifies its signature before staging', (t) => {
  const f = fixture(t);
  dependencies(f);
  f.write(path.join('android', 'gradle', 'wrapper', 'gradle-wrapper.jar'));
  f.write(path.join('sdk', 'platforms', 'android-34', 'android.jar'));
  f.write(path.join('sdk', 'build-tools', '34.0.0', process.platform === 'win32' ? 'apksigner.bat' : 'apksigner'));
  const env = {
    ANDROID_HOME: path.join(f.root, 'sdk'),
    YACHAN_KEYSTORE_FILE: f.write('fixture-signing.jks'),
    YACHAN_KEYSTORE_PASSWORD: 'fixture-store-password',
    YACHAN_KEY_ALIAS: 'fixture-alias',
    YACHAN_KEY_PASSWORD: 'fixture-key-password',
  };
  const calls = [];
  let rejectSignature = true;
  const run = (file, args) => {
    calls.push({ file, args });
    if (args[0] === '-version') return { stderr: 'openjdk version "17.0.12"' };
    if (args.join(' ').includes('assembleRelease')) {
      f.write(path.join('android', 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk'));
    }
    if (args.join(' ').includes('verify') && rejectSignature) throw new Error('fixture invalid APK signature');
    return { status: 0 };
  };
  assert.throws(() => buildApps(parseArgs(['android']), { root: f.root, env, run }), /invalid APK signature/);
  assert.ok(!fs.existsSync(path.join(f.root, 'dist', 'release')));
  rejectSignature = false;
  calls.length = 0;
  const result = buildApps(parseArgs(['android']), { root: f.root, env, run });
  assert.equal(result.artifacts[0].file, `yachan-watch-${pkg.version}.apk`);
  assert.ok(calls.some((call) => call.args.includes('sync') && call.args.includes('android')));
  const gradle = calls.findIndex((call) => call.args.join(' ').includes('assembleRelease'));
  const verify = calls.findIndex((call) => call.args.join(' ').includes('verify'));
  assert.ok(gradle > 0 && verify > gradle);
  for (const password of [env.YACHAN_KEYSTORE_PASSWORD, env.YACHAN_KEY_PASSWORD]) {
    assert.ok(calls.every((call) => !call.args.join(' ').includes(password)));
  }
});
