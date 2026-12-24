// Does a file of request-trace.mjs hold the whole run? (pagefeather#4524). Run: node tests/live/request-trace-check.mjs <file>
// Exit 0: every process that loaded the preload wrote its end row, and each request that it made has its row.
// Exit 1: a failed measurement. The reasons are printed.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function traceProblems(text) {
  const bad = [];
  const rows = [];
  for (const line of text.split('\n').filter(Boolean)) {
    try { rows.push(JSON.parse(line)); } catch { bad.push('a line is not whole'); }
  }
  const requests = rows.filter((r) => r.method);
  if (!requests.length) bad.push('no request row');
  for (const { id } of rows.filter((r) => r.ready)) {
    const end = rows.find((r) => r.end === id);
    const count = requests.filter((r) => r.id === id).length;
    if (!end) bad.push(`process ${id}: no end row`);
    else if (end.lost || end.requests !== count) bad.push(`process ${id}: ${end.requests} requests, ${count} rows, ${end.lost} lost`);
  }
  return bad;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const bad = traceProblems(readFileSync(process.argv[2], 'utf8'));
  console.log(bad.length ? `failed measurement: ${bad.join('; ')}` : 'the trace is whole');
  process.exitCode = bad.length ? 1 : 0;
}
