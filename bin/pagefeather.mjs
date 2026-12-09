#!/usr/bin/env node
// The `pagefeather` bin. All logic is in ./shell.mjs; this file only runs it, with no "main module" guard (the bin is a
// symlink under npx, pagefeather#1733 T2). The Node version is checked first: engines.node is only a warning under npm.
const major = Number(String(process.versions.node).split('.')[0]);
if (!(major >= 22)) {
  console.error(`pagefeather needs Node 22 or later; this is Node ${process.versions.node}. Install a newer Node and run it again. Nothing was run.`);
  process.exitCode = 1;
} else {
  const { run } = await import('./shell.mjs');
  const code = await run(process.argv.slice(2), process.env);
  process.exitCode = code || process.exitCode || 0;
}
