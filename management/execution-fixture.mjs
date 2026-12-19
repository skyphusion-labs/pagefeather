const mode = process.argv[2];
if (mode === 'wait') {
  setTimeout(() => {}, 10000);
} else if (mode === 'bad') {
  console.log('not json');
} else {
  const code = Number(mode);
  console.log(JSON.stringify({ schema: 1, code, ok: code === 0, command: 'fixture',
    result: {}, ...(code ? { error: { kind: 'fixture' } } : {}) }));
  process.exitCode = code;
}
