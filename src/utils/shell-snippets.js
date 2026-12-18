const path = require('path');

function resolveShell(shell = process.env.SHELL) {
  if (shell) {
    return path.basename(shell).toLowerCase();
  }
  return process.platform === 'win32' ? 'cmd' : 'sh';
}

function quotePosix(value) {
  const escaped = String(value).replace(/'/g, String.raw`'\''`);
  return `'${escaped}'`;
}

function quotePowerShell(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function formatShellAssignment(name, value, shell = resolveShell()) {
  const normalizedShell = resolveShell(shell);
  if (normalizedShell === 'cmd' || normalizedShell === 'cmd.exe') {
    return `set "${name}=${String(value).replace(/["%]/g, char => `%${char}`)}"`;
  }

  if (normalizedShell === 'powershell' || normalizedShell === 'pwsh') {
    return `$env:${name} = ${quotePowerShell(value)}`;
  }

  return `export ${name}=${quotePosix(value)}`;
}

function formatShellLaunch(command, args, env, clearKeys, shell = resolveShell()) {
  const normalizedShell = resolveShell(shell);
  // CMD 用编码后的 PowerShell 脚本传递参数，避免 JSON 引号及 %、! 被 CMD 展开。
  if (normalizedShell === 'cmd' || normalizedShell === 'cmd.exe') {
    const script = formatShellLaunch(command, args, env, clearKeys, 'powershell');
    return `powershell.exe -NoProfile -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`;
  }
  const powershell = ['powershell', 'pwsh', 'powershell.exe', 'pwsh.exe'].includes(normalizedShell);
  const quote = powershell ? quotePowerShell : quotePosix;
  const lines = clearKeys.map(key => powershell
    ? `Remove-Item Env:${key} -ErrorAction SilentlyContinue` : `unset ${key}`);
  for (const key of clearKeys) {
    if (env[key] !== undefined) lines.push(formatShellAssignment(key, env[key], powershell ? 'powershell' : normalizedShell));
  }
  lines.push(`${powershell ? '& ' : ''}${[command, ...args].map(quote).join(' ')}`);
  return lines.join('\n');
}

module.exports = { resolveShell, formatShellAssignment, formatShellLaunch };
