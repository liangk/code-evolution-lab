// Copies the built replay suites into this package as replay/ before packing.
// They are not published on their own.
//
// core-engine is a normal dependency. Up to 2.0.0 both were bundledDependencies,
// and a first `npm install -g` then left the packages that core-engine needs as
// empty folders: "Cannot find module '@babel/parser'". Don't bring that back;
// check-release.js refuses it.
const fs = require('fs');
const path = require('path');

const from = path.join(__dirname, '..', '..', 'replay', 'dist');
const to = path.join(__dirname, '..', 'replay');
fs.rmSync(to, { recursive: true, force: true });
fs.cpSync(from, to, { recursive: true });
console.log('Copied replay/dist -> cli/replay');
