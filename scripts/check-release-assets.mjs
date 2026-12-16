#!/usr/bin/env node
// Release guard: the server line updates the desktop app through the electron-builder `server` channel
// (server-mac.yml, server.yml). A `latest*.yml` in the release would feed the old 0.1.x apps an update, so refuse it.
import { readdirSync } from 'node:fs';

const dir = process.argv[2];
if (!dir) {
  console.error('usage: check-release-assets.mjs <distDir>');
  process.exit(1);
}

let names;
try {
  names = readdirSync(dir);
} catch (e) {
  console.error(`cannot read ${dir}: ${e.message}`);
  process.exit(1);
}

const latest = names.filter((n) => /^latest.*\.yml$/.test(n));
if (latest.length > 0) {
  console.error(`${dir} contains ${latest.join(', ')}: a release must not carry latest*.yml (updates use the server channel). The file may already be attached to the draft GitHub release: delete it from the draft before the release is published.`);
  process.exit(1);
}
if (!names.some((n) => /^server.*\.yml$/.test(n))) {
  console.error(`${dir} has no server*.yml: the server update channel files are missing`);
  process.exit(1);
}
