'use strict';

const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const args = process.argv.slice(2);
if (args.some(arg => arg !== '--zip') || args.length > 1) throw new Error('Usage: npm run card:build -- [--zip]');
const builder = path.join(path.dirname(require.resolve('electron-builder/package.json')), 'cli.js');
const targets = args.includes('--zip') ? ['zip'] : ['portable', 'zip'];
const result = spawnSync(process.execPath, [builder, '--config', 'src/card-studio/builder.config.js', '--win', ...targets, '--x64'], {
  cwd: root, stdio: 'inherit',
  env: { ...process.env, ELECTRON_BUILDER_CACHE: process.env.ELECTRON_BUILDER_CACHE || path.join(root, '.cache', 'electron-builder') },
});
if (result.error) throw result.error;
process.exitCode = result.status === null ? 1 : result.status;
