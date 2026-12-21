'use strict';
// Lists IPC channel names registered by the copied Exodus main bundle.
const fs = require('fs');
const file = process.argv[2] || 'install/resources/app/src/app/main/index.js';
const text = fs.readFileSync(file, 'utf8');
const names = new Set();
const re = /\.(?:handle|on)\.set\(\s*["'`]([^"'`]+)["'`]/g;
let m;
while ((m = re.exec(text))) names.add(m[1]);
console.log([...names].sort().join('\n'));
console.log(`\nTOTAL ${names.size}`);
