#!/usr/bin/env node
// The Node floor of the ci steps that run runtime/tests/** (pagefeather#4989). Node before 24.18.0 can fail a large
// `node --test` file with "Unable to deserialize cloned data" (pagefeather#4983): the parent reads the report frames
// of the file from a pipe and can read a split header wrong. An older 24.x has the same fault, so "24" is not enough.
// The optional argument is a version to judge in place of this one; only the test of this script passes it.
const version = process.argv[2] ?? process.versions.node;
const [major, minor] = version.split('.').map(Number);
if (!(major > 24 || (major === 24 && minor >= 18))) {
	console.error(`::error::Node ${version} is older than 24.18.0; runtime/tests must not run on it (pagefeather#4989)`);
	process.exit(1);
}
console.log(`Node ${version} is at or above 24.18.0`);
