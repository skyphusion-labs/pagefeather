import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('Windows uses the CLI bundled interpreter without a shell', async () => {
  const { azureCliLaunch } = await import('../../bin/azure-cli-launch.mjs');
  const files = new Set(['C:\\Azure CLI\\wbin\\az.cmd', 'C:\\Azure CLI\\python.exe']);
  const launch = azureCliLaunch(['account', 'list'], {
    platform: 'win32', pathValue: 'relative;C:\\Azure CLI\\wbin', isFile: file => files.has(file),
  });
  assert.deepEqual(launch, { file: 'C:\\Azure CLI\\python.exe', args: ['-IBm', 'azure.cli', 'account', 'list'] });
});

test('missing bundled interpreter refuses the Windows launch', async () => {
  const { azureCliLaunch } = await import('../../bin/azure-cli-launch.mjs');
  assert.equal(azureCliLaunch(['login'], {
    platform: 'win32', pathValue: 'C:\\Azure CLI\\wbin',
    isFile: file => file.endsWith('az.cmd'),
  }), null);
});

test('Unix launches az directly', async () => {
  const { azureCliLaunch } = await import('../../bin/azure-cli-launch.mjs');
  assert.deepEqual(azureCliLaunch(['account', 'list'], { platform: 'linux' }), {
    file: 'az', args: ['account', 'list'],
  });
});

test('Windows hosted Azure CLI starts without a shell', {
  skip: process.platform !== 'win32',
}, async () => {
  const { azureCliLaunch } = await import('../../bin/azure-cli-launch.mjs');
  const launch = azureCliLaunch(['version', '--output', 'json', '--only-show-errors']);
  assert.ok(launch, 'Azure CLI MSI launcher and bundled Python must be installed');
  const child = spawnSync(launch.file, launch.args, {
    shell: false, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, AZURE_CORE_COLLECT_TELEMETRY: 'no', AZ_INSTALLER: 'MSI' },
  });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, 'local Azure CLI version command must succeed');
  assert.ok(JSON.parse(child.stdout)['azure-cli']);
});
