#!/usr/bin/env node

const { program, Option } = require('commander');
const chalk = require('chalk');
const { main } = require('../src/index');
const { registry } = require('../src/CommandRegistry');
const pkg = require('../package.json');
const { checkForUpdates } = require('../src/utils/update-checker');
const { resolveIdeFilter } = require('../src/utils/ide-registry');

const antigravityAliasOption = () => new Option('--antigravity', '同 --agy').hideHelp();

// 命令分组定义
const COMMAND_GROUPS = {
  核心命令: ['add', 'switch', 'remove', 'list', 'current', 'edit'],
  运维命令: ['export', 'import', 'backup', 'validate', 'clone'],
  工具命令: ['stats', 'health', 'batch', 'benchmark', 'claude', 'mcp']
};

// Set up CLI
program
  .name('akm')
  .description('API密钥管理工具 - Manage and switch multiple API provider configurations')
  .version(pkg.version, '-V, --version', '显示版本号');

// 自定义 help 输出，按分组显示命令
program.configureHelp({
  formatHelp(cmd, helper) {
    const termWidth = helper.padWidth(cmd, helper);
    const helpWidth = helper.helpWidth || 80;

    let output = '';

    // 标题
    output += `${chalk.bold('用法:')} ${helper.commandUsage(cmd)}\n\n`;

    // 描述
    const desc = helper.commandDescription(cmd);
    if (desc) {
      output += `${desc}\n\n`;
    }

    // 参数
    const argList = helper.visibleArguments(cmd).map(arg => {
      return helper.formatHelp
        ? `  ${helper.argumentTerm(arg).padEnd(termWidth)}  ${helper.argumentDescription(arg)}`
        : '';
    });
    if (argList.length > 0) {
      output += `${chalk.bold('参数:')}\n${argList.join('\n')}\n\n`;
    }

    // 选项
    const optList = helper.visibleOptions(cmd).map(opt => {
      return `  ${helper.optionTerm(opt).padEnd(termWidth)}  ${helper.optionDescription(opt)}`;
    });
    if (optList.length > 0) {
      output += `${chalk.bold('选项:')}\n${optList.join('\n')}\n\n`;
    }

    // 分组命令
    const commands = helper.visibleCommands(cmd);
    if (commands.length > 0) {
      const commandMap = {};
      commands.forEach(sub => {
        commandMap[sub.name()] = sub;
      });

      Object.entries(COMMAND_GROUPS).forEach(([groupName, cmdNames]) => {
        const groupCmds = cmdNames
          .filter(name => commandMap[name])
          .map(name => {
            const sub = commandMap[name];
            return `  ${chalk.cyan(helper.subcommandTerm(sub).padEnd(termWidth))}  ${helper.subcommandDescription(sub)}`;
          });

        if (groupCmds.length > 0) {
          output += `${chalk.bold.yellow(groupName + ':')}\n${groupCmds.join('\n')}\n\n`;
        }
      });

      // 未分组的命令
      const groupedNames = Object.values(COMMAND_GROUPS).flat();
      const ungrouped = commands
        .filter(sub => !groupedNames.includes(sub.name()))
        .map(
          sub =>
            `  ${chalk.cyan(helper.subcommandTerm(sub).padEnd(termWidth))}  ${helper.subcommandDescription(sub)}`
        );

      if (ungrouped.length > 0) {
        output += `${chalk.bold.yellow('其他命令:')}\n${ungrouped.join('\n')}\n\n`;
      }
    }

    return output;
  }
});

// Check for updates before any command runs
program.hook('preAction', async () => {
  const exitCode = await checkForUpdates({ packageName: pkg.name, currentVersion: pkg.version });
  if (Number.isInteger(exitCode)) process.exit(exitCode);
});

// Default command - show provider selection
program
  .argument('[provider]', '直接切换到指定供应商')
  .option('-q, --quick', '快速启动（使用默认或上次的启动参数）')
  .option('--no-args', '以空参数启动（不使用任何启动参数）')
  .option('--relogin', 'Codex 官方登录模式下清理当前 Session 并重新网页登录')
  .action(async (provider, options) => {
    try {
      await main(provider, options);
    } catch (error) {
      console.error(chalk.red('❌ 执行失败:'), error.message);
      process.exit(1);
    }
  });

// Add command
program
  .command('add')
  .description('添加新的API密钥配置')
  .option('--codex', '直接添加 Codex CLI 供应商')
  .option('--claude', '直接添加 Claude Code 供应商')
  .option('--agy', '直接添加 Antigravity CLI (agy) 供应商')
  .addOption(antigravityAliasOption())
  .action(async options => {
    try {
      const ideName = resolveIdeFilter(options);
      await registry.executeCommand('add', { ideName });
    } catch (error) {
      console.error(chalk.red('❌ 添加失败:'), error.message);
      process.exit(1);
    }
  });

// Switch command
program
  .command('switch')
  .description('切换到指定供应商')
  .argument('[provider]', '直接切换到指定供应商')
  .option('--codex', '仅显示 Codex CLI 供应商')
  .option('--claude', '仅显示 Claude Code 供应商')
  .option('--agy', '仅显示 Antigravity CLI (agy) 供应商')
  .addOption(antigravityAliasOption())
  .option('-q, --quick', '快速启动（使用默认或上次的启动参数）')
  .option('--no-args', '以空参数启动（不使用任何启动参数）')
  .option('--relogin', 'Codex 官方登录模式下清理当前 Session 并重新网页登录')
  .action(async (provider, options) => {
    try {
      const filter = resolveIdeFilter(options);
      await registry.executeCommand('switch', provider, {
        filter,
        quick: options.quick,
        noArgs: options.noArgs,
        relogin: options.relogin
      });
    } catch (error) {
      console.error(chalk.red('❌ 切换失败:'), error.message);
      process.exit(1);
    }
  });

// Remove command
program
  .command('remove')
  .argument('[provider]', '要删除的供应商名称')
  .description('删除API密钥配置')
  .action(async provider => {
    try {
      await registry.executeCommand('remove', provider);
    } catch (error) {
      console.error(chalk.red('❌ 删除失败:'), error.message);
      process.exit(1);
    }
  });

// List command
program
  .command('list')
  .description('列出所有API密钥配置')
  .option('--codex', '仅显示 Codex CLI 供应商')
  .option('--claude', '仅显示 Claude Code 供应商')
  .option('--agy', '仅显示 Antigravity CLI (agy) 供应商')
  .addOption(antigravityAliasOption())
  .option('--status', '检测供应商在线状态')
  .option('--json', '以 JSON 输出配置')
  .option('--show-token', '兼容参数：Token 默认完整显示')
  .action(async options => {
    try {
      const filter = resolveIdeFilter(options);
      await registry.executeCommand('list', filter, {
        checkStatus: options.status,
        json: options.json
      });
    } catch (error) {
      console.error(chalk.red('❌ 列表失败:'), error.message);
      process.exit(1);
    }
  });

// Current command
program
  .command('current')
  .description('显示当前活跃的配置')
  .option('--show-token', '兼容参数：Token 默认完整显示')
  .option('--shell <shell>', '环境变量命令格式: bash/zsh/powershell/cmd')
  .option('--json', '以 JSON 输出当前配置')
  .action(async options => {
    try {
      await registry.executeCommand('current', options);
    } catch (error) {
      console.error(chalk.red('❌ 获取当前配置失败:'), error.message);
      process.exit(1);
    }
  });

// Edit command
program
  .command('edit')
  .argument('[provider]', '要编辑的供应商名称')
  .description('编辑API密钥配置')
  .action(async provider => {
    try {
      await registry.executeCommand('edit', provider);
    } catch (error) {
      console.error(chalk.red('❌ 编辑失败:'), error.message);
      process.exit(1);
    }
  });

// Export command
program
  .command('export')
  .argument('[file]', '导出文件路径 (默认: akm-config-{timestamp}.json)')
  .description('导出配置到文件')
  .option('--include-secrets', '导出完整 Token（敏感文件，请妥善保管）')
  .option('--mask', '兼容旧版本：不导出 Token（当前已是默认行为）')
  .option('--dry-run', '只预览导出结果，不写入文件')
  .action(async (file, options) => {
    try {
      await registry.executeCommand('export', file, options);
    } catch (error) {
      console.error(chalk.red('❌ 导出失败:'), error.message);
      process.exit(1);
    }
  });

// Import command
program
  .command('import')
  .argument('<file>', '要导入的配置文件路径')
  .description('从文件导入配置')
  .option('--overwrite', '覆盖已存在的供应商')
  .option('--dry-run', '只校验并预览导入结果，不修改配置')
  .action(async (file, options) => {
    try {
      await registry.executeCommand('import', file, options);
    } catch (error) {
      console.error(chalk.red('❌ 导入失败:'), error.message);
      process.exit(1);
    }
  });

// Backup command
program
  .command('backup')
  .description('备份和恢复配置')
  .option('-l, --list', '列出所有备份')
  .option('-r, --restore <file>', '从备份恢复')
  .option('-d, --dir <path>', '指定备份目录')
  .action(async options => {
    try {
      await registry.executeCommand('backup', options);
    } catch (error) {
      console.error(chalk.red('❌ 备份操作失败:'), error.message);
      process.exit(1);
    }
  });

// Validate command
program
  .command('validate')
  .description('验证供应商配置的有效性')
  .argument('[provider]', '要验证的供应商名称（不指定则验证全部）')
  .option('--codex', '仅验证 Codex CLI 供应商')
  .option('--claude', '仅验证 Claude Code 供应商')
  .option('--agy', '仅验证 Antigravity CLI (agy) 供应商')
  .addOption(antigravityAliasOption())
  .action(async (provider, options) => {
    try {
      const filter = resolveIdeFilter(options);
      await registry.executeCommand('validate', provider, { filter });
    } catch (error) {
      console.error(chalk.red('❌ 验证失败:'), error.message);
      process.exit(1);
    }
  });

// Clone command
program
  .command('clone')
  .argument('[source]', '要克隆的源供应商名称')
  .description('克隆现有供应商配置')
  .action(async source => {
    try {
      await registry.executeCommand('clone', source);
    } catch (error) {
      console.error(chalk.red('❌ 克隆失败:'), error.message);
      process.exit(1);
    }
  });

// Stats command
program
  .command('stats')
  .description('显示供应商使用统计')
  .argument('[provider]', '要查看统计的供应商名称（不指定则显示全部）')
  .option('--codex', '仅显示 Codex CLI 供应商')
  .option('--claude', '仅显示 Claude Code 供应商')
  .option('--agy', '仅显示 Antigravity CLI (agy) 供应商')
  .addOption(antigravityAliasOption())
  .option('-r, --recommend', '显示智能推荐')
  .option('-s, --sort <type>', '排序方式: usage(使用次数), time(最近使用), name(名称)', 'usage')
  .option('-l, --limit <number>', '推荐列表数量限制', '5')
  .action(async (provider, options) => {
    try {
      const filter = resolveIdeFilter(options);
      const limit = parseInt(options.limit, 10);
      await registry.executeCommand('stats', provider, {
        filter,
        recommend: options.recommend,
        sort: options.sort,
        limit
      });
    } catch (error) {
      console.error(chalk.red('❌ 统计失败:'), error.message);
      process.exit(1);
    }
  });

// Health command
program
  .command('health')
  .description('检查供应商配置健康状态')
  .argument('[provider]', '要检查的供应商名称（不指定则检查全部）')
  .option('--codex', '仅检查 Codex CLI 供应商')
  .option('--claude', '仅检查 Claude Code 供应商')
  .option('--agy', '仅检查 Antigravity CLI (agy) 供应商')
  .addOption(antigravityAliasOption())
  .option('--connectivity', '执行在线 API 检查（可能产生费用）')
  .option('--no-connectivity', '兼容参数：跳过在线 API 检查')
  .option('--json', '以 JSON 输出健康检查结果')
  .action(async (provider, options) => {
    try {
      const filter = resolveIdeFilter(options);
      await registry.executeCommand('health', provider, {
        filter,
        connectivity: options.connectivity === true,
        json: options.json
      });
    } catch (error) {
      console.error(chalk.red('❌ 健康检查失败:'), error.message);
      process.exit(1);
    }
  });

// Batch command
program
  .command('batch <operation>')
  .description('批量操作供应商 (operations: update, delete)')
  .option('--codex', '仅操作 Codex CLI 供应商')
  .option('--claude', '仅操作 Claude Code 供应商')
  .option('--agy', '仅操作 Antigravity CLI (agy) 供应商')
  .addOption(antigravityAliasOption())
  .option('--unused', '仅操作长期未使用的供应商 (90天以上)')
  .action(async (operation, options) => {
    try {
      const filter = resolveIdeFilter(options);
      await registry.executeCommand('batch', operation, {
        filter,
        unused: options.unused
      });
    } catch (error) {
      console.error(chalk.red('❌ 批量操作失败:'), error.message);
      process.exit(1);
    }
  });

// Benchmark command
program
  .command('benchmark')
  .description('供应商性能测试和对比')
  .option('--codex', '仅测试 Codex CLI 供应商')
  .option('--claude', '仅测试 Claude Code 供应商')
  .option('--agy', '仅测试 Antigravity CLI (agy) 供应商')
  .addOption(antigravityAliasOption())
  .option('-r, --rounds <number>', '每个供应商测试轮数', '3')
  .option('-p, --parallel', '并行测试（更快但可能不准确）')
  .option('--report [file]', '生成 Markdown 测试报告')
  .action(async options => {
    try {
      const filter = resolveIdeFilter(options);
      const rounds = parseInt(options.rounds, 10);
      await registry.executeCommand('benchmark', {
        filter,
        rounds,
        parallel: options.parallel,
        report: options.report
      });
    } catch (error) {
      console.error(chalk.red('❌ 性能测试失败:'), error.message);
      process.exit(1);
    }
  });

// Claude command
program
  .command('claude')
  .argument('<subcommand>', '子命令: clean (清理) | analyze (分析)')
  .description('Claude Code 配置管理 (clean/analyze)')
  .action(async subcommand => {
    try {
      if (subcommand !== 'clean' && subcommand !== 'analyze') {
        console.error(chalk.red(`❌ 未知子命令: ${subcommand}`));
        console.error(chalk.gray('  可用子命令: clean, analyze'));
        process.exit(1);
      }
      await registry.executeCommand('claude-clean', subcommand);
    } catch (error) {
      console.error(chalk.red('❌ 操作失败:'), error.message);
      process.exit(1);
    }
  });

// MCP command
program
  .command('mcp')
  .argument('<subcommand>', '子命令: list | add | edit | remove')
  .description('MCP 服务器管理 (list/add/edit/remove)')
  .action(async subcommand => {
    try {
      await registry.executeCommand('mcp', subcommand);
    } catch (error) {
      console.error(chalk.red('❌ MCP 操作失败:'), error.message);
      process.exit(1);
    }
  });

// Parse arguments
program.parse();
