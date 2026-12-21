import { statSync } from 'node:fs';
import { win32 } from 'node:path';

function regularFile(file) {
  try { return statSync(file).isFile(); } catch { return false; }
}

// The Windows MSI launcher uses the Python beside wbin, with these fixed
// arguments. Launch that executable directly so cmd.exe never parses argv.
export function azureCliLaunch(args, {
  platform = process.platform, pathValue = process.env.PATH, isFile = regularFile,
} = {}) {
  if (platform !== 'win32') return { file: 'az', args };
  for (const directory of (pathValue || '').split(';')) {
    const dir = directory.replace(/^"(.*)"$/, '$1');
    // Reject drive-relative and current-drive paths.
    if (!/^[a-z]:[\\/]/i.test(dir) && !/^\\\\[^\\]+\\[^\\]+/.test(dir)) continue;
    const launcher = win32.join(dir, 'az.cmd');
    if (!isFile(launcher)) continue;
    const python = win32.resolve(dir, '..', 'python.exe');
    if (!isFile(python)) return null;
    return { file: python, args: ['-IBm', 'azure.cli', ...args] };
  }
  return null;
}
