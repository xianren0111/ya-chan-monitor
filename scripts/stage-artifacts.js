'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function sha256(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.alloc(65536);
  try {
    let bytes;
    while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, bytes));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function artifactPlan(root, target, debug) {
  if (!['win', 'android', 'all'].includes(target)) throw new Error('Stage target must be win, android or all.');
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const items = [];
  if (target !== 'android') {
    for (const suffix of ['portable.exe', 'win-x64.zip']) {
      const name = `yachan-watch-${version}-${suffix}`;
      items.push({ name, source: path.join(root, 'dist', name) });
    }
  }
  if (target !== 'win') {
    items.push({
      name: `yachan-watch-${version}${debug ? '-debug' : ''}.apk`,
      source: path.join(root, 'android', 'app', 'build', 'outputs', 'apk', debug ? 'debug' : 'release',
        debug ? 'app-debug.apk' : 'app-release.apk'),
    });
  }
  return { version, items };
}

function stageArtifacts(target = 'all', { root = path.resolve(__dirname, '..'), debug = false, check = false } = {}) {
  const { version, items } = artifactPlan(root, target, debug);
  const out = path.join(root, 'dist', 'release');
  const directory = check ? out : null;
  for (const item of items) {
    const source = directory ? path.join(directory, item.name) : item.source;
    if (!fs.existsSync(source) || !fs.statSync(source).isFile() || !fs.statSync(source).size) {
      throw new Error(`Required build artifact is missing or empty: ${source}`);
    }
  }
  if (check && fs.readdirSync(out).some((name) => /AppImage|\.deb$|\.dmg$/i.test(name))) {
    throw new Error('The release folder contains a Linux/macOS artifact; it was not deleted.');
  }
  if (!check) fs.mkdirSync(out, { recursive: true });
  const manifest = items.map((item) => {
    const destination = path.join(out, item.name);
    if (!check) {
      fs.copyFileSync(item.source, destination);
      if (sha256(item.source) !== sha256(destination)) throw new Error(`Artifact copy verification failed: ${item.name}`);
    }
    return { file: item.name, bytes: fs.statSync(destination).size, sha256: sha256(destination) };
  });
  if (check) {
    const sums = fs.readFileSync(path.join(out, 'SHA256SUMS.txt'), 'utf8');
    for (const item of manifest) {
      if (!sums.split(/\r?\n/).includes(`${item.sha256}  ${item.file}`)) {
        throw new Error(`Checksum verification failed: ${item.file}`);
      }
    }
  } else {
    // Preserve checksum records for other targets and older artifacts.
    const sumPath = path.join(out, 'SHA256SUMS.txt');
    const existing = fs.existsSync(sumPath) ? fs.readFileSync(sumPath, 'utf8').split(/\r?\n/).filter(Boolean) : [];
    const kept = existing.filter((line) => !manifest.some((item) => line.endsWith(`  ${item.file}`)));
    fs.writeFileSync(sumPath, [...kept, ...manifest.map((item) => `${item.sha256}  ${item.file}`)].join('\n') + '\n');
  }
  return { version, target, output: out, artifacts: manifest, checked: check };
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    const target = args.find((arg) => !arg.startsWith('--')) || 'all';
    if (args.some((arg) => arg !== target && !['--check', '--debug'].includes(arg))) {
      throw new Error('Usage: npm run stage -- [win|android|all] [--check] [--debug]');
    }
    console.log(JSON.stringify(stageArtifacts(target, { check: args.includes('--check'), debug: args.includes('--debug') }), null, 2));
  } catch (e) {
    console.error(`Staging failed: ${e.message}`);
    process.exitCode = 1;
  }
}

module.exports = { stageArtifacts };
