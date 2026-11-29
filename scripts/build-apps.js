'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { stageArtifacts } = require('./stage-artifacts');

const ROOT = path.resolve(__dirname, '..');
const SIGNING_ENV = ['YACHAN_KEYSTORE_FILE', 'YACHAN_KEYSTORE_PASSWORD', 'YACHAN_KEY_ALIAS', 'YACHAN_KEY_PASSWORD'];

function parseArgs(args) {
  if (args.includes('--help')) return { help: true };
  const target = args.find((arg) => !arg.startsWith('--')) || 'win';
  if (!['win', 'android', 'all'].includes(target) ||
      args.some((arg) => arg !== target && !['--debug', '--check'].includes(arg)) ||
      args.filter((arg) => !arg.startsWith('--')).length > 1) {
    throw new Error('Usage: build.bat [win|android|all] [--check] [--debug]');
  }
  if (target === 'win' && args.includes('--debug')) throw new Error('--debug applies to Android builds only.');
  return { target, debug: args.includes('--debug'), check: args.includes('--check') };
}

function runCommand(file, args, options) {
  const result = spawnSync(file, args, options);
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(file)} failed (exit ${result.status}).`);
  return result;
}

function cliPath(root, name, bin) {
  let manifest;
  try {
    manifest = require.resolve(`${name}/package.json`, { paths: [root] });
  } catch (e) {
    if (e.code !== 'MODULE_NOT_FOUND') throw e;
    throw new Error(`Missing ${name}. Run npm ci in the project folder.`);
  }
  const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const relative = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin && pkg.bin[bin];
  const file = relative && path.resolve(path.dirname(manifest), relative);
  if (!file || !fs.existsSync(file)) throw new Error(`Missing ${name} CLI. Run npm ci.`);
  return file;
}

function preflight(options, { root, env, run }) {
  const tools = {};
  const errors = [];
  if (Number(process.versions.node.split('.')[0]) < 20) errors.push('Node.js 20 or newer is required.');
  try { require.resolve('esbuild', { paths: [root] }); }
  catch (e) {
    if (e.code !== 'MODULE_NOT_FOUND') throw e;
    errors.push('Missing esbuild. Run npm ci.');
  }
  if (options.target !== 'android') {
    if (process.platform !== 'win32') errors.push('Build the Windows EXE on Windows.');
    try { tools.builder = cliPath(root, 'electron-builder', 'electron-builder'); }
    catch (e) { errors.push(e.message); }
    if (!fs.existsSync(path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe'))) {
      errors.push('Electron is not installed. Run npm ci.');
    }
  }
  if (options.target !== 'win') {
    try { tools.capacitor = cliPath(root, '@capacitor/cli', 'cap'); }
    catch (e) { errors.push(e.message); }
    tools.java = env.JAVA_HOME
      ? path.join(env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
      : 'java';
    try {
      const result = run(tools.java, ['-version'], { env, encoding: 'utf8', stdio: 'pipe' });
      const version = String(result.stderr || result.stdout || '').match(/version "(\d+)/);
      if (!version || Number(version[1]) !== 17) errors.push('Use JDK 17 with this project (Gradle 8.2.1). Set JAVA_HOME.');
    } catch (e) { errors.push(`JDK 17 is required. Set JAVA_HOME. ${e.message}`); }
    tools.sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT ||
      (env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Android', 'Sdk'));
    if (!tools.sdk || !fs.existsSync(tools.sdk)) {
      errors.push('Android SDK is missing. Install Android SDK Platform 34 and Build-Tools 34.0.0, then set ANDROID_HOME.');
    } else {
      if (!fs.existsSync(path.join(tools.sdk, 'platforms', 'android-34', 'android.jar'))) {
        errors.push('Install Android SDK Platform 34 in Android Studio SDK Manager.');
      }
      tools.signer = path.join(tools.sdk, 'build-tools', '34.0.0', process.platform === 'win32' ? 'apksigner.bat' : 'apksigner');
      if (!fs.existsSync(tools.signer)) errors.push('Install Android SDK Build-Tools 34.0.0.');
      env.ANDROID_HOME = tools.sdk;
    }
    if (!fs.existsSync(path.join(root, 'android', 'gradle', 'wrapper', 'gradle-wrapper.jar'))) {
      errors.push('Android Gradle wrapper is missing.');
    }
    if (!options.debug) {
      const missing = SIGNING_ENV.filter((name) => !env[name]);
      if (missing.length) errors.push(`Release signing requires local environment variables: ${missing.join(', ')}.`);
      if (env.YACHAN_KEYSTORE_FILE) {
        env.YACHAN_KEYSTORE_FILE = path.resolve(root, env.YACHAN_KEYSTORE_FILE);
        if (!fs.existsSync(env.YACHAN_KEYSTORE_FILE)) errors.push('YACHAN_KEYSTORE_FILE does not point to an existing signing key.');
      }
    }
  }
  if (errors.length) throw new Error(`Build prerequisites:\n- ${errors.join('\n- ')}`);
  return tools;
}

function runBatch(file, args, options, run) {
  if (process.platform === 'win32') {
    const quote = (value) => `"${value}"`;
    return run(options.env.ComSpec || 'cmd.exe',
      ['/d', '/s', '/c', `call ${quote(file)} ${args.map(quote).join(' ')}`],
      { ...options, windowsVerbatimArguments: true });
  }
  return run(file, args, options);
}

function buildApps(options, { root = ROOT, env = process.env, run = runCommand } = {}) {
  const buildEnv = {
    ...env,
    ELECTRON_BUILDER_CACHE: env.ELECTRON_BUILDER_CACHE || path.join(root, '.cache', 'electron-builder'),
    GRADLE_USER_HOME: env.GRADLE_USER_HOME || path.join(root, '.cache', 'gradle'),
  };
  const tools = preflight(options, { root, env: buildEnv, run });
  if (options.check) return { checked: options.target };
  const execute = (file, args, cwd = root) => run(file, args, { cwd, env: buildEnv, stdio: 'inherit' });
  execute(process.execPath, [path.join(root, 'scripts', 'build-web.js')]);
  execute(process.execPath, [path.join(root, 'scripts', 'build-webui.js')]);
  if (options.target !== 'android') {
    execute(process.execPath, [tools.builder, '--win', 'portable', 'zip', '--x64']);
  }
  if (options.target !== 'win') {
    execute(process.execPath, [tools.capacitor, 'sync', 'android']);
    const android = path.join(root, 'android');
    runBatch(path.join(android, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew'),
      [options.debug ? 'assembleDebug' : 'assembleRelease', '--no-daemon'],
      { cwd: android, env: buildEnv, stdio: 'inherit' }, run);
    if (!options.debug) {
      runBatch(tools.signer, ['verify', '--verbose', path.join(android, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk')],
        { cwd: android, env: buildEnv, stdio: 'inherit' }, run);
    }
  }
  return stageArtifacts(options.target, { root, debug: options.debug });
}

if (require.main === module) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log('Usage: build.bat [win|android|all] [--check] [--debug]\nDefault: Windows portable EXE + ZIP. Android defaults to signed release.');
    } else {
      const result = buildApps(options);
      console.log(JSON.stringify(result, null, 2));
    }
  } catch (e) {
    console.error(`Build failed: ${e.message}`);
    process.exitCode = 1;
  }
}

module.exports = { parseArgs, buildApps, SIGNING_ENV };
