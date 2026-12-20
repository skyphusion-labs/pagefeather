#!/usr/bin/env node
import { metadataDocument } from '../deploy/provision/discovery.mjs';

if (process.argv.slice(2).some(arg => arg !== '--json')) {
  console.error('usage: pagefeather-metadata [--json]');
  process.exitCode = 2;
} else {
  console.log(JSON.stringify(await metadataDocument()));
}
