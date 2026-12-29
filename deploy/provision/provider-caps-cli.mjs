// The bash and Python door to provider-caps.mjs (#1721): node provider-caps-cli.mjs <cmd> <arg>
//   check-provider <p>   prints provider-ok and exits 0 when p is in the set; else exit 2 (names the set)
//   check-mode <v>       prints mode-ok and exits 0 when v passes sqlModeOk; else exit 2 (names the list)
//   mode-for <p>         prints mode:<the provider's sql_mode> (the part after the colon may be empty)
//   triggers <p>         prints 1 or 0
//   default-mode         (#4514) prints mode:<the sql_mode of a new approach A site>
//   provider-from-host <h>      (#1766) prints host-provider:<name> for a host with a known suffix, host-provider: for none
//   resolve-provider <p> <h>    (#1766) prints resolved:<p> when the stated provider agrees with the host's; exit 2 on a disagreement
//   anything else        exit 2
// This file is a script and nothing else: it has no "am I the main module" test, so it always runs, from any path (a
// space, a symlink). A caller must read the positive word above on stdout, not only exit 0: silence is a refusal.
import { PROVIDER_NAMES, WP_SQL_MODE, managedMysqlOrigin, providerCaps, providerFromHost, providerSqlMode, resolveProvider, sqlModeOk, sqlModeRefusal } from './provider-caps.mjs';

const [cmd, arg = '', arg2 = ''] = process.argv.slice(2);
const noProvider = () => { console.error(`provider must be one of: ${PROVIDER_NAMES.join(' ')} (got ${JSON.stringify(arg.slice(0, 40))})`); process.exit(2); };
if (cmd === 'check-provider') {
  if (!providerCaps(arg)) noProvider();
  process.stdout.write('provider-ok\n');
} else if (cmd === 'default-mode') {
  process.stdout.write(`mode:${WP_SQL_MODE}\n`);
} else if (cmd === 'mode-for') {
  if (!providerCaps(arg)) noProvider();
  process.stdout.write(`mode:${providerSqlMode(arg)}\n`);
} else if (cmd === 'triggers') {
  const c = providerCaps(arg);
  if (!c) noProvider();
  process.stdout.write(c.triggers ? '1\n' : '0\n');
} else if (cmd === 'provider-from-host') {
  process.stdout.write(`host-provider:${providerFromHost(arg) || ''}\n`);
} else if (cmd === 'resolve-provider') {
  try { process.stdout.write(`resolved:${resolveProvider(arg, arg2) || ''}\n`); } catch (e) { console.error(e.message); process.exit(2); }
} else if (cmd === 'managed-mysql') {
  try {
    const { mtls } = managedMysqlOrigin(arg, arg2, process.argv[5], process.argv[6]);
    process.stdout.write(`sslmode:${mtls.sslmode}\n`);
  } catch (e) { console.error(e.message); process.exit(2); }
} else if (cmd === 'check-mode') {
  if (!sqlModeOk(arg)) { console.error(sqlModeRefusal(arg)); process.exit(2); }
  process.stdout.write('mode-ok\n');
} else {
  console.error('usage: provider-caps-cli.mjs check-provider <p> | default-mode | mode-for <p> | triggers <p> | check-mode <v> | provider-from-host <h> | resolve-provider <p> <h>');
  process.exit(2);
}
