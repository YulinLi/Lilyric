'use strict';

const { spawn } = require('child_process');
const path = require('path');

const electronBinary = require('electron');
const projectRoot = path.resolve(__dirname, '..');

const env = { ...process.env };
// Unset ELECTRON_RUN_AS_NODE so launching from VS Code / Antigravity integrated terminals works properly
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electronBinary, [projectRoot, ...process.argv.slice(2)], {
  cwd: projectRoot,
  env,
  stdio: 'inherit'
});

child.on('close', (code) => {
  process.exit(code == null ? 0 : code);
});
