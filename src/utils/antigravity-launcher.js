const spawn = require('cross-spawn');
const { sanitizeEnvValue, clearTerminal } = require('./env-utils');
const { assertSupportedLaunchArgs } = require('./launch-args');
const { selectAntigravityHistory, UUID_REGEX } = require('./antigravity-history');
const { validator } = require('./validator');
const { trackProcessStart } = require('./process-start');

const AUTH_ENV_KEYS = ['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'AGY_ADC_AUTH'];

const SUPPORTED_AUTH_MODES = new Set(['api_key', 'google_login', 'adc']);

/**
 * 构建 Antigravity CLI (agy) 环境变量
 * @param {object} config - 供应商配置
 * @returns {object} 环境变量对象
 */
function buildAntigravityEnvVariables(config) {
  const env = { ...process.env };

  for (const key of AUTH_ENV_KEYS) delete env[key];

  try {
    const authMode = config.authMode || 'api_key';
    if (!SUPPORTED_AUTH_MODES.has(authMode)) {
      throw new Error(`不支持的 Antigravity 认证模式: ${authMode}`);
    }

    if (authMode === 'google_login') {
      return env;
    }

    if (authMode === 'adc') {
      env.AGY_ADC_AUTH = 'true';
      return env;
    }

    // api_key 模式：直连 Gemini API 或自定义 Gemini 兼容端点
    if (!config.authToken) {
      throw new Error('未配置 Gemini API Key');
    }
    env.GEMINI_API_KEY = sanitizeEnvValue(config.authToken);

    if (config.baseUrl) {
      const baseUrlError = validator.validateUrl(config.baseUrl);
      if (baseUrlError) {
        throw new Error(baseUrlError);
      }
      env.GOOGLE_GEMINI_BASE_URL = sanitizeEnvValue(config.baseUrl);
    }

    return env;
  } catch (error) {
    throw new Error(`配置验证失败: ${error.message}\n请使用 'akm edit ${config.name}' 修复配置`);
  }
}

/**
 * 构建 Antigravity CLI (agy) 启动参数
 * 使用会话级 --settings 切换 modelProvider，不修改 ~/.gemini/antigravity-cli/settings.json
 * @param {object} config - 供应商配置
 * @param {string[]} launchArgs - 用户选择的启动参数
 * @returns {string[]} 传给 agy 的完整参数列表
 */
function buildAntigravityArgs(config, launchArgs = [], options = {}) {
  assertSupportedLaunchArgs('antigravity', launchArgs);

  const authMode = config.authMode || 'api_key';
  const settingsOverride = {
    modelProvider: authMode === 'api_key' ? 'gemini' : ''
  };

  const args = launchArgs.filter(arg => arg !== '--resume');
  if (options.conversationId) {
    if (typeof options.conversationId !== 'string' || !UUID_REGEX.test(options.conversationId)) {
      throw new Error('无效的 Antigravity 对话 ID');
    }
    args.push('--conversation', options.conversationId);
  }

  args.push('--settings', JSON.stringify(settingsOverride));

  if (config.models?.primary) {
    args.push('--model', sanitizeEnvValue(config.models.primary));
  }

  return args;
}

/**
 * 使用环境变量和会话级配置覆盖启动 Antigravity CLI (agy)
 * @param {object} config - 供应商配置
 * @param {string[]} launchArgs - 启动参数
 * @param {object} launchOptions - 启动选项
 * @returns {Promise<void>}
 */
async function executeAntigravityWithEnv(config, launchArgs = [], launchOptions = {}) {
  if (!config || config.ideName !== 'antigravity') {
    throw new Error('无效的 Antigravity 供应商配置');
  }

  const authMode = config.authMode || 'api_key';
  if (authMode === 'api_key' && !config.authToken) {
    throw new Error(`供应商 '${config.name}' 未配置 Gemini API Key，请使用 'akm edit ${config.name}' 添加`);
  }

  assertSupportedLaunchArgs('antigravity', launchArgs);

  const env = buildAntigravityEnvVariables(config);
  const resolved = await selectAntigravityHistory(config, launchArgs);
  if (!resolved) {
    return;
  }

  const args = buildAntigravityArgs(config, resolved.launchArgs, {
    conversationId: resolved.conversationId
  });

  clearTerminal();

  if (authMode === 'google_login') {
    console.log('\n启动 Antigravity CLI (Google 账号登录)...\n');
  } else if (authMode === 'adc') {
    console.log('\n启动 Antigravity CLI (Google Cloud ADC)...\n');
  } else {
    console.log('\n启动 Antigravity CLI (Gemini API Key)...\n');
  }

  return new Promise((resolve, reject) => {
    const child = spawn('agy', args, {
      stdio: ['inherit', 'inherit', 'pipe'],
      env,
      shell: false
    });
    const waitForStart = trackProcessStart(child, launchOptions.onStarted);

    let stderrOutput = '';

    child.stderr.on('data', data => {
      const output = data.toString();
      stderrOutput += output;
      process.stderr.write(data);
    });

    child.on('close', async (code, signal) => {
      await waitForStart();
      if (code === 0 || code === 130 || signal === 'SIGINT') {
        resolve();
      } else {
        const errorOutput = stderrOutput.toLowerCase();
        const isNoConversationError =
          errorOutput.includes('no conversation found') ||
          errorOutput.includes('no previous conversation') ||
          errorOutput.includes('no recent conversation');

        if (isNoConversationError) {
          const error = new Error('没有可恢复的对话\n提示: 请选择不带 --continue 参数重新开始');
          error.code = 'NO_CONVERSATION_FOUND';
          reject(error);
        } else {
          const error = new Error(
            `Antigravity CLI 异常退出，退出代码: ${code}${stderrOutput.trim() ? `\n${stderrOutput.trim()}` : ''}`
          );
          if ((args.includes('--continue') || args.includes('--conversation')) && code === 1) {
            error.code = 'RESUME_FAILED';
          }
          reject(error);
        }
      }
    });

    child.on('error', error => {
      if (error.code === 'ENOENT') {
        reject(new Error('找不到 agy 命令\n请确认已安装 Antigravity CLI (https://antigravity.google)'));
      } else {
        reject(new Error(`启动 Antigravity CLI 失败: ${error.message}`));
      }
    });
  });
}

module.exports = {
  AUTH_ENV_KEYS,
  buildAntigravityEnvVariables,
  buildAntigravityArgs,
  executeAntigravityWithEnv
};
