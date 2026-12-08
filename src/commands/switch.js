/**
 * Environment Switcher Command
 * 供应商切换和管理的主命令
 * @module commands/switch
 */

const inquirer = require('inquirer');
const chalk = require('chalk');
const Choices = require('inquirer/lib/objects/choices');
const { configManager } = require('../config');
const { Logger } = require('../utils/logger');
const { UIHelper } = require('../utils/ui-helper');
const { BaseCommand } = require('./BaseCommand');
const { ProviderStatusChecker } = require('../utils/provider-status-checker');
const { StatusHelper } = require('./switch/status-helper');
const { LaunchArgsHelper } = require('./switch/launch-args-helper');
const { ProviderChoicesHelper } = require('./switch/provider-choices-helper');
const { ensureClaudeSettingsCompatibility } = require('./switch/claude-settings-compatibility');
const { launchProviderProcess, markProviderAsCurrent, getLatestProvider } = require('./switch/provider-launcher');
const { ProviderManager } = require('./switch/provider-manager');
const { listPageSize } = require('../utils/terminal-format');
const {
  normalizeIdeName,
  filterProvidersByIde,
  getIdeDisplayName,
  getIdeTitleSuffix
} = require('../utils/ide-registry');

/**
 * 环境切换器类
 * 提供交互式界面用于选择、切换、管理和启动 API 供应商
 * @extends BaseCommand
 */
class EnvSwitcher extends BaseCommand {
  constructor() {
    super();
    this.configManager = configManager;
    this.statusChecker = new ProviderStatusChecker();
    this.latestStatusMap = {};
    this.currentPromptContext = null;
    this.activeStatusRefresh = null;
    this.filter = null;
    this.filteredProviders = null;
    this.forceRelogin = false;
    this._refreshTimer = null;
    this.providerManager = new ProviderManager(this);
  }

  _renderPage(options) {
    const { title, icon, hints, content } = options;

    this.clearScreen();

    if (title) {
      console.log(UIHelper.createTitle(title, icon || UIHelper.icons.info));
      console.log();
    }

    if (hints) {
      console.log(UIHelper.createHintLine(hints));
      console.log();
    }

    if (content) {
      if (typeof content === 'function') {
        content();
      } else {
        console.log(content);
      }
      console.log();
    }
  }

  _getPageSize(itemCount) {
    return listPageSize(itemCount);
  }

  async validateProvider(providerName) {
    await this.configManager.load();

    // 先尝试按名称查找，再尝试按别名查找
    let provider = this.configManager.getProvider(providerName);
    if (!provider) {
      provider = this.configManager.getProviderByNameOrAlias(providerName);
    }

    if (!provider) {
      throw new Error(`供应商 '${providerName}' 不存在\n使用 'akm list' 查看所有已配置的供应商`);
    }

    return provider;
  }

  async showLaunchArgsSelection(providerName) {
    try {
      this.clearScreen();
      const provider = await this.validateProvider(providerName);
      const ideName = normalizeIdeName(provider.ideName);
      const isCodex = ideName === 'codex';

      // Codex 和 Antigravity 动态检测历史对话可用性，Claude Code 让用户自由选择
      let availableArgs;
      if (isCodex) {
        const { getCodexLaunchArgsWithHistory } = require('../utils/launch-args');
        availableArgs = await getCodexLaunchArgsWithHistory(true);
      } else if (ideName === 'antigravity') {
        const { getAntigravityLaunchArgsWithHistory } = require('../utils/launch-args');
        availableArgs = await getAntigravityLaunchArgsWithHistory(true);
      } else {
        availableArgs = LaunchArgsHelper.getAvailableLaunchArgs(ideName);
      }

      const defaultLaunchArgs = Array.isArray(provider.lastUsedArgs) && provider.lastUsedArgs.length > 0
        ? provider.lastUsedArgs
        : (Array.isArray(provider.launchArgs) ? provider.launchArgs : []);

      const mergedArgs = LaunchArgsHelper.mergeArgsWithDefaults(availableArgs, defaultLaunchArgs);
      const ideDisplayName = LaunchArgsHelper.getIDEDisplayName(ideName);

      this._renderPage({
        title: '启动配置',
        icon: UIHelper.icons.launch,
        hints: [
          ['空格', '切换选中'],
          ['A', '全选'],
          ['I', '反选'],
          ['Enter', `启动 ${ideDisplayName}`],
          ['ESC', '返回供应商选择']
        ],
        content: () => console.log(UIHelper.createCard('供应商', UIHelper.formatProvider(provider), UIHelper.icons.info))
      });

      // 显示启动参数选择界面
      const choices = [
        {
          type: 'checkbox',
          name: 'selectedArgs',
          message: '选择启动参数:',
          choices: LaunchArgsHelper.formatArgsForDisplay(mergedArgs, UIHelper)
        }
      ];

      let answers;
      try {
        answers = await this.promptWithESC(choices, '返回供应商选择', () => {
          Logger.info('返回供应商选择');
        });
      } catch (error) {
        if (this.isEscCancelled(error)) {
          return await this.showProviderSelection();
        }
        throw error;
      }

      // 检查互斥参数
      const conflictError = LaunchArgsHelper.validateArgsConflict(answers.selectedArgs, availableArgs);
      if (conflictError) {
        Logger.warning(conflictError);
        return await this.showLaunchArgsSelection(providerName);
      }

      await this.launchProvider(provider, answers.selectedArgs);

    } catch (error) {
      await this.handleError(error, '选择启动参数');
    }
  }

  async launchProvider(provider, selectedLaunchArgs) {
    try {
      const ideName = normalizeIdeName(provider.ideName);
      const isCodex = ideName === 'codex';

      // 仅 Claude Code 需要检测设置冲突
      if (ideName === 'claude') {
        const shouldContinue = await ensureClaudeSettingsCompatibility(this, provider);
        if (!shouldContinue) {
          return;
        }
      }

      this.clearScreen();
      console.log(UIHelper.createTitle('正在启动', UIHelper.icons.loading));
      console.log();
      const ideDisplayName = getIdeDisplayName(ideName);
      console.log(UIHelper.createCard('目标供应商', UIHelper.formatProvider(provider), UIHelper.icons.launch));

      if (selectedLaunchArgs.length > 0) {
        console.log(UIHelper.createCard('启动参数', selectedLaunchArgs.join(', '), UIHelper.icons.settings));
      }
      console.log();

      // 显示进度
      const loadingInterval = UIHelper.createLoadingAnimation('正在设置环境...');

      try {
        const launchProvider = await getLatestProvider(this.configManager, provider);
        UIHelper.clearLoadingAnimation(loadingInterval);

        console.log(UIHelper.createCard('准备就绪', `环境配置完成，正在启动 🚀 ${ideDisplayName}...`, UIHelper.icons.success));
        console.log();
        await launchProviderProcess(launchProvider, selectedLaunchArgs, {
          forceRelogin: this.forceRelogin,
          onStarted: () => markProviderAsCurrent(this.configManager, launchProvider, selectedLaunchArgs)
        });

      } catch (error) {
        UIHelper.clearLoadingAnimation(loadingInterval);
        if (error.code === 'RESUME_FAILED') {
          if (!process.stdin.isTTY || !process.stdout.isTTY) throw error;
          const { startNew } = await this.prompt({
            type: 'confirm',
            name: 'startNew',
            message: `${error.message}\n是否不恢复历史，改为启动新会话？`,
            default: false
          });
          if (!startNew) throw error;
          error.code = isCodex ? 'SESSION_LOCKED' : 'NO_CONVERSATION_FOUND';
        }

        // Claude Code / Antigravity: 如果是"没有可恢复的会话"错误，自动移除 --continue / --resume 参数并重试
        if (!isCodex &&
            error.code === 'NO_CONVERSATION_FOUND' &&
            (selectedLaunchArgs.includes('--continue') || selectedLaunchArgs.includes('--resume'))) {
          Logger.info('会话不可用，自动移除历史恢复参数重新启动...');
          console.log();

          const retryArgs = selectedLaunchArgs.filter(arg => arg !== '--continue' && arg !== '--resume');
          const retryLoadingInterval = UIHelper.createLoadingAnimation('正在重新启动（无历史恢复）...');

          try {
            const retryProvider = await getLatestProvider(this.configManager, provider);
            UIHelper.clearLoadingAnimation(retryLoadingInterval);

            console.log(UIHelper.createCard('准备就绪', `环境配置完成，正在启动 🚀 ${ideDisplayName}（新会话）...`, UIHelper.icons.success));
            console.log();
            await launchProviderProcess(retryProvider, retryArgs, {
              forceRelogin: false,
              onStarted: () => markProviderAsCurrent(this.configManager, retryProvider, retryArgs)
            });
            return;
          } catch (retryError) {
            UIHelper.clearLoadingAnimation(retryLoadingInterval);
            throw retryError;
          }
        }

        // Codex: 如果是"会话被锁定"错误，自动移除 resume 参数并重试
        if (isCodex &&
            error.code === 'SESSION_LOCKED' &&
            selectedLaunchArgs.includes('resume')) {
          Logger.info('会话被锁定，自动移除 resume 参数重新启动...');
          console.log();

          const retryArgs = selectedLaunchArgs.filter(arg => arg !== 'resume');
          const retryLoadingInterval = UIHelper.createLoadingAnimation('正在重新启动（新会话）...');

          try {
            const retryProvider = await getLatestProvider(this.configManager, provider);
            UIHelper.clearLoadingAnimation(retryLoadingInterval);

            console.log(UIHelper.createCard('准备就绪', `环境配置完成，正在启动 🚀 ${ideDisplayName}（新会话）...`, UIHelper.icons.success));
            console.log();
            await launchProviderProcess(retryProvider, retryArgs, {
              forceRelogin: false,
              onStarted: () => markProviderAsCurrent(this.configManager, retryProvider, retryArgs)
            });
            return;
          } catch (retryError) {
            UIHelper.clearLoadingAnimation(retryLoadingInterval);
            throw retryError;
          }
        }

        throw error;
      }

    } catch (error) {
      await this.handleError(error, '启动供应商');
    }
  }

  /**
   * 快速启动供应商（跳过参数选择）
   * @param {string} providerName - 供应商名称或别名
   * @param {Object} options - 启动选项
   * @param {boolean} options.quick - 使用上次的启动参数
   * @param {boolean} options.noArgs - 不使用任何启动参数
   */
  async quickLaunchProvider(providerName, options) {
    try {
      await this.configManager.ensureLoaded();

      // 支持别名查找
      let provider = this.configManager.getProvider(providerName);
      if (!provider) {
        provider = this.configManager.getProviderByNameOrAlias(providerName);
      }

      if (!provider) {
        throw new Error(`供应商 '${providerName}' 不存在\n使用 'akm list' 查看所有已配置的供应商`);
      }

      // 确定使用的启动参数
      let selectedArgs = [];
      if (options.noArgs) {
        selectedArgs = [];
        Logger.info('使用空参数启动');
      } else if (options.quick) {
        selectedArgs = Array.isArray(provider.lastUsedArgs) && provider.lastUsedArgs.length > 0
          ? provider.lastUsedArgs
          : (Array.isArray(provider.launchArgs) ? provider.launchArgs : []);

        if (Array.isArray(provider.lastUsedArgs) && provider.lastUsedArgs.length > 0) {
          Logger.info('使用上次的启动参数: ' + selectedArgs.join(' '));
        } else {
          Logger.info('使用默认启动参数: ' + (selectedArgs.length > 0 ? selectedArgs.join(' ') : '(无)'));
        }
      }

      // 直接启动供应商
      await this.launchProvider(provider, selectedArgs);

    } catch (error) {
      await this.handleError(error, '快速启动供应商');
    }
  }

  async showProviderSelection() {
    try {
      // 并行加载配置和准备界面
      let providers = await this.configManager.ensureLoaded().then(() => this.configManager.listProviders());

      // 应用过滤器
      providers = filterProvidersByIde(providers, this.filter);

      // 保存过滤后的供应商列表用于状态更新
      this.filteredProviders = providers;

      const initialStatusMap = this._buildInitialStatusMap(providers);
      // 显示欢迎界面（立即渲染）
      this.showWelcomeScreen(providers, initialStatusMap, null);

      if (providers.length === 0) {
        if (this.filter) {
          const filterName = getIdeDisplayName(this.filter);
          Logger.warning(`暂无 ${filterName} 供应商配置`);
        } else {
          Logger.warning('暂无配置的供应商');
        }
        Logger.info('请先运行 "akm add" 添加供应商配置');
        return;
      }

      const choices = this.createProviderChoices(providers, false, initialStatusMap);

      this.currentPromptContext = 'selection';

      // 异步更新供应商状态，不阻塞界面展示
      if (providers.length > 0) {
        this._startStatusRefresh(providers);
      }

      // 添加特殊选项
      choices.push(
        new inquirer.Separator(),
        { name: `${UIHelper.icons.add} 添加新供应商`, value: '__ADD__' },
        { name: `${UIHelper.icons.list} 供应商管理 (编辑/删除)`, value: '__MANAGE__' },
        { name: `${UIHelper.icons.config} 打开配置文件`, value: '__OPEN_CONFIG__' },
        { name: `${UIHelper.icons.settings} 快速设置`, value: '__QUICK_SETTINGS__' },
        { name: `${UIHelper.icons.info} 帮助`, value: '__HELP__' },
        { name: `${UIHelper.icons.error} 退出`, value: '__EXIT__' }
      );

      // 获取当前供应商作为默认选项
      const currentProvider = providers.find(p => p.current);
      const defaultChoice = currentProvider ? currentProvider.name : providers[0]?.name;

      // 构建提示信息
      const filterSuffix = getIdeTitleSuffix(this.filter);
      const promptMessage = `请选择要切换的供应商${filterSuffix} (总计 ${providers.length} 个):`;

      const answer = await this.promptWithESC([
        {
          type: 'list',
          name: 'provider',
          message: promptMessage,
          choices,
          default: defaultChoice,
          pageSize: this._getPageSize(choices.length)
        }
      ], '退出程序', () => {
        Logger.info('退出程序');
        this.showExitScreen();
        this.destroy();
        process.exit(0);
      });

      if (answer.provider === '__OPEN_CONFIG__') {
        await this.openConfigFile();
        return await this.showProviderSelection();
      }

      this.currentPromptContext = null;
      this._cancelStatusRefresh();
      this.filteredProviders = null;

      const result = await this.handleSelection(answer.provider);
      return result;

    } catch (error) {
      await this.handleError(error, '显示供应商选择');
    } finally {
      if (this.currentPromptContext === 'selection') {
        this.currentPromptContext = null;
      }
      this._cancelStatusRefresh();
      this.filteredProviders = null; // 清除保存的供应商列表
    }
  }

  async openConfigFile() {
    const { openAKMConfigFile } = require('../utils/config-opener');
    try {
      await openAKMConfigFile();
    } catch (err) {
      Logger.error(`打开配置文件失败: ${err.message}`);
    }
  }

  showWelcomeScreen(providers, _statusMap = {}, statusError = null) {
    this.clearScreen();

    if (providers.length > 0) {
      console.log(UIHelper.colors.info(`总共 ${providers.length} 个供应商配置`));
    }

    if (statusError) {
      console.log();
      console.log(UIHelper.createCard('状态检测', `检测失败: ${statusError.message}`, UIHelper.icons.warning));
    }

    console.log();
    console.log(UIHelper.createHintLine([
      ['↑ / ↓', '选择供应商'],
      ['Enter', '确认'],
      ['Tab', '切换选项'],
      ['ESC', '退出程序'],
      ['Ctrl+C', '强制退出']
    ]));
    console.log();
  }

  async handleSelection(selection) {
    switch (selection) {
    case '__ADD__': {
      const { registry } = require('../CommandRegistry');
      await registry.executeCommand('add', { returnToParent: true });
      return await this.showProviderSelection();
    }
    case '__MANAGE__':
      return await this.showManageMenu();
    case '__QUICK_SETTINGS__':
      return await this.showQuickSettings();
    case '__HELP__':
      return await this.showHelp();
    case '__EXIT__':
      this.showExitScreen();
      this.destroy();
      process.exit(0);
    default:
      return await this.showLaunchArgsSelection(selection);
    }
  }

  async showQuickSettings() {
    this._renderPage({
      title: '快速设置',
      icon: UIHelper.icons.settings,
      hints: [
        ['↑ / ↓', '选择项目'],
        ['Enter', '确认'],
        ['ESC', '返回主菜单']
      ]
    });
    const choices = [
      { name: `${UIHelper.icons.search} 搜索供应商`, value: 'search' },
      { name: `${UIHelper.icons.info} 查看统计`, value: 'stats' },
      { name: `${UIHelper.icons.back} 返回主菜单`, value: 'back' }
    ];

    let answer;
    try {
      answer = await this.promptWithESC([
        {
          type: 'list',
          name: 'setting',
          message: '快速设置:',
          choices,
          pageSize: 8
        }
      ], '返回主菜单', () => {});
    } catch (error) {
      if (this.isEscCancelled(error)) {
        return await this.showProviderSelection();
      }
      throw error;
    }

    switch (answer.setting) {
    case 'search':
      return await this.showSearchProvider();
    case 'stats':
      return await this.showStatistics();
    case 'back':
      return await this.showProviderSelection();
    }
  }

  async showSearchProvider() {
    this.clearScreen();
    console.log(UIHelper.createHintLine([
      ['Enter', '执行搜索'],
      ['ESC', '返回快速设置']
    ]));
    console.log(UIHelper.createTooltip('示例: claude、demo 或供应商别名'));
    console.log();
    let answer;
    try {
      answer = await this.promptWithESC([
        {
          type: 'input',
          name: 'search',
          message: '输入供应商名称搜索:',
          validate: input => input.trim() !== '' || '请输入搜索内容'
        }
      ], '返回快速设置', () => {
        Logger.info('返回快速设置');
      });
    } catch (error) {
      if (this.isEscCancelled(error)) {
        return await this.showQuickSettings();
      }
      throw error;
    }

    await this.configManager.load();
    const providers = this.configManager.listProviders();
    const searchResults = providers.filter(p => {
      const q = answer.search.toLowerCase();
      return p.name.toLowerCase().includes(q) ||
        (p.displayName || '').toLowerCase().includes(q) ||
        (p.alias || '').toLowerCase().includes(q);
    });

    if (searchResults.length === 0) {
      Logger.warning(`未找到匹配"${answer.search}"的供应商`);
      let retry;
      try {
        retry = await this.promptWithESC([
          {
            type: 'list',
            name: 'action',
            message: '未找到匹配结果，请选择操作:',
            choices: [
              { name: `${UIHelper.icons.search} 重新搜索`, value: 'retry' },
              { name: `${UIHelper.icons.back} 返回快速设置`, value: 'back' }
            ]
          }
        ], '返回快速设置', () => {});
      } catch (error) {
        if (this.isEscCancelled(error)) {
          return await this.showQuickSettings();
        }
        throw error;
      }
      if (retry.action === 'back') {
        return await this.showQuickSettings();
      }
      return await this.showSearchProvider();
    }

    const choices = ProviderChoicesHelper.buildProviderChoices(searchResults, {
      statusMap: this._buildInitialStatusMap(searchResults),
      UIHelper,
      StatusHelper,
      chalk,
      Separator: inquirer.Separator
    });

    choices.push(
      new inquirer.Separator(),
      { name: `${UIHelper.icons.back} 返回设置`, value: 'back' }
    );

    // 获取当前供应商作为默认选项（在搜索结果中）
    const currentProvider = searchResults.find(p => p.current);
    const defaultChoice = currentProvider ? currentProvider.name : searchResults[0]?.name;

    let result;
    try {
      result = await this.promptWithESC([
        {
          type: 'list',
          name: 'provider',
          message: '搜索结果:',
          choices,
          default: defaultChoice,
          pageSize: 10
        }
      ], '返回快速设置', () => {
        Logger.info('返回快速设置');
      });
    } catch (error) {
      if (this.isEscCancelled(error)) {
        return await this.showQuickSettings();
      }
      throw error;
    }

    if (result.provider === 'back') {
      return await this.showQuickSettings();
    }

    return await this.showLaunchArgsSelection(result.provider);
  }

  async showStatistics() {
    await this.configManager.load();
    const providers = this.configManager.listProviders();
    this.clearScreen();

    const totalProviders = providers.length;
    const currentProvider = providers.find(p => p.current);
    const totalUsage = providers.reduce((sum, p) => sum + (p.usageCount || 0), 0);
    const mostUsed = providers.length > 0
      ? providers.reduce((max, p) => (p.usageCount || 0) > (max.usageCount || 0) ? p : max, providers[0])
      : null;

    console.log(UIHelper.createTitle('使用统计', UIHelper.icons.info));
    console.log();

    const earliestCreated = providers.length > 0
      ? providers.reduce((min, p) => (p.createdAt && (!min.createdAt || p.createdAt < min.createdAt)) ? p : min, providers[0])
      : null;

    const stats = [
      ['总供应商数', totalProviders],
      ['当前供应商', currentProvider ? currentProvider.displayName : '无'],
      ['总使用次数', totalUsage],
      ['最常用供应商', mostUsed ? mostUsed.displayName : '无'],
      ['最早创建时间', earliestCreated?.createdAt ? UIHelper.formatTime(earliestCreated.createdAt) : '无']
    ];

    console.log(UIHelper.createTable(['项目', '数据'], stats));
    console.log();
    try {
      await this.promptWithESC([
        {
          type: 'list',
          name: 'action',
          message: '操作:',
          choices: [{ name: `${UIHelper.icons.back} 返回`, value: 'back' }]
        }
      ], '返回快速设置', () => {
        Logger.info('返回快速设置');
      });
    } catch (error) {
      if (this.isEscCancelled(error)) {
        return await this.showQuickSettings();
      }
      throw error;
    }

    return await this.showQuickSettings();
  }

  showExitScreen() {
    this._renderPage({
      title: '感谢使用',
      icon: UIHelper.icons.home,
      content: UIHelper.colors.info('再见！期待下次使用 🎉')
    });
  }

  async showHelp() {
    this._renderPage({
      title: '快捷键帮助',
      icon: UIHelper.icons.info
    });

    const sections = [
      {
        title: '通用操作',
        items: [
          UIHelper.createShortcutHint('↑ / ↓', '在选项中移动'),
          UIHelper.createShortcutHint('Enter', '确认/继续'),
          UIHelper.createShortcutHint('ESC', '返回上一层'),
          UIHelper.createShortcutHint('Ctrl+C', '随时强制退出')
        ]
      },
      {
        title: '供应商列表',
        items: [
          UIHelper.createShortcutHint('Tab', '切换特殊选项'),
          UIHelper.createShortcutHint('A', '在启动参数列表中全选'),
          UIHelper.createShortcutHint('I', '在启动参数列表中反选')
        ]
      },
      {
        title: '搜索界面',
        items: [
          UIHelper.createShortcutHint('Enter', '执行搜索或确认结果'),
          UIHelper.createShortcutHint('ESC', '取消搜索返回上一页')
        ]
      }
    ];

    sections.forEach(section => {
      console.log(UIHelper.createCard(section.title, section.items.join('\n'), UIHelper.icons.info));
      console.log();
    });

    try {
      await this.promptWithESC([
        {
          type: 'list',
          name: 'action',
          message: '操作:',
          choices: [{ name: `${UIHelper.icons.back} 返回主菜单`, value: 'back' }]
        }
      ], '返回主菜单', () => {
        Logger.info('返回主菜单');
      });
    } catch (error) {
      if (this.isEscCancelled(error)) {
        return await this.showProviderSelection();
      }
      throw error;
    }

    return await this.showProviderSelection();
  }

  async showManageMenu() {
    try {
      await this.configManager.load();
      let providers = this.configManager.listProviders();

      if (providers.length === 0) {
        Logger.warning('暂无配置的供应商');
        Logger.info('请先运行 "akm add" 添加供应商配置');
        return await this.showProviderSelection();
      }

      const statusMap = this._buildInitialStatusMap(providers);

      // 按状态排序：在线 > 有限可用 > 测试中 > 不可用
      const stateOrder = { online: 0, degraded: 1, pending: 2, offline: 3 };
      providers = [...providers].sort((a, b) => {
        const stateA = statusMap[a.name]?.state || 'pending';
        const stateB = statusMap[b.name]?.state || 'pending';
        return (stateOrder[stateA] ?? 2) - (stateOrder[stateB] ?? 2);
      });

      this._renderPage({
        title: '供应商管理',
        icon: UIHelper.icons.list,
        hints: [
          ['↑ / ↓', '选择供应商'],
          ['Enter', '查看详情'],
          ['ESC', '返回主菜单']
        ]
      });

      const choices = this.createProviderChoices(providers, true, statusMap);

      this.currentPromptContext = 'manage';
      this.filteredProviders = providers;

      if (providers.length > 0) {
        this._startStatusRefresh(providers);
      }

      const answer = await this.promptWithESC([
        {
          type: 'list',
          name: 'action',
          message: `选择供应商或操作 (总计 ${providers.length} 个):`,
          choices,
          pageSize: this._getPageSize(choices.length)
        }
      ], '返回供应商选择', () => {
        Logger.info('返回供应商选择');
      });

      this._cancelStatusRefresh();
      this.currentPromptContext = null;
      this.filteredProviders = null;

      const result = await this.handleManageAction(answer.action);
      return result;

    } catch (error) {
      if (this.isEscCancelled(error)) {
        return await this.showProviderSelection();
      }
      await this.handleError(error, '显示供应商管理');
    } finally {
      if (this.currentPromptContext === 'manage') {
        this.currentPromptContext = null;
      }
      this._cancelStatusRefresh();
    }
  }

  createProviderChoices(providers, includeActions = false, statusMap = {}) {
    return ProviderChoicesHelper.buildProviderChoices(providers, {
      includeActions,
      statusMap,
      UIHelper,
      StatusHelper,
      chalk,
      Separator: inquirer.Separator
    });
  }

  _iconForState(state) {
    return StatusHelper.getIconForState(state);
  }

  _formatAvailability(availability) {
    return StatusHelper.formatAvailability(availability);
  }

  _buildInitialStatusMap(providers) {
    return StatusHelper.buildInitialStatusMap(providers, this.latestStatusMap || {});
  }

  _buildErrorStatusMap(providers, error) {
    return StatusHelper.buildErrorStatusMap(providers, error);
  }

  _startStatusRefresh(providers) {
    this._cancelStatusRefresh();

    const refreshToken = Symbol('statusRefresh');
    this.activeStatusRefresh = refreshToken;

    const latestMap = { ...this.latestStatusMap };
    this.statusChecker
      .checkAllStreaming(providers, (providerName, status) => {
        if (this.activeStatusRefresh !== refreshToken) {
          return;
        }
        latestMap[providerName] = status;
        this.latestStatusMap = latestMap;
        this._applyIncrementalStatus(providerName, status, refreshToken);
      })
      .then(finalMap => {
        if (this.activeStatusRefresh !== refreshToken) {
          return;
        }
        this.latestStatusMap = finalMap;
      })
      .catch(error => {
        if (this.activeStatusRefresh !== refreshToken) {
          return;
        }
        // 检测失败通过提示行展示，避免在活动菜单中插入日志打乱光标。
        const fallback = this._buildErrorStatusMap(providers, error);
        Object.assign(latestMap, fallback);
        this.latestStatusMap = latestMap;
        this._applyStatusUpdate(providers, fallback, error, refreshToken);
      });
  }

  _cancelStatusRefresh() {
    this.activeStatusRefresh = null;
    if (this._refreshTimer) {
      clearTimeout(this._refreshTimer);
      this._refreshTimer = null;
    }
  }

  _applyStatusUpdate(providers, statusMap, error, refreshToken = null) {
    if (refreshToken && this.activeStatusRefresh !== refreshToken) {
      return;
    }
    if (this.currentPromptContext !== 'selection' && this.currentPromptContext !== 'manage') {
      return;
    }

    const activePrompt = this.activePrompt?.promise?.ui?.activePrompt;
    if (!activePrompt || activePrompt.status === 'answered') {
      return;
    }

    if (this._refreshTimer) {
      clearTimeout(this._refreshTimer);
      this._refreshTimer = null;
    }
    this._refreshPromptChoices(activePrompt, providers, statusMap, { hasError: Boolean(error) });
  }

  _applyIncrementalStatus(providerName, status, refreshToken) {
    if (refreshToken && this.activeStatusRefresh !== refreshToken) {
      return;
    }
    if (this.currentPromptContext !== 'selection' && this.currentPromptContext !== 'manage') {
      return;
    }

    const activePrompt = this.activePrompt?.promise?.ui?.activePrompt;
    if (!activePrompt || activePrompt.status === 'answered') {
      return;
    }

    // 节流：80ms 内的多次回调合并为一次 render，避免高频刷新导致 ANSI 光标错位
    if (this._refreshTimer) return;
    this._refreshTimer = setTimeout(() => {
      this._refreshTimer = null;
      if (this.activeStatusRefresh !== refreshToken) return;
      const activeP = this.activePrompt?.promise?.ui?.activePrompt;
      if (!activeP || activeP !== activePrompt || activeP.status === 'answered') return;
      const providers = this.filteredProviders || this.configManager.listProviders();
      const statusMap = this.latestStatusMap || {};
      this._refreshPromptChoices(activeP, providers, statusMap);
    }, 80);
  }

  _refreshPromptChoices(activePrompt, providers, statusMap, options = {}) {
    const includeActions = this.currentPromptContext === 'manage';

    // 只更新状态文字，不在用户操作过程中重排列表。
    const updatedChoicesBase = this.createProviderChoices(providers, includeActions, statusMap);
    const updatedChoices = [...updatedChoicesBase];

    if (!includeActions) {
      updatedChoices.push(
        new inquirer.Separator(),
        { name: `${UIHelper.icons.add} 添加新供应商`, value: '__ADD__' },
        { name: `${UIHelper.icons.list} 供应商管理 (编辑/删除)`, value: '__MANAGE__' },
        { name: `${UIHelper.icons.config} 打开配置文件`, value: '__OPEN_CONFIG__' },
        { name: `${UIHelper.icons.settings} 快速设置`, value: '__QUICK_SETTINGS__' },
        { name: `${UIHelper.icons.info} 帮助`, value: '__HELP__' },
        { name: `${UIHelper.icons.error} 退出`, value: '__EXIT__' }
      );
    }

    const previousValue = this._getActivePromptPreviousValue(activePrompt);
    const nextChoices = new Choices(updatedChoices, activePrompt.answers);
    const message = this._buildStatusPromptMessage(providers.length, options.hasError);
    const pageSize = this._getPageSize(updatedChoices.length);
    const previousChoices = activePrompt.opt.choices.realChoices;
    if (pageSize === activePrompt.opt.pageSize && message === activePrompt.opt.message && nextChoices.realChoices.length === previousChoices.length &&
        nextChoices.realChoices.every((choice, index) => choice.name === previousChoices[index].name && choice.value === previousChoices[index].value)) return;

    activePrompt.opt.choices = nextChoices;
    activePrompt.opt.pageSize = pageSize;

    this._restorePromptSelection(activePrompt, previousValue);
    activePrompt.opt.message = message;

    activePrompt.render();
  }

  _getActivePromptPreviousValue(activePrompt) {
    try {
      return activePrompt.opt.choices?.getChoice(activePrompt.selected)?.value ?? null;
    } catch {
      return null;
    }
  }

  _restorePromptSelection(activePrompt, previousValue) {
    if (previousValue != null) {
      const newIndex = activePrompt.opt.choices.realChoices.findIndex(choice => choice.value === previousValue);
      if (newIndex >= 0) {
        activePrompt.selected = newIndex;
      } else if (activePrompt.selected >= activePrompt.opt.choices.realLength) {
        activePrompt.selected = Math.max(activePrompt.opt.choices.realLength - 1, 0);
      }
    } else if (activePrompt.selected >= activePrompt.opt.choices.realLength) {
      activePrompt.selected = Math.max(activePrompt.opt.choices.realLength - 1, 0);
    }
  }

  _buildStatusPromptMessage(providerCount, hasError = false) {
    const errorSuffix = hasError ? '，状态检测失败，使用默认配置' : '';
    if (this.currentPromptContext === 'selection') {
      const filterSuffix = getIdeTitleSuffix(this.filter);
      return `请选择要切换的供应商${filterSuffix} (总计 ${providerCount} 个${errorSuffix}):`;
    }
    if (this.currentPromptContext === 'manage') {
      return `选择供应商或操作 (总计 ${providerCount} 个${errorSuffix}):`;
    }
    return '';
  }

  async handleManageAction(action) {
    switch (action) {
    case 'back':
      return await this.showProviderSelection();
    case 'exit':
      this.showExitScreen();
      this.destroy();
      process.exit(0);
    case 'batch-delete': {
      const { ProviderRemover } = require('./remove');
      const remover = new ProviderRemover();
      try {
        await remover.interactiveRemove({ onBack: null });
      } finally {
        remover.destroy();
      }
      return await this.showManageMenu();
    }
    default:
      return await this.showProviderDetails(action);
    }
  }

  async showProviderDetails(providerName) {
    return this.providerManager.showProviderDetails(
      providerName,
      () => this.showManageMenu(),
      (name) => this.editProvider(name),
      (name) => this.removeProvider(name),
      (name) => this.showLaunchArgsSelection(name)
    );
  }

  async editProvider(providerName) {
    return this.providerManager.editProvider(providerName, () => this.showManageMenu());
  }

  async removeProvider(providerName) {
    return this.providerManager.removeProvider(providerName, () => this.showManageMenu());
  }
}

async function switchCommand(providerName, options = {}) {
  const switcher = new EnvSwitcher();
  switcher.filter = options.filter || null;
  switcher.forceRelogin = options.relogin === true;

  try {
    if (providerName) {
      // 如果指定了 quick 或 noArgs 选项，直接启动
      if (options.quick || options.noArgs) {
        await switcher.quickLaunchProvider(providerName, options);
      } else {
        await switcher.showLaunchArgsSelection(providerName);
      }
    } else {
      await switcher.showProviderSelection();
    }
  } finally {
    // 确保资源清理
    switcher.destroy();
  }
}

async function editCommand(providerName) {
  const switcher = new EnvSwitcher();

  try {
    if (providerName) {
      await switcher.editProvider(providerName);
    } else {
      await switcher.showManageMenu();
    }
  } finally {
    // 确保资源清理
    switcher.destroy();
  }
}

module.exports = { switchCommand, editCommand, EnvSwitcher };
