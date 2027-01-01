// Removes the copy made by bundle-workspace-deps.js after packing, so that
// `replay` in the repository runs the current build and not an old copy.
const fs = require('fs');
const path = require('path');

fs.rmSync(path.join(__dirname, '..', 'replay'), { recursive: true, force: true });
console.log('Removed cli/replay');
