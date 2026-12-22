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

// Print the output of the test now. The list at the end has only the names.
export function survived(mutant, test, { status, signal, stdout, stderr, error }) {
  const line = mutant + (error?.code === 'ETIMEDOUT' ? ' timed out in its named test: ' : ' did not fail its named test: ') + test;
  found.push(line);
  console.error(line + ' (exit ' + (status ?? signal) + ')\n' + stderr + stdout.slice(-1000));
}

// Call this after the last mutant. The error gives exit status 1.
export function refuseSurvivors() {
  if (found.length) throw new Error('Survivors: ' + found.length + '\n' + found.join('\n'));
}
