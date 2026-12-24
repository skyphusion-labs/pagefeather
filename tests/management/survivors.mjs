// A mutant that does not fail its named test is a survivor. A mutation script
// keeps going after one, so that one run names all of them (#3947).
const found = [];

// A survivor is named by its id, so two mutants with one id cannot be told apart (#4021). Call this with the rows
// of all lists of a script, before a check or a run.
export function refuseRepeatedIds(mutants) {
  const ids = mutants.map(([id]) => id);
  const repeated = [...new Set(ids.filter((id, at) => ids.indexOf(id) !== at))];
  if (repeated.length) throw new Error('Repeated mutant id: ' + repeated.join(', '));
}

// The one argument of a mutation script is --check or --only=<id>. Return the id, or undefined for the full list. CI
// must run the full list, so there --only is refused (#4062).
export function oneMutant(mutants, args = process.argv.slice(2)) {
  if (args.length > 1) throw new Error('Give one argument at most: --check or --only=<id>');
  const [arg] = args;
  if (!args.length || arg === '--check') return undefined;
  if (!arg.startsWith('--only=')) throw new Error('Unknown argument: ' + arg);
  const only = arg.slice('--only='.length);
  if (!mutants.some(([id]) => id === only)) throw new Error('No mutant has the ID ' + only);
  if (process.env.GITHUB_ACTIONS) throw new Error('--only is not a full run, so CI refuses it');
  return only;
}

// A test name is literal text. Escape it before it goes into a pattern: a name with () never matches itself.
export const literal = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Print the output of the test now. The list at the end has only the names.
// Filter complete streams before slicing. A cut can hide the start of a path.
export function survived(mutant, test, { status, signal, stdout, stderr, error }) {
  const line = mutant + (error?.code === 'ETIMEDOUT' ? ' timed out in its named test: ' : ' did not fail its named test: ') + test;
  found.push(line);
  console.error(line + ' (exit ' + (status ?? signal) + ')\n' + clean(stderr ?? '').slice(-1000) + '\n' + clean(stdout ?? '').slice(-1000));
}

// Call this after the last mutant. The error gives exit status 1.
export function refuseSurvivors() {
  if (found.length) throw new Error('Survivors: ' + found.length + '\n' + found.join('\n'));
}

// The unmodified tests must pass before a mutant runs. If they do not, name each failed case with its message
// (#4087). The end of the output alone does not show a case that failed early.
const MOST_CASES = 20;
const cut = (text, most) => text.length > most ? text.slice(0, most) + ' [cut]' : text;
// The log is public: no folder or address before a last slash, and no long random text (an id, a digest, a token).
const clean = (text, name = false) => text.replace(/\x1b\[[0-9;]*m/g, '')
  .split(/([\s'"()])/).map(word => {
    const slash = word.lastIndexOf('/');
    if (slash < 0 || /^(?:\d+\/\d+|(?:application|text|image|audio|video|font|multipart|message|model)\/[\w.+-]+)[,;:.!?]?$/i.test(word)) return word;
    // In titles only, keep two alphabetic words joined by one slash. A relative path of this form also passes.
    if (name && /^[a-z]+\/[a-z]+$/i.test(word)) return word;
    return '[path]/' + word.slice(slash + 1);
  }).join('')
  .replace(/[\w-]{32,}|(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{20,}/g, '[id]');

// Deno writes the message as one line of JSON. Node writes YAML: take the value of "error".
function message(block) {
  const text = block.join('\n').trim();
  try { return String(JSON.parse(text).message); } catch { /* Not the form of Deno. */ }
  const start = block.findIndex(line => /^\s*error: /.test(line));
  if (start < 0) return text;
  const indent = block[start].search(/\S/);
  const next = block.findIndex((line, at) => at > start && line.trim() && line.search(/\S/) <= indent);
  return block.slice(start, next < 0 ? undefined : next).join('\n').replace(/^\s*error: (\|-?\n)?/, '');
}

function failedCases(tap) {
  const lines = tap.split('\n'), cases = [];
  lines.forEach((line, at) => {
    const name = line.match(/^\s*not ok \d+ - (.*)$/)?.[1];
    if (name === undefined) return;
    const end = lines[at + 1]?.trim() === '---' ? lines.findIndex((other, index) => index > at && other.trim() === '...') : at;
    cases.push([name, message(lines.slice(at + 2, end < 0 ? undefined : Math.max(end, at + 2)))]);
  });
  return cases;
}

// Call this with the result of the unmodified tests. The error gives exit status 1.
export function refuseFailedBaseline(tests, { status, signal, stdout, stderr, error }) {
  if (status === 0) return;
  // A launch failure can leave both output pipes unset.
  const cases = failedCases(stdout ?? '');
  const shown = cases.slice(0, MOST_CASES).map(([name, text]) => 'not ok: ' + cut(clean(name, true), 200) + '\n' + cut(clean(text), 800));
  if (cases.length > MOST_CASES) shown.push('and ' + (cases.length - MOST_CASES) + ' more failed cases');
  // A file that does not load has no case, or in Node one case with this text. Show the end of what the run wrote.
  // Limit: with TAP output, Deno writes only "Test failed" to stderr for such a file. Run the file by hand for the reason.
  if (!cases.length || cases.some(([, text]) => text === "'test failed'")) shown.push(clean(stderr ?? '').slice(-1000), clean(stdout ?? '').slice(-1000));
  throw new Error('Unmodified tests failed: ' + tests + ' (exit ' + (error?.code ?? status ?? signal) + '), failed cases: ' +
    cases.length + '\n' + shown.join('\n'));
}
