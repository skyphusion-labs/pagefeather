#!/usr/bin/env node
// The `pagefeather` bin. All logic is in ./shell.mjs; this file only runs it, with no "main module" guard (the bin is a
// symlink under npx, pagefeather#1733 T2).
import { run } from './shell.mjs';

const code = await run(process.argv.slice(2), process.env);
process.exitCode = code || process.exitCode || 0;
