const spawn = require('cross-spawn');
const { BaseCommand } = require('../commands/BaseCommand');
const { compactTerminalText, escapeTerminalText, listPageSize } = require('./terminal-format');

const UUID_REGEX = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const CONVERSATION_ROW_REGEX =
  /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\s+([\d.]+\s*(?:B|KB|MB|GB|TB))\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)(?:\s+(.*))?$/i;

/**
 * 解析 `agy conversations list` 输出文本
 * @param {string} output - 命令标准输出
 * @returns {Array<{id: string, size: string, modified: string, modifiedAt: number, status: string, title: string}>}
 */
function parseAntigravityConversationsOutput(output) {
  if (typeof output !== 'string' || !output.trim()) {
    return [];
  }

  const parsed = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = CONVERSATION_ROW_REGEX.exec(line);
    if (!match) {
      continue;
    }

    const [, id, size, modified, status, rawTitle = ''] = match;
    const timestamp = Date.parse(modified.replace(' ', 'T'));
    const modifiedAt = Number.isNaN(timestamp) ? 0 : timestamp;
    parsed.push({
      id,
      size: size.trim(),
      modified,
      modifiedAt,
      status: status.trim(),
      title: rawTitle.trim() || '无标题'
    });
  }

  const unique = new Map();
  for (const item of parsed.sort((a, b) => b.modifiedAt - a.modifiedAt || a.id.localeCompare(b.id))) {
    if (!unique.has(item.id)) {
      unique.set(item.id, item);
    }
  }
  return [...unique.values()];
}

/**
 * 通过 `agy conversations list` 获取保存的历史对话列表（按最近修改时间倒序）
 * @param {Object} [options={}]
 * @param {number} [options.timeoutMs=10000]
 * @returns {Promise<Array>}
 */
async function listAntigravityHistory(options = {}) {
  const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : 10000;

  return new Promise((resolve, reject) => {
    const child = spawn('agy', ['conversations', 'list', '--limit', '0', '--sort', 'age'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // 忽略终止子进程时的异常
      }
      reject(new Error('获取 Antigravity 历史对话超时'));
    }, timeoutMs);

    child.stdout?.on('data', chunk => {
      stdout += chunk.toString();
    });

    child.stderr?.on('data', chunk => {
      stderr += chunk.toString();
    });

    child.on('error', error => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (error.code === 'ENOENT') {
        reject(new Error('找不到 agy 命令\n请确认已安装 Antigravity CLI (https://antigravity.google)'));
      } else {
        reject(new Error(`获取 Antigravity 历史对话失败: ${error.message}`));
      }
    });

    child.on('close', code => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (code === 0) {
        resolve(parseAntigravityConversationsOutput(stdout));
      } else {
        const detail = stderr.trim() || stdout.trim();
        reject(new Error(`获取 Antigravity 历史对话失败 (退出代码: ${code})${detail ? `: ${detail}` : ''}`));
      }
    });
  });
}

/**
 * 检查是否存在可恢复的 Antigravity 历史对话（失败时安全返回 false）
 * @returns {Promise<boolean>}
 */
async function hasAntigravityHistory() {
  try {
    const history = await listAntigravityHistory({ timeoutMs: 3000 });
    return history.length > 0;
  } catch {
    return false;
  }
}

/**
 * 当启动参数包含 `--resume` 时，交互选择要恢复的历史对话
 * @param {Object} config - 供应商配置
 * @param {string[]} launchArgs - 启动参数
 * @returns {Promise<{launchArgs: string[], conversationId: string|null}|null>}
 */
async function selectAntigravityHistory(config, launchArgs = []) {
  if (!launchArgs.includes('--resume')) {
    return { launchArgs: [...launchArgs], conversationId: null };
  }

  const history = await listAntigravityHistory();
  if (!history.length) {
    const error = new Error('没有可用的 Antigravity 历史对话');
    error.code = 'NO_CONVERSATION_FOUND';
    throw error;
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('恢复历史需要交互终端，请交互选择历史或使用 --no-args 新建会话');
  }

  const remainingArgs = launchArgs.filter(arg => arg !== '--resume' && arg !== '--continue');
  const navigation = new BaseCommand();
  let limit = 20;
  let defaultId;

  try {
    while (true) {
      const visible = history.slice(0, limit);
      const choices = visible.map(item => {
        const statusSuffix = item.status && item.status !== 'idle' ? ` [${item.status}]` : '';
        const text = `${item.id.slice(0, 8)} | ${item.modified} | ${item.size}${statusSuffix} | ${escapeTerminalText(item.title)}`;
        return {
          name: compactTerminalText(text),
          value: item.id
        };
      });

      if (history.length > visible.length) {
        choices.push({
          name: `加载更多（已显示 ${visible.length}/${history.length}）`,
          value: 'more'
        });
      }
      choices.push({ name: '新建会话（不恢复历史）', value: 'new' });
      choices.push({ name: '取消', value: null });

      const { conversationId } = await navigation.promptWithESCAndDefault(
        {
          type: 'list',
          name: 'conversationId',
          pageSize: listPageSize(choices.length),
          message: '选择要恢复的 Antigravity 历史对话（按最近修改排序，ESC 取消）',
          default: defaultId || visible[0]?.id || 'new',
          choices
        },
        '',
        null,
        { conversationId: null }
      );
      defaultId = undefined;

      if (conversationId === 'more') {
        defaultId = history[limit]?.id;
        limit += 20;
        continue;
      }
      if (conversationId === 'new') {
        return { launchArgs: remainingArgs, conversationId: null };
      }
      if (!conversationId) {
        return null;
      }

      const selected = history.find(item => item.id === conversationId);
      if (!selected || !UUID_REGEX.test(selected.id)) {
        continue;
      }

      const details = [
        `ID: ${selected.id}`,
        `标题: ${escapeTerminalText(selected.title)}`,
        `最近修改: ${escapeTerminalText(selected.modified)}`,
        `状态: ${escapeTerminalText(selected.status)} | 大小: ${escapeTerminalText(selected.size)}`
      ].join('\n');

      const { confirmed } = await navigation.promptWithESCAndDefault(
        {
          type: 'confirm',
          name: 'confirmed',
          default: false,
          message: `${details}\n目标供应商：「${escapeTerminalText(config.displayName || config.name)}」。确认恢复此历史对话？（否：返回列表；ESC：取消启动）`
        },
        '',
        null,
        { confirmed: null }
      );

      if (confirmed === null) {
        return null;
      }
      if (!confirmed) {
        defaultId = conversationId;
        continue;
      }

      return { launchArgs: remainingArgs, conversationId: selected.id };
    }
  } finally {
    navigation.destroy();
  }
}

module.exports = {
  UUID_REGEX,
  parseAntigravityConversationsOutput,
  listAntigravityHistory,
  hasAntigravityHistory,
  selectAntigravityHistory
};
