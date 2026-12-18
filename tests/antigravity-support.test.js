const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const chalk = require('chalk');
const { ConfigManager } = require('../src/config');
const {
  resolveCanonicalIdeName,
  normalizeIdeName,
  resolveIdeFilter,
  matchesIdeFilter,
  filterProvidersByIde,
  getIdeDisplayName,
  getIdeTitleSuffix,
  getIdeTag
} = require('../src/utils/ide-registry');
const {
  getAntigravityLaunchArgs,
  getAntigravityLaunchArgsWithHistory,
  getLaunchArgs,
  assertSupportedLaunchArgs,
  assertSafeImportLaunchArgs
} = require('../src/utils/launch-args');
const antigravityHistory = require('../src/utils/antigravity-history');
const {
  validateAndNormalizeConfigData,
  validateAndNormalizeImportData
} = require('../src/utils/import-validator');
const { ProviderStatusChecker } = require('../src/utils/provider-status-checker');
const { LaunchArgsHelper } = require('../src/commands/switch/launch-args-helper');
const { ProviderChoicesHelper } = require('../src/commands/switch/provider-choices-helper');
const { ProviderEditQuestionsHelper } = require('../src/commands/switch/provider-edit-questions-helper');
const { promptProviderInfo } = require('../src/commands/add/prompts');
const { CurrentConfig } = require('../src/commands/current');
const { ProviderLister } = require('../src/commands/list');
const { StatusHelper } = require('../src/commands/switch/status-helper');
const { UIHelper } = require('../src/utils/ui-helper');

describe('Antigravity (agy) full integration support', () => {
  describe('ide-registry', () => {
    it('应该正确规范化与解析 --agy / --antigravity 过滤器', () => {
      expect(normalizeIdeName('antigravity')).toBe('antigravity');
      expect(normalizeIdeName('agy')).toBe('antigravity');
      expect(normalizeIdeName(true)).toBe('codex');
      expect(normalizeIdeName(false)).toBe('claude');
      expect(normalizeIdeName(undefined)).toBe('claude');

      expect(resolveIdeFilter({ agy: true })).toBe('antigravity');
      expect(resolveIdeFilter({ antigravity: true })).toBe('antigravity');
      expect(resolveIdeFilter({ codex: true })).toBe('codex');
      expect(resolveIdeFilter({ claude: true })).toBe('claude');
      expect(resolveIdeFilter({})).toBeNull();
    });

    it('过滤 Claude 供应商时不应误包含 Antigravity 供应商', () => {
      const providers = [
        { name: 'c1', ideName: 'claude' },
        { name: 'c2' },
        { name: 'x1', ideName: 'codex' },
        { name: 'a1', ideName: 'antigravity' }
      ];

      expect(filterProvidersByIde(providers, 'claude').map(p => p.name)).toEqual(['c1', 'c2']);
      expect(filterProvidersByIde(providers, 'codex').map(p => p.name)).toEqual(['x1']);
      expect(filterProvidersByIde(providers, 'antigravity').map(p => p.name)).toEqual(['a1']);
      expect(filterProvidersByIde(providers, null).map(p => p.name)).toEqual(['c1', 'c2', 'x1', 'a1']);

      expect(matchesIdeFilter(providers[3], 'antigravity')).toBe(true);
      expect(matchesIdeFilter(providers[3], 'claude')).toBe(false);
    });

    it('应该返回 Antigravity 的显示名称、标题后缀和标签', () => {
      expect(getIdeDisplayName('antigravity')).toBe('Antigravity CLI');
      expect(getIdeTitleSuffix('antigravity')).toBe(' (Antigravity CLI)');
      expect(getIdeTag('antigravity', chalk)).toContain('[Agy]');
      expect(LaunchArgsHelper.getIDEDisplayName('antigravity')).toBe('Antigravity CLI');
    });
  });

  describe('launch-args & import-validator', () => {
    it('应该返回并校验 Antigravity 启动参数、互斥规则，且导入时禁止最高权限参数', () => {
      const args = getAntigravityLaunchArgs();
      expect(args.map(a => a.name)).toEqual([
        '--continue',
        '--resume',
        '--dangerously-skip-permissions'
      ]);
      expect(getLaunchArgs('antigravity')).toEqual(args);
      expect(LaunchArgsHelper.getAvailableLaunchArgs('antigravity')).toEqual(args);

      expect(() => assertSupportedLaunchArgs('antigravity', ['--continue', '--dangerously-skip-permissions'])).not.toThrow();
      expect(() => assertSupportedLaunchArgs('antigravity', ['--continue', '--resume'])).toThrow('不能同时选择');
      expect(() => assertSafeImportLaunchArgs('antigravity', ['--continue'])).not.toThrow();
      expect(() => assertSafeImportLaunchArgs('antigravity', ['--resume'])).not.toThrow();
      expect(() => assertSafeImportLaunchArgs('antigravity', ['--dangerously-skip-permissions']))
        .toThrow('导入配置不能包含最高权限启动参数');
    });

    it('getAntigravityLaunchArgsWithHistory 应根据历史对话动态启用或禁用 --resume', async () => {
      const noFilter = await getAntigravityLaunchArgsWithHistory(false);
      expect(noFilter.find(a => a.name === '--resume').disabled).toBeUndefined();

      const spy = jest.spyOn(antigravityHistory, 'hasAntigravityHistory').mockResolvedValueOnce(false);
      const withoutHistory = await getAntigravityLaunchArgsWithHistory(true);
      expect(withoutHistory.find(a => a.name === '--resume')).toMatchObject({
        disabled: true,
        description: '没有可用的历史对话'
      });

      spy.mockResolvedValueOnce(true);
      const withHistory = await getAntigravityLaunchArgsWithHistory(true);
      expect(withHistory.find(a => a.name === '--resume').disabled).toBeUndefined();
      spy.mockRestore();
    });

    it('Schema 应该接受合法 Antigravity 配置并拒绝跨 IDE 非法认证模式', () => {
      const valid = validateAndNormalizeConfigData({
        version: '2.0.0',
        currentProvider: 'agy-pro',
        providers: {
          'agy-pro': {
            name: 'agy-pro',
            displayName: 'AGY Gemini',
            ideName: 'antigravity',
            authMode: 'api_key',
            authToken: 'AIzaSyRealKey12345',
            baseUrl: 'https://generativelanguage.googleapis.com',
            models: { primary: 'gemini-2.5-pro', smallFast: null },
            launchArgs: ['--continue']
          },
          'agy-google': {
            name: 'agy-google',
            displayName: 'AGY Google',
            ideName: 'antigravity',
            authMode: 'google_login',
            authToken: null,
            baseUrl: null,
            launchArgs: []
          },
          'agy-adc': {
            name: 'agy-adc',
            displayName: 'AGY ADC',
            ideName: 'antigravity',
            authMode: 'adc',
            authToken: null,
            baseUrl: null,
            launchArgs: []
          }
        }
      });

      expect(valid.providers['agy-pro'].ideName).toBe('antigravity');
      expect(valid.providers['agy-google'].authMode).toBe('google_login');
      expect(valid.providers['agy-adc'].authMode).toBe('adc');

      expect(() => validateAndNormalizeImportData({
        version: '2.0.0',
        providers: {
          bad: {
            name: 'bad',
            ideName: 'antigravity',
            authMode: 'chatgpt_login',
            launchArgs: []
          }
        }
      })).toThrow('认证模式与 IDE 类型不匹配');

      expect(() => validateAndNormalizeImportData({
        version: '2.0.0',
        providers: {
          badClaude: {
            name: 'badClaude',
            ideName: 'claude',
            authMode: 'google_login',
            launchArgs: []
          }
        }
      })).toThrow('认证模式与 IDE 类型不匹配');
    });

    it('应该自动归一化常见 ideName 别名和大小写，并对未知值给出允许值提示', () => {
      expect(resolveCanonicalIdeName('AGY')).toBe('antigravity');
      expect(resolveCanonicalIdeName('antigravity-cli')).toBe('antigravity');
      expect(resolveCanonicalIdeName('gemini')).toBe('antigravity');
      expect(resolveCanonicalIdeName('google')).toBe('antigravity');
      expect(resolveCanonicalIdeName('claude-code')).toBe('claude');
      expect(resolveCanonicalIdeName('codex-cli')).toBe('codex');
      expect(resolveCanonicalIdeName('unknown-tool')).toBeNull();

      const normalized = validateAndNormalizeConfigData({
        version: '2.0.0',
        currentProvider: 'google-main',
        providers: {
          'google-main': {
            name: 'google-main',
            displayName: 'Google Main',
            ideName: 'agy',
            authMode: 'google_login',
            authToken: null,
            baseUrl: null,
            launchArgs: []
          },
          'google-alt': {
            name: 'google-alt',
            displayName: 'Google Alt',
            ideName: 'Antigravity',
            authMode: 'adc',
            authToken: null,
            baseUrl: null,
            launchArgs: []
          },
          'legacy-empty': {
            name: 'legacy-empty',
            displayName: 'Legacy',
            ideName: '',
            authMode: 'api_key',
            authToken: 'sk-ant-valid-token',
            baseUrl: 'https://api.anthropic.com',
            launchArgs: []
          }
        }
      });

      expect(normalized.providers['google-main'].ideName).toBe('antigravity');
      expect(normalized.providers['google-alt'].ideName).toBe('antigravity');
      expect(normalized.providers['legacy-empty'].ideName).toBe('claude');

      expect(() => validateAndNormalizeConfigData({
        version: '2.0.0',
        providers: {
          broken: {
            name: 'broken',
            ideName: 'unknown-ide',
            authMode: 'api_key',
            launchArgs: []
          }
        }
      })).toThrow('允许值: claude, codex, antigravity');
    });

    it('ConfigManager 应该正确持久化并重新加载 Antigravity 配置与别名', async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'akm-agy-test-'));
      const configPath = path.join(tmpDir, '.akm-config.json');
      try {
        const writer = new ConfigManager();
        writer.configPath = configPath;
        await writer.addProvider('google-main', {
          displayName: 'Google Main',
          ideName: 'agy',
          authMode: 'google_login',
          setAsDefault: true
        });

        const reader = new ConfigManager();
        reader.configPath = configPath;
        await reader.load();

        const loaded = reader.getProvider('google-main');
        expect(loaded.ideName).toBe('antigravity');
        expect(loaded.authMode).toBe('google_login');
        expect(loaded.authToken).toBeNull();
        expect(loaded.baseUrl).toBeNull();
      } finally {
        await fs.remove(tmpDir);
      }
    });
  });

  describe('ProviderStatusChecker for Antigravity', () => {
    const originalFetch = global.fetch;

    afterEach(() => {
      global.fetch = originalFetch;
    });

    it('google_login 和 adc 模式应返回本地认证提示而不发起外部请求', async () => {
      global.fetch = jest.fn();
      const checker = new ProviderStatusChecker();

      const googleResult = await checker.check({
        name: 'agy-google',
        ideName: 'antigravity',
        authMode: 'google_login'
      }, { skipCache: true });
      expect(googleResult.state).toBe('unknown');
      expect(googleResult.label).toContain('Google');

      const adcResult = await checker.check({
        name: 'agy-adc',
        ideName: 'antigravity',
        authMode: 'adc'
      }, { skipCache: true });
      expect(adcResult.state).toBe('unknown');
      expect(adcResult.label).toContain('ADC');
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('api_key 模式应通过 x-goog-api-key 请求 Gemini models 接口', async () => {
      global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200 });
      const checker = new ProviderStatusChecker();

      const result = await checker.check({
        name: 'agy-key',
        ideName: 'antigravity',
        authMode: 'api_key',
        authToken: 'AIzaSyRealKey12345',
        baseUrl: 'https://proxy.example.com'
      }, { skipCache: true });

      expect(result.state).toBe('online');
      expect(global.fetch).toHaveBeenCalledWith(
        'https://proxy.example.com/v1beta/models',
        expect.objectContaining({
          method: 'GET',
          headers: expect.objectContaining({
            'x-goog-api-key': 'AIzaSyRealKey12345'
          })
        })
      );
    });

    it('api_key 认证失败或服务端错误应返回 offline / degraded', async () => {
      const checker = new ProviderStatusChecker();

      global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 400 });
      const badKey = await checker.check({
        name: 'agy-bad-key',
        ideName: 'antigravity',
        authMode: 'api_key',
        authToken: 'AIzaSyInvalidKey'
      }, { skipCache: true });
      expect(badKey.state).toBe('offline');
      expect(badKey.label).toContain('认证失败');

      global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 503 });
      const degraded = await checker.check({
        name: 'agy-503',
        ideName: 'antigravity',
        authMode: 'api_key',
        authToken: 'AIzaSyRealKey12345',
        baseUrl: 'https://proxy.example.com/v1beta'
      }, { skipCache: true });
      expect(degraded.state).toBe('degraded');
    });
  });

  describe('UI prompts, choices, list and current output', () => {
    it('添加流程应包含 Antigravity 选项及专属认证模式和问题', async () => {
      const adder = {
        presetIdeName: 'antigravity',
        promptWithESC: jest.fn(async questions => questions)
      };

      const questions = await promptProviderInfo(adder);
      const ideQuestion = questions.find(q => q.name === 'ideName');
      expect(ideQuestion.choices.map(c => c.value)).toContain('antigravity');

      const agyAuthQuestion = questions.find(q => q.name === 'authMode' && q.when({ ideName: 'antigravity' }));
      expect(agyAuthQuestion.choices.map(c => c.value)).toEqual(['api_key', 'google_login', 'adc']);

      const nameQuestion = questions.find(q => q.name === 'name');
      expect(nameQuestion.default({ ideName: 'antigravity', authMode: 'google_login' })).toBe('agy-google');
      expect(nameQuestion.default({ ideName: 'antigravity', authMode: 'adc' })).toBe('agy-adc');
    });

    it('编辑问卷应为 Antigravity 构建专属字段并在非 api_key 时隐藏密钥输入', () => {
      const validator = {
        validateName: jest.fn(() => null),
        validateDisplayName: jest.fn(() => null),
        validateModel: jest.fn(() => null),
        validateUrl: jest.fn(() => null),
        validateToken: jest.fn(() => null)
      };
      const provider = {
        name: 'agy-main',
        displayName: 'AGY Main',
        ideName: 'antigravity',
        authMode: 'api_key',
        baseUrl: 'https://gemini.example.com',
        authToken: 'AIzaSyRealKey12345',
        models: { primary: 'gemini-2.5-pro' }
      };

      const questions = ProviderEditQuestionsHelper.buildQuestions(provider, validator);
      expect(questions.map(q => q.name)).toEqual([
        'name',
        'displayName',
        'authMode',
        'primaryModel',
        'baseUrl',
        'authToken'
      ]);

      const baseUrlQ = questions.find(q => q.name === 'baseUrl');
      const tokenQ = questions.find(q => q.name === 'authToken');
      expect(baseUrlQ.when({ authMode: 'api_key' })).toBe(true);
      expect(baseUrlQ.when({ authMode: 'google_login' })).toBe(false);
      expect(tokenQ.when({ authMode: 'adc' })).toBe(false);
      expect(tokenQ.message({ authMode: 'api_key' })).toBe('API Key (GEMINI_API_KEY):');
    });

    it('选项构建器应渲染 [Agy] 标签与认证标记', () => {
      const choice = ProviderChoicesHelper.buildProviderChoice(
        { name: 'agy-g', displayName: 'AGY Google', ideName: 'antigravity', authMode: 'google_login' },
        { UIHelper, StatusHelper, chalk }
      );
      expect(choice.name).toContain('[Agy]');
      expect(choice.name).toContain('Google 登录');
    });

    it('current 与 list 命令应正确展示 Antigravity 供应商与 shell 片段', async () => {
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const agyProvider = {
        name: 'agy-api',
        displayName: 'AGY API',
        ideName: 'antigravity',
        authMode: 'api_key',
        authToken: 'AIzaSyRealKey12345',
        baseUrl: 'https://gemini-proxy.example.com',
        models: { primary: 'gemini-2.5-pro', smallFast: null },
        launchArgs: ['--continue'],
        createdAt: '2026-01-01T00:00:00.000Z',
        lastUsed: '2026-01-02T00:00:00.000Z'
      };
      const manager = {
        ensureLoaded: jest.fn().mockResolvedValue(),
        getCurrentProvider: jest.fn().mockReturnValue(agyProvider),
        listProviders: jest.fn().mockReturnValue([agyProvider])
      };

      const current = new CurrentConfig(manager);
      await current.show({ shell: 'zsh' });
      const currentOutput = logSpy.mock.calls.map(c => c.join(' ')).join('\n');
      expect(currentOutput).toContain('Antigravity CLI (agy)');
      expect(currentOutput).toContain("export GEMINI_API_KEY='AIzaSyRealKey12345'");
      expect(currentOutput).toContain("export GOOGLE_GEMINI_BASE_URL='https://gemini-proxy.example.com'");
      expect(currentOutput).toContain("'agy' '--settings'");
      expect(currentOutput).toContain('unset AGY_ADC_AUTH');

      logSpy.mockClear();
      const lister = new ProviderLister(manager);
      await lister.list('antigravity');
      const listOutput = logSpy.mock.calls.map(c => c.join(' ')).join('\n');
      expect(listOutput).toContain('[Agy]');
      expect(listOutput).toContain('Antigravity CLI');
      expect(listOutput).toContain('GEMINI_API_KEY: AIzaSyRealKey12345');

      logSpy.mockRestore();
    });
  });
});
