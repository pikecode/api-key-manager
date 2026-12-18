const { formatShellAssignment, resolveShell } = require('../src/utils/shell-snippets');

describe('shell snippets', () => {
  test('生成 POSIX shell 安全赋值', () => {
    expect(formatShellAssignment('API_KEY', "a'b", 'zsh')).toBe("export API_KEY='a'\\''b'");
  });

  test('生成 PowerShell 赋值', () => {
    expect(formatShellAssignment('API_KEY', "a'b", 'powershell')).toBe("$env:API_KEY = 'a''b'");
  });

  test('生成 cmd 赋值', () => {
    expect(formatShellAssignment('API_KEY', 'a%b', 'cmd')).toBe('set "API_KEY=a%%b"');
  });

  test('从 shell 路径解析名称', () => {
    expect(resolveShell('/bin/bash')).toBe('bash');
  });
});

test('启动片段清理认证并按 shell 保留 JSON 和模型特殊字符', () => {
  const { formatShellLaunch } = require('../src/utils/shell-snippets');
  const args = ['--settings', '{"modelProvider":""}', '--model', "a'b$()%!"];
  const keys = ['GEMINI_API_KEY', 'AGY_ADC_AUTH'];
  const posix = formatShellLaunch('agy', args, { AGY_ADC_AUTH: 'true' }, keys, 'zsh');
  expect(posix).toContain('unset GEMINI_API_KEY');
  expect(posix).toContain('export AGY_ADC_AUTH=\'true\'');
  expect(posix).toContain('\'{"modelProvider":""}\'');
  const ps = formatShellLaunch('agy', args, {}, keys, 'powershell');
  expect(ps).toContain('Remove-Item Env:GEMINI_API_KEY');
  expect(ps).toContain("'a''b$()%!'");
  const cmd = formatShellLaunch('agy', args, {}, keys, 'cmd');
  expect(Buffer.from(cmd.split(' ').pop(), 'base64').toString('utf16le')).toBe(ps);
});
