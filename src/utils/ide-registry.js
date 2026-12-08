/**
 * IDE 元数据与过滤辅助模块
 * 统一管理 Claude Code、Codex CLI 与 Antigravity CLI (agy) 的标识、名称与展示标签
 */

const { IDE_NAMES, IDE_DISPLAY_NAMES } = require('../constants');

const SUPPORTED_IDES = Object.freeze([
  IDE_NAMES.CLAUDE,
  IDE_NAMES.CODEX,
  IDE_NAMES.ANTIGRAVITY
]);

const IDE_ALIAS_MAP = Object.freeze({
  claude: IDE_NAMES.CLAUDE,
  'claude-code': IDE_NAMES.CLAUDE,
  codex: IDE_NAMES.CODEX,
  'codex-cli': IDE_NAMES.CODEX,
  antigravity: IDE_NAMES.ANTIGRAVITY,
  'antigravity-cli': IDE_NAMES.ANTIGRAVITY,
  agy: IDE_NAMES.ANTIGRAVITY,
  gemini: IDE_NAMES.ANTIGRAVITY,
  google: IDE_NAMES.ANTIGRAVITY
});

/**
 * 解析并映射已知的 IDE 名称及别名，不识别时返回 null
 * @param {*} ideName
 * @returns {'claude'|'codex'|'antigravity'|null}
 */
function resolveCanonicalIdeName(ideName) {
  if (typeof ideName !== 'string') {
    return null;
  }
  const key = ideName.trim().toLowerCase();
  return IDE_ALIAS_MAP[key] || null;
}

/**
 * 规范化 IDE 名称，兼容布尔值 isCodex 与缺省历史配置
 * @param {string|boolean|null|undefined} ideName
 * @returns {'claude'|'codex'|'antigravity'}
 */
function normalizeIdeName(ideName) {
  if (ideName === true) {
    return IDE_NAMES.CODEX;
  }
  const canonical = resolveCanonicalIdeName(ideName);
  if (canonical) {
    return canonical;
  }
  return IDE_NAMES.CLAUDE;
}

/**
 * 从 CLI 选项解析 IDE 过滤器
 * @param {Object} options
 * @returns {'claude'|'codex'|'antigravity'|null}
 */
function resolveIdeFilter(options = {}) {
  if (options.codex) return IDE_NAMES.CODEX;
  if (options.agy || options.antigravity) return IDE_NAMES.ANTIGRAVITY;
  if (options.claude) return IDE_NAMES.CLAUDE;
  return null;
}

/**
 * 判断供应商是否匹配指定 IDE 过滤器
 * @param {Object} provider
 * @param {string|null} filter
 * @returns {boolean}
 */
function matchesIdeFilter(provider, filter) {
  if (!filter) return true;
  if (!provider) return false;
  return normalizeIdeName(provider.ideName) === normalizeIdeName(filter);
}

/**
 * 按 IDE 过滤器筛选供应商列表
 * @param {Array} providers
 * @param {string|null} filter
 * @returns {Array}
 */
function filterProvidersByIde(providers, filter) {
  if (!filter) return providers;
  const target = normalizeIdeName(filter);
  return providers.filter(provider => provider && normalizeIdeName(provider.ideName) === target);
}

/**
 * 获取 IDE 显示名称
 * @param {string|boolean|null|undefined} ideName
 * @returns {string}
 */
function getIdeDisplayName(ideName) {
  const normalized = normalizeIdeName(ideName);
  return IDE_DISPLAY_NAMES[normalized] || IDE_DISPLAY_NAMES.claude;
}

/**
 * 获取过滤器标题后缀，如 " (Antigravity CLI)"
 * @param {string|null} filter
 * @returns {string}
 */
function getIdeTitleSuffix(filter) {
  if (!filter) return '';
  return ` (${getIdeDisplayName(filter)})`;
}

/**
 * 获取带颜色的 IDE 标签
 * @param {string|boolean|null|undefined} ideName
 * @param {Object} chalk
 * @returns {string}
 */
function getIdeTag(ideName, chalk) {
  const normalized = normalizeIdeName(ideName);
  if (normalized === IDE_NAMES.CODEX) {
    return chalk.cyan('[Codex]');
  }
  if (normalized === IDE_NAMES.ANTIGRAVITY) {
    return chalk.blue('[Agy]');
  }
  return chalk.magenta('[Claude]');
}

module.exports = {
  SUPPORTED_IDES,
  IDE_ALIAS_MAP,
  resolveCanonicalIdeName,
  normalizeIdeName,
  resolveIdeFilter,
  matchesIdeFilter,
  filterProvidersByIde,
  getIdeDisplayName,
  getIdeTitleSuffix,
  getIdeTag
};
