const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const { fileURLToPath } = require('url');
const spawn = require('cross-spawn');
const { BaseCommand } = require('../commands/BaseCommand');
const { compactTerminalText, escapeTerminalText, listPageSize } = require('./terminal-format');

const UUID_REGEX = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const CONVERSATION_ROW_REGEX =
  /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\s+([\d.]+\s*(?:B|KB|MB|GB|TB))\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)(?:\s+(.*))?$/i;

function resolveAntigravityDataDir() {
  return path.join(os.homedir(), '.gemini', 'antigravity-cli');
}

/**
 * 将单个 file:// URI 或路径转换为本地目录路径
 * @param {string} uri
 * @returns {string|null}
 */
function decodeWorkspaceUri(uri) {
  if (typeof uri !== 'string') {
    return null;
  }
  const trimmed = uri.trim();
  if (!trimmed) {
    return null;
  }
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      try {
        return decodeURIComponent(trimmed.replace(/^file:\/\//i, ''));
      } catch {
        return trimmed.replace(/^file:\/\//i, '');
      }
    }
  }
  return trimmed;
}

/**
 * 解析 conversation_summaries.workspace_uris JSON 字符串
 * @param {string|string[]} raw
 * @returns {string[]}
 */
function parseWorkspaceUris(raw) {
  let values = [];
  if (Array.isArray(raw)) {
    values = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        values = parsed;
      }
    } catch {
      return [];
    }
  }

  return values.map(decodeWorkspaceUri).filter(Boolean);
}

/**
 * 通过 Node 内置 node:sqlite 只读查询工作区目录映射
 * @param {string} dbPath
 * @returns {Map<string, string[]>|null} 不可用时返回 null
 */
function readWorkspaceMapWithNodeSqlite(dbPath) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch {
    return null;
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare('SELECT conversation_id, workspace_uris FROM conversation_summaries')
      .all();
    const map = new Map();
    for (const row of rows) {
      if (typeof row?.conversation_id !== 'string') continue;
      const workspaces = parseWorkspaceUris(row.workspace_uris);
      if (workspaces.length > 0) {
        map.set(row.conversation_id, workspaces);
      }
    }
    return map;
  } catch {
    return new Map();
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // 忽略关闭只读数据库连接时的异常
      }
    }
  }
}

/**
 * 在不支持 node:sqlite 的 Node 版本上，回退使用 sqlite3 CLI 只读查询
 * @param {string} dbPath
 * @param {number} [timeoutMs=2000]
 * @returns {Promise<Map<string, string[]>>}
 */
function readWorkspaceMapWithSqliteCli(dbPath, timeoutMs = 2000) {
  return new Promise(resolve => {
    const child = spawn(
      'sqlite3',
      ['-readonly', '-json', dbPath, 'SELECT conversation_id, workspace_uris FROM conversation_summaries;'],
      {
        stdio: ['ignore', 'pipe', 'ignore'],
        shell: false
      }
    );

    let stdout = '';
    let settled = false;

    const finish = map => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(map);
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // 忽略终止异常
      }
      finish(new Map());
    }, timeoutMs);

    child.stdout?.on('data', chunk => {
      stdout += chunk.toString();
    });

    child.on('error', () => finish(new Map()));
    child.on('close', code => {
      if (code !== 0 || !stdout.trim()) {
        finish(new Map());
        return;
      }
      try {
        const rows = JSON.parse(stdout);
        const map = new Map();
        if (Array.isArray(rows)) {
          for (const row of rows) {
            if (typeof row?.conversation_id !== 'string') continue;
            const workspaces = parseWorkspaceUris(row.workspace_uris);
            if (workspaces.length > 0) {
              map.set(row.conversation_id, workspaces);
            }
          }
        }
        finish(map);
      } catch {
        finish(new Map());
      }
    });
  });
}

/**
 * 加载 Antigravity 历史对话 ID -> 工作区目录数组映射（只读且失败时平滑降级）
 * @param {Object} [options={}]
 * @param {string} [options.dataDir]
 * @param {number} [options.timeoutMs=2000]
 * @returns {Promise<Map<string, string[]>>}
 */
async function loadAntigravityWorkspaceMap(options = {}) {
  const dataDir = options.dataDir || resolveAntigravityDataDir();
  const dbPath = path.join(dataDir, 'conversation_summaries.db');

  try {
    if (!(await fs.pathExists(dbPath))) {
      return new Map();
    }
  } catch {
    return new Map();
  }

  const viaNodeSqlite = readWorkspaceMapWithNodeSqlite(dbPath);
  if (viaNodeSqlite !== null) {
    return viaNodeSqlite;
  }

  return await readWorkspaceMapWithSqliteCli(dbPath, options.timeoutMs ?? 2000);
}

/**
 * 规范化目录路径（解析符号链接并处理 Windows 大小写）
 * @param {string} directory
 * @returns {Promise<string|null>}
 */
async function normalizeDirectory(directory) {
  if (!directory || !path.isAbsolute(directory)) {
    return null;
  }
  let resolved = path.resolve(directory);
  try {
    resolved = await fs.realpath(resolved);
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) {
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    }
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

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

function fetchAntigravityConversationsRaw(timeoutMs) {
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
 * 通过 `agy conversations list` 获取保存的历史对话列表并附带工作区目录（按最近修改时间倒序）
 * @param {Object} [options={}]
 * @param {number} [options.timeoutMs=10000]
 * @param {string} [options.dataDir]
 * @param {boolean} [options.includeWorkspaces=true]
 * @returns {Promise<Array>}
 */
async function listAntigravityHistory(options = {}) {
  const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : 10000;
  const includeWorkspaces = options.includeWorkspaces !== false;

  const [items, workspaceMap] = await Promise.all([
    fetchAntigravityConversationsRaw(timeoutMs),
    includeWorkspaces ? loadAntigravityWorkspaceMap({ dataDir: options.dataDir }) : Promise.resolve(new Map())
  ]);

  return items.map(item => {
    const workspaces = workspaceMap.get(item.id) || [];
    return {
      ...item,
      workspaces,
      cwd: workspaces[0] || ''
    };
  });
}

/**
 * 检查是否存在可恢复的 Antigravity 历史对话（失败时安全返回 false）
 * @returns {Promise<boolean>}
 */
async function hasAntigravityHistory() {
  try {
    const history = await listAntigravityHistory({ timeoutMs: 3000, includeWorkspaces: false });
    return history.length > 0;
  } catch {
    return false;
  }
}

function formatWorkspaceFolder(cwd) {
  if (!cwd) {
    return '未知目录';
  }
  return path.basename(cwd) || cwd;
}

/**
 * 当启动参数包含 `--resume` 时，交互选择要恢复的历史对话
 * @param {Object} config - 供应商配置
 * @param {string[]} launchArgs - 启动参数
 * @param {Object} [options={}]
 * @returns {Promise<{launchArgs: string[], conversationId: string|null}|null>}
 */
async function selectAntigravityHistory(config, launchArgs = [], options = {}) {
  if (!launchArgs.includes('--resume')) {
    return { launchArgs: [...launchArgs], conversationId: null };
  }

  const history = await listAntigravityHistory(options);
  if (!history.length) {
    const error = new Error('没有可用的 Antigravity 历史对话');
    error.code = 'NO_CONVERSATION_FOUND';
    throw error;
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('恢复历史需要交互终端，请交互选择历史或使用 --no-args 新建会话');
  }

  const remainingArgs = launchArgs.filter(arg => arg !== '--resume' && arg !== '--continue');
  const hasWorkspaceInfo = history.some(item => Boolean(item.cwd));

  let local = history;
  let other = [];
  if (hasWorkspaceInfo) {
    const currentDirectory = await normalizeDirectory(options.cwd || process.cwd());
    const normalizedCache = new Map();
    const resolveNorm = async dir => {
      if (!normalizedCache.has(dir)) {
        normalizedCache.set(dir, await normalizeDirectory(dir));
      }
      return normalizedCache.get(dir);
    };

    local = [];
    other = [];
    for (const item of history) {
      const candidates = item.workspaces && item.workspaces.length ? item.workspaces : (item.cwd ? [item.cwd] : []);
      let matched = false;
      for (const dir of candidates) {
        if (currentDirectory && (await resolveNorm(dir)) === currentDirectory) {
          matched = true;
          break;
        }
      }
      (matched ? local : other).push(item);
    }
  }

  const navigation = new BaseCommand();
  const limits = { local: 20, other: 20 };
  let showOther = false;
  let defaultId;

  try {
    while (true) {
      const group = showOther ? 'other' : 'local';
      const items = showOther ? other : local;
      const visible = items.slice(0, limits[group]);

      const choices = visible.map(item => {
        const statusSuffix = item.status && item.status !== 'idle' ? ` [${item.status}]` : '';
        const folderPart = hasWorkspaceInfo ? `${escapeTerminalText(formatWorkspaceFolder(item.cwd))} | ` : '';
        const text = `${item.id.slice(0, 8)} | ${item.modified} | ${folderPart}${escapeTerminalText(item.title)}${statusSuffix}`;
        return {
          name: compactTerminalText(text),
          value: item.id
        };
      });

      if (items.length > visible.length) {
        choices.push({
          name: `加载更多（已显示 ${visible.length}/${items.length}）`,
          value: 'more'
        });
      }
      choices.push({ name: '新建会话（不恢复历史）', value: 'new' });
      if (hasWorkspaceInfo) {
        if (showOther) {
          choices.push({ name: '返回当前文件夹', value: 'back' });
        } else if (other.length) {
          choices.push({ name: `查看其他项目历史 (${other.length})`, value: 'other' });
        }
      }
      choices.push({ name: '取消', value: null });

      const message = !hasWorkspaceInfo
        ? '选择要恢复的 Antigravity 历史对话（按最近修改排序，ESC 取消）'
        : showOther
          ? '选择其他项目历史（ESC 返回当前文件夹）'
          : local.length
            ? '选择当前文件夹的 Antigravity 历史对话（按最近修改排序，ESC 取消）'
            : '当前文件夹没有历史对话，可新建会话或查看其他项目';

      const { conversationId } = await navigation.promptWithESCAndDefault(
        {
          type: 'list',
          name: 'conversationId',
          pageSize: listPageSize(choices.length),
          message,
          default: defaultId || visible[0]?.id || 'new',
          choices
        },
        '',
        null,
        { conversationId: showOther ? 'back' : null }
      );
      defaultId = undefined;

      if (conversationId === 'more') {
        defaultId = items[limits[group]]?.id;
        limits[group] += 20;
        continue;
      }
      if (conversationId === 'other') {
        showOther = true;
        continue;
      }
      if (conversationId === 'back') {
        showOther = false;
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

      const workspaceDisplay = selected.workspaces?.length
        ? selected.workspaces.map(escapeTerminalText).join(', ')
        : '未知目录';
      const details = [
        `ID: ${selected.id}`,
        `目录: ${workspaceDisplay}`,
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
  resolveAntigravityDataDir,
  decodeWorkspaceUri,
  parseWorkspaceUris,
  readWorkspaceMapWithNodeSqlite,
  readWorkspaceMapWithSqliteCli,
  loadAntigravityWorkspaceMap,
  parseAntigravityConversationsOutput,
  listAntigravityHistory,
  hasAntigravityHistory,
  selectAntigravityHistory
};
