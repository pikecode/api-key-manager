const { thinkingModeQuestion } = require('../../utils/claude-compatibility');
const { normalizeIdeName } = require('../../utils/ide-registry');

class ProviderEditQuestionsHelper {
  static buildQuestions(provider, validator) {
    const ideName = normalizeIdeName(provider.ideName);
    const questions = [
      this.buildNameQuestion(provider, validator),
      this.buildDisplayNameQuestion(provider, validator)
    ];

    if (ideName === 'claude') {
      questions.push(...this.buildClaudeQuestions(provider, validator), thinkingModeQuestion(provider));
    } else if (ideName === 'codex') {
      questions.push(this.buildCodexAuthModeQuestion(provider));
    } else if (ideName === 'antigravity') {
      questions.push(...this.buildAntigravityQuestions(provider, validator));
    }

    questions.push(
      this.buildBaseUrlQuestion(provider, ideName, validator),
      this.buildAuthTokenQuestion(provider, ideName, validator)
    );

    return questions;
  }

  static buildNameQuestion(provider, validator) {
    return {
      type: 'input',
      name: 'name',
      message: '请输入供应商名称 (用于命令行):',
      default: provider.name,
      validate: (input) => {
        const error = validator.validateName(input);
        if (error) return error;
        return true;
      }
    };
  }

  static buildDisplayNameQuestion(provider, validator) {
    return {
      type: 'input',
      name: 'displayName',
      message: '请输入显示名称:',
      default: provider.displayName || provider.name,
      validate: input => {
        if (typeof validator?.validateDisplayName !== 'function') return true;
        return validator.validateDisplayName(input) || true;
      }
    };
  }

  static buildClaudeQuestions(provider, validator) {
    return [
      {
        type: 'list',
        name: 'authMode',
        message: '认证模式:',
        choices: [
          { name: '🔑 ANTHROPIC_API_KEY - 大多数第三方代理使用', value: 'api_key' },
          { name: '🔐 ANTHROPIC_AUTH_TOKEN - 部分服务商使用', value: 'auth_token' }
        ],
        default: provider.authMode || 'api_key'
      },
      {
        type: 'input',
        name: 'primaryModel',
        message: '主模型 (ANTHROPIC_MODEL):',
        default: provider.models?.primary || '',
        prefillDefault: true,
        allowEmpty: true,
        validate: (input) => {
          const error = validator.validateModel(input);
          if (error) return error;
          return true;
        }
      },
      {
        type: 'input',
        name: 'smallFastModel',
        message: '快速模型 (ANTHROPIC_SMALL_FAST_MODEL):',
        default: provider.models?.smallFast || '',
        prefillDefault: true,
        allowEmpty: true,
        validate: (input) => {
          const error = validator.validateModel(input);
          if (error) return error;
          return true;
        }
      }
    ];
  }

  static buildCodexAuthModeQuestion(provider) {
    return {
      type: 'list',
      name: 'authMode',
      message: 'Codex 认证方式:',
      choices: [
        { name: '🔑 API Key - 使用 OpenAI API Key', value: 'api_key' },
        { name: '🌐 官方网页登录 - 使用 OpenAI 账号登录', value: 'chatgpt_login' }
      ],
      default: provider.authMode || 'api_key'
    };
  }

  static buildAntigravityQuestions(provider, validator) {
    return [
      {
        type: 'list',
        name: 'authMode',
        message: 'Antigravity 认证方式:',
        choices: [
          { name: '🔑 Gemini API Key - 使用 GEMINI_API_KEY 直连或代理', value: 'api_key' },
          { name: '🌐 Google 账号登录 - 使用官方 Google OAuth 登录', value: 'google_login' },
          { name: '☁️  Google Cloud ADC - 使用 AGY_ADC_AUTH 企业无头凭据', value: 'adc' }
        ],
        default: provider.authMode || 'api_key'
      },
      {
        type: 'input',
        name: 'primaryModel',
        message: '默认模型 (agy --model):',
        default: provider.models?.primary || '',
        prefillDefault: true,
        allowEmpty: true,
        validate: input => {
          const error = validator.validateModel(input);
          if (error) return error;
          return true;
        }
      }
    ];
  }

  static _requiresApiCredentials(provider, ideName, answers = {}) {
    const normalized = normalizeIdeName(ideName);
    const mode = answers.authMode || provider.authMode || 'api_key';
    if (normalized === 'codex') {
      return mode !== 'chatgpt_login';
    }
    if (normalized === 'antigravity') {
      return mode === 'api_key';
    }
    return true;
  }

  static buildBaseUrlQuestion(provider, ideNameOrIsCodex, validator) {
    const ideName = normalizeIdeName(ideNameOrIsCodex);
    const message =
      ideName === 'codex'
        ? '基础URL (OPENAI_BASE_URL):'
        : ideName === 'antigravity'
          ? '基础URL (GOOGLE_GEMINI_BASE_URL，可留空):'
          : '基础URL:';
    return {
      type: 'input',
      name: 'baseUrl',
      message,
      default: provider.baseUrl || '',
      prefillDefault: true,
      allowEmpty: ideName !== 'claude',
      when: answers => this._requiresApiCredentials(provider, ideName, answers),
      validate: input => {
        if (typeof validator?.validateUrl !== 'function') return true;
        return validator.validateUrl(input, false) || true;
      }
    };
  }

  static buildAuthTokenQuestion(provider, ideNameOrIsCodex, validator) {
    const ideName = normalizeIdeName(ideNameOrIsCodex);
    return {
      type: 'input',
      name: 'authToken',
      message: answers => {
        if (ideName === 'codex') {
          return 'API Key (OPENAI_API_KEY):';
        }
        if (ideName === 'antigravity') {
          return 'API Key (GEMINI_API_KEY):';
        }
        const envVar = answers.authMode === 'auth_token' ? 'ANTHROPIC_AUTH_TOKEN' : 'ANTHROPIC_API_KEY';
        return `Token (${envVar}):`;
      },
      default: provider.authToken,
      prefillDefault: true,
      when: answers => this._requiresApiCredentials(provider, ideName, answers),
      validate: input => {
        if (typeof validator?.validateToken !== 'function') return true;
        return validator.validateToken(input) || true;
      }
    };
  }
}

module.exports = { ProviderEditQuestionsHelper };
