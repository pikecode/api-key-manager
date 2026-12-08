const fs = require('fs-extra');
const path = require('path');
const os = require('os');
const chalk = require('chalk');
const { writeJsonAtomic } = require('./utils/atomic-file');
const { validateAndNormalizeConfigData } = require('./utils/import-validator');
const { validator } = require('./utils/validator');
const { acquireFileLock } = require('./utils/file-lock');
const { withCodexSessionRemoval } = require('./utils/codex-files');
const { filterProvidersByIde, resolveCanonicalIdeName } = require('./utils/ide-registry');

/**
 * @typedef {Object} ProviderConfig
 * @property {string} name - 供应商名称
 * @property {string} displayName - 显示名称
 * @property {string} ideName - IDE 名称 ('claude'、'codex' 或 'antigravity')
 * @property {string} authMode - 认证模式
 * @property {string} authToken - 认证令牌
 * @property {string|null} baseUrl - API 基础 URL
 * @property {Object|null} models - 模型配置
 * @property {string[]} launchArgs - 启动参数
 * @property {boolean} current - 是否为当前供应商
 * @property {number} usageCount - 使用次数
 * @property {string} lastUsed - 最后使用时间
 * @property {string} createdAt - 创建时间
 */

/**
 * @typedef {Object} Config
 * @property {string} version - 配置版本
 * @property {string|null} currentProvider - 当前供应商名称
 * @property {Object.<string, ProviderConfig>} providers - 供应商配置对象
 */

/**
 * 配置管理器
 * 管理 API 供应商配置的加载、保存和操作
 */
class ConfigManager {
  constructor() {
    /** @type {string} 配置文件路径 */
    this.configPath = path.join(os.homedir(), '.akm-config.json');
    /** @type {Config|null} 配置数据 */
    this.config = null;
    /** @type {boolean} 是否已加载 */
    this.isLoaded = false;
    /** @type {Date|null} 最后修改时间 */
    this.lastModified = null;
    this.lastSavedContent = null;
    /** @type {Promise<Config>|null} 加载 Promise，防止并发加载 */
    this.loadPromise = null;
  }

  /**
   * 标准化可选字符串值
   * @private
   * @param {*} value - 输入值
   * @returns {string|null} 标准化后的值
   */
  _normalizeOptionalString(value) {
    if (value === null || value === undefined) {
      return null;
    }
    if (typeof value !== 'string') {
      return null;
    }
    const trimmed = value.trim();
    return trimmed.length === 0 ? null : trimmed;
  }

  /**
   * 获取默认配置
   * @returns {Config} 默认配置对象
   */
  getDefaultConfig() {
    return {
      version: '1.0.0',
      currentProvider: null,
      providers: {}
    };
  }

  /**
   * 加载配置文件
   * @param {boolean} [forceReload=false] - 是否强制重新加载
   * @returns {Promise<Config>} 配置对象
   */
  async load(forceReload = false) {
    // 如果正在加载，等待当前加载完成
    if (this.loadPromise) {
      return await this.loadPromise;
    }

    // 如果已经加载且不是强制重载，直接返回缓存
    if (this.isLoaded && !forceReload) {
      // 检查文件是否被外部修改
      const needsReload = await this.checkIfModified();
      if (!needsReload) {
        return this.config;
      }
    }

    // 创建加载Promise
    this.loadPromise = this._performLoad();
    try {
      const result = await this.loadPromise;
      this.loadPromise = null;
      return result;
    } catch (error) {
      this.loadPromise = null;
      throw error;
    }
  }

  async _performLoad() {
    const release = await acquireFileLock(`${this.configPath}.lock`, '配置正在被其他进程读写，请稍后重试。');
    try {
      if (await fs.pathExists(this.configPath)) {
        // 检查并修复文件权限（仅 Unix 系统）
        await this._checkAndFixPermissions();

        let data;
        try {
          data = await fs.readJSON(this.configPath);
          this.lastSavedContent = JSON.stringify(data);
        } catch {
          // 配置文件损坏，创建备份并重置
          const backupPath = `${this.configPath}.corrupted.${Date.now()}`;
          await fs.copy(this.configPath, backupPath);
          console.log(chalk.yellow('⚠️  配置文件损坏，已备份到:'), backupPath);

          this.config = this.getDefaultConfig();
          await this._performSave(this.config, { skipConflictCheck: true, lockHeld: true });
          this.isLoaded = true;
          return this.config;
        }

        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          // 配置文件被写成非对象内容时，重置为默认配置
          this.config = this.getDefaultConfig();
          await this._performSave(this.config, { skipConflictCheck: true, lockHeld: true });
        } else {
          this.config = validateAndNormalizeConfigData({ ...this.getDefaultConfig(), ...data });
          this._warnAboutInsecureRemoteHttpProviders();
        }

        // 迁移旧的认证模式
        this._migrateAuthModes();
        // 修复 current 标记与 currentProvider 不一致的问题（兼容旧版本写入的脏数据）
        this._syncCurrentFlags();

        const stat = await fs.stat(this.configPath);
        this.lastModified = stat.mtime;
      } else {
        this.config = this.getDefaultConfig();
        await this._performSave(this.config, { skipConflictCheck: true, lockHeld: true });
      }
      this.isLoaded = true;
      return this.config;
    } catch (error) {
      if (error.message.includes('Unexpected end of JSON input')) {
        // 处理空文件或损坏的JSON文件
        this.config = this.getDefaultConfig();
        await this._performSave(this.config, { skipConflictCheck: true, lockHeld: true });
        this.isLoaded = true;
        return this.config;
      }
      console.error(chalk.red('❌ 加载配置失败:'), error.message);
      throw error;
    } finally {
      await release();
    }
  }

  async _checkAndFixPermissions() {
    // Windows 不支持 Unix 文件权限
    if (process.platform === 'win32') {
      return;
    }

    try {
      const stat = await fs.stat(this.configPath);
      const mode = stat.mode & 0o777;

      // 检查权限是否为 600 (仅所有者可读写) 或 400 (仅所有者可读)
      if (mode !== 0o600 && mode !== 0o400) {
        console.log(
          chalk.yellow('⚠️  配置文件权限不安全:'),
          mode.toString(8),
          chalk.gray('建议: 0600')
        );

        try {
          await fs.chmod(this.configPath, 0o600);
          console.log(chalk.green('✅ 已自动修复文件权限为: 0600'));
        } catch {
          console.log(chalk.red('❌ 无法自动修复权限，请手动执行:'));
          console.log(chalk.gray(`   chmod 600 ${this.configPath}`));
        }
      }
    } catch {
      // 忽略权限检查错误，不影响主流程
    }
  }

  _warnAboutInsecureRemoteHttpProviders() {
    for (const [name, provider] of Object.entries(this.config.providers || {})) {
      if (!validator.isInsecureRemoteHttp(provider.baseUrl)) {
        continue;
      }

      const providerName = provider.displayName || name;
      console.log(
        chalk.yellow(
          `⚠️  供应商 "${providerName}" 使用远程 HTTP，Token 将以明文传输: ${provider.baseUrl}`
        )
      );
    }
  }

  _migrateAuthModes() {
    // 迁移旧配置以保持向后兼容
    if (this.config.providers) {
      Object.keys(this.config.providers).forEach(key => {
        const provider = this.config.providers[key];

        // 迁移旧的 api_token 模式到新的 auth_token 模式
        if (provider.authMode === 'api_token') {
          provider.authMode = 'auth_token';
        }

        // 为旧配置添加 ideName 字段（历史兼容性字段，默认为 'claude'）
        if (!provider.ideName) {
          provider.ideName = 'claude';
        }
      });
    }
  }

  async checkIfModified() {
    try {
      if (!this.lastModified || !(await fs.pathExists(this.configPath))) {
        return true;
      }
      const stat = await fs.stat(this.configPath);
      return stat.mtime.getTime() !== this.lastModified.getTime();
    } catch {
      return true; // 出错时重新加载
    }
  }

  async save(config = this.config) {
    // 确保配置已加载
    await this.ensureLoaded();
    return await this._performSave(config);
  }

  async _performSave(config = this.config, options = {}) {
    const release = options.lockHeld ? null : await acquireFileLock(`${this.configPath}.lock`, '配置正在被其他进程保存，请稍后重试。');
    try {
      const normalizedConfig = validateAndNormalizeConfigData(config);
      if (!options.skipConflictCheck) {
        await this._assertConfigUnchanged();
      }
      await writeJsonAtomic(this.configPath, normalizedConfig, { spaces: 2, mode: 0o600 });
      this.config = normalizedConfig;
      this.lastSavedContent = JSON.stringify(normalizedConfig);

      // 更新最后修改时间
      const stat = await fs.stat(this.configPath);
      this.lastModified = stat.mtime;
      return true;
    } catch (error) {
      console.error(chalk.red('❌ 保存配置失败:'), error.message);
      throw error;
    } finally {
      if (release) await release();
    }
  }

  async _assertConfigUnchanged() {
    if (!this.lastModified) {
      return;
    }

    if (!(await fs.pathExists(this.configPath))) {
      throw new Error('配置文件已被其他进程删除，请重新执行当前操作');
    }

    const stat = await fs.stat(this.configPath);
    if (stat.mtime.getTime() !== this.lastModified.getTime() ||
        (this.lastSavedContent !== null && JSON.stringify(await fs.readJSON(this.configPath)) !== this.lastSavedContent)) {
      throw new Error('配置文件已被其他进程修改，请重新执行当前操作以避免覆盖最新配置');
    }
  }

  // 确保配置已加载的辅助方法
  async ensureLoaded() {
    if (!this.isLoaded) {
      await this.load();
    }
  }

  _syncCurrentFlags() {
    if (!this.config || !this.config.providers) {
      return;
    }

    const current = this.config.currentProvider;
    const providers = this.config.providers;
    const keys = Object.keys(providers);

    // 创建新的 providers 对象，不直接修改原对象
    const updatedProviders = {};

    if (current && providers[current]) {
      keys.forEach(key => {
        updatedProviders[key] = {
          ...providers[key],
          current: key === current
        };
      });
    } else {
      keys.forEach(key => {
        updatedProviders[key] = {
          ...providers[key],
          current: false
        };
      });
    }

    // 只在最外层更新 config
    this.config = {
      ...this.config,
      providers: updatedProviders
    };
  }

  async addProvider(name, providerConfig) {
    await this.ensureLoaded();

    const existing = this.config.providers[name];
    const now = new Date().toISOString();

    const ideName = resolveCanonicalIdeName(providerConfig.ideName) || existing?.ideName || 'claude';
    const isCodex = ideName === 'codex';
    const isAntigravity = ideName === 'antigravity';

    const baseUrl = this._normalizeOptionalString(
      providerConfig.baseUrl !== undefined ? providerConfig.baseUrl : existing?.baseUrl
    );

    const authToken =
      providerConfig.authToken !== undefined ? providerConfig.authToken : existing?.authToken;

    const launchArgs = Array.isArray(providerConfig.launchArgs)
      ? providerConfig.launchArgs
      : existing?.launchArgs || [];

    // 处理别名
    const alias =
      providerConfig.alias !== undefined
        ? this._normalizeOptionalString(providerConfig.alias)
        : existing?.alias || null;

    // 创建新的 provider 对象
    const newProvider = {
      name,
      displayName: providerConfig.displayName || existing?.displayName || name,
      alias,
      ideName,
      baseUrl,
      authToken,
      launchArgs,
      lastUsedArgs: existing?.lastUsedArgs || null,
      createdAt: existing?.createdAt || now,
      lastUsed: existing?.lastUsed || now,
      usageCount: existing?.usageCount || 0,
      current: Boolean(existing?.current || this.config.currentProvider === name)
    };

    // 按 IDE 类型设置专属字段
    if (isCodex) {
      // Codex 支持 authMode（api_key 或 chatgpt_login）
      const authMode = providerConfig.authMode || existing?.authMode || null;
      newProvider.authMode = authMode;
      newProvider.models = null;
    } else if (isAntigravity) {
      const authMode = providerConfig.authMode || existing?.authMode || 'api_key';
      const primaryModel =
        providerConfig.primaryModel !== undefined
          ? this._normalizeOptionalString(providerConfig.primaryModel)
          : (existing?.models?.primary ?? null);
      newProvider.authMode = authMode;
      if (authMode !== 'api_key') {
        newProvider.baseUrl = null;
        newProvider.authToken = null;
      }
      newProvider.models = primaryModel ? { primary: primaryModel, smallFast: null } : null;
    } else {
      const authMode = providerConfig.authMode || existing?.authMode || 'api_key';
      const primaryModel =
        providerConfig.primaryModel !== undefined
          ? providerConfig.primaryModel
          : (existing?.models?.primary ?? null);
      const smallFastModel =
        providerConfig.smallFastModel !== undefined
          ? providerConfig.smallFastModel
          : (existing?.models?.smallFast ?? null);

      newProvider.compatibility = providerConfig.compatibility !== undefined
        ? providerConfig.compatibility
        : (existing?.compatibility || { thinkingMode: 'default' });
      newProvider.authMode = authMode;
      newProvider.models = {
        primary: primaryModel,
        smallFast: smallFastModel
      };
    }

    // 如果是第一个供应商或设置为默认，则设为当前供应商
    const shouldSetCurrent =
      (!existing && Object.keys(this.config.providers).length === 0) || providerConfig.setAsDefault;

    let newCurrentProvider = this.config.currentProvider;
    if (shouldSetCurrent) {
      newCurrentProvider = name;
      newProvider.lastUsed = now;
    }

    // 使用不可变方式更新 config
    const nextConfig = {
      ...this.config,
      currentProvider: newCurrentProvider,
      providers: {
        ...this.config.providers,
        [name]: newProvider
      }
    };

    // 保证 current 标记与 currentProvider 一致，避免出现多个 current 或丢失 current 的情况
    for (const key of Object.keys(nextConfig.providers)) {
      nextConfig.providers[key] = { ...nextConfig.providers[key], current: key === nextConfig.currentProvider };
    }

    return await this.save(nextConfig);
  }

  async removeProvider(name) {
    await this.ensureLoaded();

    if (!this.config.providers[name]) {
      throw new Error(`供应商 '${name}' 不存在\n使用 'akm list' 查看所有已配置的供应商`);
    }

    const provider = this.config.providers[name];
    const previousConfig = this.config;
    // 创建新的 providers 对象，排除要删除的供应商
    const remainingProviders = { ...this.config.providers };
    delete remainingProviders[name];

    // 如果删除的是当前供应商，清空当前供应商
    const newCurrentProvider =
      this.config.currentProvider === name ? null : this.config.currentProvider;

    // 使用不可变方式更新 config
    const nextConfig = {
      ...this.config,
      currentProvider: newCurrentProvider,
      providers: remainingProviders
    };

    const saveRemoval = () => this.save(nextConfig);
    try {
      if (provider.ideName === 'codex' && provider.authMode === 'chatgpt_login') {
        return await withCodexSessionRemoval(name, saveRemoval);
      }
      return await saveRemoval();
    } catch (error) {
      this.config = previousConfig;
      throw error;
    }
  }

  async activateProvider(name, lastUsedArgs = []) {
    await this.ensureLoaded();

    if (!this.config.providers[name]) {
      throw new Error(`供应商 '${name}' 不存在\n使用 'akm list' 查看所有已配置的供应商`);
    }

    const now = new Date().toISOString();
    const updatedProviders = {};
    Object.keys(this.config.providers).forEach(key => {
      const p = this.config.providers[key];
      if (key === name) {
        updatedProviders[key] = {
          ...p,
          current: true,
          lastUsed: now,
          lastUsedArgs,
          usageCount: (p.usageCount || 0) + 1
        };
      } else {
        updatedProviders[key] = { ...p, current: false };
      }
    });

    const nextConfig = { ...this.config, currentProvider: name, providers: updatedProviders };
    return await this.save(nextConfig);
  }

  async setCurrentProvider(name) {
    await this.ensureLoaded();

    if (!this.config.providers[name]) {
      throw new Error(`供应商 '${name}' 不存在\n使用 'akm list' 查看所有已配置的供应商`);
    }

    const now = new Date().toISOString();

    // 创建新的 providers 对象，重置所有 current 状态
    const updatedProviders = {};
    Object.keys(this.config.providers).forEach(key => {
      updatedProviders[key] = {
        ...this.config.providers[key],
        current: key === name,
        lastUsed: key === name ? now : this.config.providers[key].lastUsed
      };
    });

    // 使用不可变方式更新 config
    const nextConfig = {
      ...this.config,
      currentProvider: name,
      providers: updatedProviders
    };

    return await this.save(nextConfig);
  }

  /**
   * 更新供应商的上次使用启动参数
   * @param {string} name - 供应商名称
   * @param {string[]} args - 启动参数数组
   * @returns {Promise<void>}
   */
  async updateLastUsedArgs(name, args) {
    await this.ensureLoaded();

    if (!this.config.providers[name]) {
      throw new Error(`供应商 '${name}' 不存在`);
    }

    const now = new Date().toISOString();
    const provider = this.config.providers[name];

    // 创建更新后的 provider 对象
    const updatedProvider = {
      ...provider,
      lastUsedArgs: args,
      lastUsed: now,
      usageCount: (provider.usageCount || 0) + 1
    };

    // 使用不可变方式更新 config
    const nextConfig = {
      ...this.config,
      providers: {
        ...this.config.providers,
        [name]: updatedProvider
      }
    };

    return await this.save(nextConfig);
  }

  /**
   * 记录供应商使用会话
   * @param {string} name - 供应商名称
   * @param {number} durationMs - 使用时长（毫秒）
   */
  async recordUsageSession(name, durationMs = 0) {
    await this.ensureLoaded();

    if (!this.config.providers[name]) {
      throw new Error(`供应商 '${name}' 不存在`);
    }

    const provider = this.config.providers[name];
    const now = new Date().toISOString();

    // 初始化或更新统计数据
    const existingStats = provider.stats || {
      totalSessions: 0,
      totalDurationMs: 0,
      averageDurationMs: 0,
      lastSessionDuration: 0,
      firstUsed: now
    };

    const newTotalSessions = (existingStats.totalSessions || 0) + 1;
    const newTotalDurationMs = (existingStats.totalDurationMs || 0) + durationMs;

    const updatedStats = {
      ...existingStats,
      totalSessions: newTotalSessions,
      totalDurationMs: newTotalDurationMs,
      lastSessionDuration: durationMs,
      averageDurationMs: Math.round(newTotalDurationMs / newTotalSessions)
    };

    // 创建更新后的 provider 对象
    const updatedProvider = {
      ...provider,
      stats: updatedStats,
      lastUsed: now
    };

    // 使用不可变方式更新 config
    const nextConfig = {
      ...this.config,
      providers: {
        ...this.config.providers,
        [name]: updatedProvider
      }
    };

    return await this.save(nextConfig);
  }

  /**
   * 获取使用统计信息
   * @param {string|null} name - 供应商名称，null 表示获取所有
   * @returns {Object} 统计信息
   */
  getUsageStats(name = null) {
    if (!this.isLoaded) {
      throw new Error('配置未加载，请先调用 load() 方法');
    }

    if (name) {
      const provider = this.getProvider(name);
      if (!provider) {
        return null;
      }
      return {
        name: provider.name,
        displayName: provider.displayName,
        usageCount: provider.usageCount || 0,
        lastUsed: provider.lastUsed || null,
        stats: provider.stats || null
      };
    }

    // 返回所有供应商的统计
    const allStats = Object.entries(this.config.providers).map(([name, provider]) => ({
      name,
      displayName: provider.displayName,
      usageCount: provider.usageCount || 0,
      lastUsed: provider.lastUsed || null,
      stats: provider.stats || null
    }));

    // 按使用次数降序排序
    return allStats.sort((a, b) => (b.usageCount || 0) - (a.usageCount || 0));
  }

  /**
   * 获取智能推荐的供应商列表
   * @param {Object} options - 选项
   * @param {number} options.limit - 返回数量限制
   * @param {string|null} options.filter - 过滤器 ('codex', 'claude', 'antigravity', 或 null)
   * @returns {Array} 推荐的供应商列表
   */
  getRecommendedProviders(options = {}) {
    if (!this.isLoaded) {
      throw new Error('配置未加载，请先调用 load() 方法');
    }

    const { limit = 5, filter = null } = options;
    const providers = filterProvidersByIde(this.listProviders(), filter);

    // 计算推荐分数
    const scoredProviders = providers.map(provider => {
      let score = 0;

      // 使用次数权重 (40%)
      const usageCount = provider.usageCount || 0;
      score += usageCount * 0.4;

      // 最近使用时间权重 (30%)
      if (provider.lastUsed) {
        const daysSinceLastUse =
          (Date.now() - new Date(provider.lastUsed).getTime()) / (1000 * 60 * 60 * 24);
        // 越近使用分数越高，超过30天分数衰减
        const recencyScore = Math.max(0, 30 - daysSinceLastUse) / 30;
        score += recencyScore * 30;
      }

      // 会话平均时长权重 (20%)
      if (provider.stats?.averageDurationMs) {
        // 平均使用时长越长，说明使用越频繁，最高20分
        const avgMinutes = provider.stats.averageDurationMs / (1000 * 60);
        const durationScore = Math.min(avgMinutes / 60, 1) * 20; // 最多1小时算满分
        score += durationScore;
      }

      // 总会话数权重 (10%)
      if (provider.stats?.totalSessions) {
        score += Math.min(provider.stats.totalSessions / 10, 1) * 10;
      }

      return {
        ...provider,
        recommendScore: Math.round(score * 100) / 100
      };
    });

    // 按推荐分数降序排序并限制数量
    return scoredProviders.sort((a, b) => b.recommendScore - a.recommendScore).slice(0, limit);
  }

  getProvider(name) {
    // 同步方法，但需要先确保配置已加载
    if (!this.isLoaded) {
      throw new Error('配置未加载，请先调用 load() 方法');
    }
    return this.config.providers[name];
  }

  /**
   * 通过名称或别名获取供应商
   * @param {string} nameOrAlias - 供应商名称或别名
   * @returns {ProviderConfig|null} 供应商配置对象，未找到返回 null
   */
  getProviderByNameOrAlias(nameOrAlias) {
    // 同步方法，但需要先确保配置已加载
    if (!this.isLoaded) {
      throw new Error('配置未加载，请先调用 load() 方法');
    }

    // 先尝试按名称查找
    if (this.config.providers[nameOrAlias]) {
      return this.config.providers[nameOrAlias];
    }

    // 再尝试按别名查找
    const providerEntry = Object.entries(this.config.providers).find(
      ([_, provider]) =>
        provider.alias && provider.alias.toLowerCase() === nameOrAlias.toLowerCase()
    );

    return providerEntry ? providerEntry[1] : null;
  }

  listProviders() {
    // 同步方法，但需要先确保配置已加载
    if (!this.isLoaded) {
      throw new Error('配置未加载，请先调用 load() 方法');
    }
    return Object.keys(this.config.providers).map(name => ({
      name,
      ...this.config.providers[name]
    }));
  }

  getCurrentProvider() {
    // 同步方法，但需要先确保配置已加载
    if (!this.isLoaded) {
      throw new Error('配置未加载，请先调用 load() 方法');
    }
    if (!this.config.currentProvider) {
      return null;
    }
    return this.getProvider(this.config.currentProvider);
  }

  async reset() {
    await this.ensureLoaded();
    return await this.save(this.getDefaultConfig());
  }
}

// 单例实例
const configManager = new ConfigManager();

module.exports = { ConfigManager, configManager };
