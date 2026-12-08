const { EventEmitter } = require('events');

jest.mock('cross-spawn', () => jest.fn());
jest.mock('../src/utils/antigravity-history', () => {
  const actual = jest.requireActual('../src/utils/antigravity-history');
  return {
    ...actual,
    selectAntigravityHistory: jest.fn(async (_config, launchArgs = []) => ({
      launchArgs: [...launchArgs],
      conversationId: null
    }))
  };
});

const spawn = require('cross-spawn');
const { selectAntigravityHistory } = require('../src/utils/antigravity-history');
const {
  buildAntigravityEnvVariables,
  buildAntigravityArgs,
  executeAntigravityWithEnv
} = require('../src/utils/antigravity-launcher');

function createMockChild() {
  const child = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 43210;
  return child;
}

const flushMicrotasks = () => new Promise(resolve => setTimeout(resolve, 0));

describe('antigravity-launcher', () => {
  const originalEnv = process.env;
  let consoleLogSpy;
  let stderrWriteSpy;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...originalEnv,
      GEMINI_API_KEY: 'stale-key',
      GOOGLE_GEMINI_BASE_URL: 'https://stale.example.com',
      AGY_ADC_AUTH: 'true'
    };
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    stderrWriteSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    process.env = originalEnv;
    consoleLogSpy.mockRestore();
    stderrWriteSpy.mockRestore();
  });

  describe('buildAntigravityEnvVariables', () => {
    it('api_key 模式应该注入 GEMINI_API_KEY 与可选 GOOGLE_GEMINI_BASE_URL 并清理 ADC 变量', () => {
      const env = buildAntigravityEnvVariables({
        name: 'agy-gemini',
        ideName: 'antigravity',
        authMode: 'api_key',
        authToken: 'AIzaSyRealKey12345',
        baseUrl: 'https://gemini-proxy.example.com'
      });

      expect(env.GEMINI_API_KEY).toBe('AIzaSyRealKey12345');
      expect(env.GOOGLE_GEMINI_BASE_URL).toBe('https://gemini-proxy.example.com');
      expect(env.AGY_ADC_AUTH).toBeUndefined();
    });

    it('api_key 模式留空 baseUrl 时不设置 GOOGLE_GEMINI_BASE_URL', () => {
      const env = buildAntigravityEnvVariables({
        name: 'agy-official-key',
        ideName: 'antigravity',
        authToken: 'AIzaSyRealKey12345',
        baseUrl: null
      });

      expect(env.GEMINI_API_KEY).toBe('AIzaSyRealKey12345');
      expect(env.GOOGLE_GEMINI_BASE_URL).toBeUndefined();
      expect(env.AGY_ADC_AUTH).toBeUndefined();
    });

    it('google_login 模式应该清理所有 API Key 和 ADC 环境变量', () => {
      const env = buildAntigravityEnvVariables({
        name: 'agy-google',
        ideName: 'antigravity',
        authMode: 'google_login'
      });

      expect(env.GEMINI_API_KEY).toBeUndefined();
      expect(env.GOOGLE_GEMINI_BASE_URL).toBeUndefined();
      expect(env.AGY_ADC_AUTH).toBeUndefined();
    });

    it('adc 模式应该设置 AGY_ADC_AUTH=true 并清理 API Key 环境变量', () => {
      const env = buildAntigravityEnvVariables({
        name: 'agy-adc',
        ideName: 'antigravity',
        authMode: 'adc'
      });

      expect(env.AGY_ADC_AUTH).toBe('true');
      expect(env.GEMINI_API_KEY).toBeUndefined();
      expect(env.GOOGLE_GEMINI_BASE_URL).toBeUndefined();
    });

    it('不支持的认证模式或非法 URL 应该抛出配置验证失败', () => {
      expect(() => buildAntigravityEnvVariables({
        name: 'agy-bad-mode',
        ideName: 'antigravity',
        authMode: 'auth_token'
      })).toThrow("请使用 'akm edit agy-bad-mode' 修复配置");

      expect(() => buildAntigravityEnvVariables({
        name: 'agy-missing-key',
        ideName: 'antigravity',
        authMode: 'api_key',
        authToken: ''
      })).toThrow('未配置 Gemini API Key');

      expect(() => buildAntigravityEnvVariables({
        name: 'agy-bad-url',
        ideName: 'antigravity',
        authMode: 'api_key',
        authToken: 'AIzaSyRealKey12345',
        baseUrl: 'ftp://invalid.example.com'
      })).toThrow('配置验证失败');
    });
  });

  describe('buildAntigravityArgs', () => {
    it('api_key 模式应该注入会话级 modelProvider=gemini 与可选 --model', () => {
      const args = buildAntigravityArgs({
        name: 'agy-gemini',
        ideName: 'antigravity',
        authMode: 'api_key',
        models: { primary: 'gemini-2.5-pro' }
      }, ['--continue', '--dangerously-skip-permissions']);

      expect(args).toEqual([
        '--continue',
        '--dangerously-skip-permissions',
        '--settings',
        '{"modelProvider":"gemini"}',
        '--model',
        'gemini-2.5-pro'
      ]);
    });

    it('google_login 与 adc 模式应该将会话级 modelProvider 重置为空字符串', () => {
      expect(buildAntigravityArgs({
        name: 'agy-google',
        ideName: 'antigravity',
        authMode: 'google_login'
      })).toEqual(['--settings', '{"modelProvider":""}']);

      expect(buildAntigravityArgs({
        name: 'agy-adc',
        ideName: 'antigravity',
        authMode: 'adc'
      })).toEqual(['--settings', '{"modelProvider":""}']);
    });

    it('非法启动参数或非法对话 ID 应该被拒绝', () => {
      expect(() => buildAntigravityArgs({
        name: 'agy-google',
        ideName: 'antigravity',
        authMode: 'google_login'
      }, ['--evil-flag'])).toThrow('不支持的启动参数');

      expect(() => buildAntigravityArgs({
        name: 'agy-google',
        ideName: 'antigravity',
        authMode: 'google_login'
      }, ['--continue'], { conversationId: 'not-a-uuid' })).toThrow('无效的 Antigravity 对话 ID');
    });

    it('指定有效 conversationId 时应生成 --conversation 参数并移除 --resume', () => {
      const uuid = '22222222-2222-2222-2222-222222222222';
      const args = buildAntigravityArgs(
        { name: 'agy-google', ideName: 'antigravity', authMode: 'google_login' },
        ['--resume', '--dangerously-skip-permissions'],
        { conversationId: uuid }
      );
      expect(args).toEqual([
        '--dangerously-skip-permissions',
        '--conversation',
        uuid,
        '--settings',
        '{"modelProvider":""}'
      ]);
    });
  });

  describe('executeAntigravityWithEnv', () => {
    it('无效配置或缺少 API Key 应该直接拒绝', async () => {
      await expect(executeAntigravityWithEnv({ name: 'c1', ideName: 'claude' }))
        .rejects.toThrow('无效的 Antigravity 供应商配置');

      await expect(executeAntigravityWithEnv({
        name: 'agy-empty',
        ideName: 'antigravity',
        authMode: 'api_key',
        authToken: null
      })).rejects.toThrow('未配置 Gemini API Key');
    });

    it('应该启动 agy 子进程并在退出码 0 时解析且触发 onStarted', async () => {
      const child = createMockChild();
      spawn.mockReturnValue(child);
      const onStarted = jest.fn().mockResolvedValue();

      const promise = executeAntigravityWithEnv(
        {
          name: 'agy-key',
          ideName: 'antigravity',
          authMode: 'api_key',
          authToken: 'AIzaSyRealKey12345',
          baseUrl: 'https://gemini.example.com',
          models: { primary: 'gemini-2.5-pro' }
        },
        ['--continue'],
        { onStarted }
      );

      await flushMicrotasks();
      child.emit('spawn');
      child.emit('close', 0, null);
      await promise;

      expect(spawn).toHaveBeenCalledWith(
        'agy',
        ['--continue', '--settings', '{"modelProvider":"gemini"}', '--model', 'gemini-2.5-pro'],
        expect.objectContaining({
          stdio: ['inherit', 'inherit', 'pipe'],
          shell: false,
          env: expect.objectContaining({
            GEMINI_API_KEY: 'AIzaSyRealKey12345',
            GOOGLE_GEMINI_BASE_URL: 'https://gemini.example.com'
          })
        })
      );
      expect(onStarted).toHaveBeenCalledTimes(1);
    });

    it('google_login 和 adc 模式应输出对应启动提示并接受 SIGINT', async () => {
      for (const authMode of ['google_login', 'adc']) {
        const child = createMockChild();
        spawn.mockReturnValue(child);
        const promise = executeAntigravityWithEnv({
          name: `agy-${authMode}`,
          ideName: 'antigravity',
          authMode
        });
        await flushMicrotasks();
        child.emit('close', null, 'SIGINT');
        await expect(promise).resolves.toBeUndefined();
      }
    });

    it('没有可恢复对话时应抛出 NO_CONVERSATION_FOUND', async () => {
      const child = createMockChild();
      spawn.mockReturnValue(child);

      const promise = executeAntigravityWithEnv(
        { name: 'agy-google', ideName: 'antigravity', authMode: 'google_login' },
        ['--continue']
      );

      await flushMicrotasks();
      child.stderr.emit('data', Buffer.from('Error: No previous conversation to continue'));
      child.emit('close', 1, null);

      await expect(promise).rejects.toMatchObject({
        code: 'NO_CONVERSATION_FOUND'
      });
    });

    it('携带 --continue 且退出码 1 的未知错误应标记为 RESUME_FAILED', async () => {
      const child = createMockChild();
      spawn.mockReturnValue(child);

      const promise = executeAntigravityWithEnv(
        { name: 'agy-google', ideName: 'antigravity', authMode: 'google_login' },
        ['--continue']
      );

      await flushMicrotasks();
      child.stderr.emit('data', Buffer.from('unexpected error'));
      child.emit('close', 1, null);

      await expect(promise).rejects.toMatchObject({
        code: 'RESUME_FAILED'
      });
    });

    it('非 --continue 异常退出应返回退出码错误', async () => {
      const child = createMockChild();
      spawn.mockReturnValue(child);

      const promise = executeAntigravityWithEnv(
        { name: 'agy-google', ideName: 'antigravity', authMode: 'google_login' }
      );

      await flushMicrotasks();
      child.emit('close', 2, null);

      await expect(promise).rejects.toThrow('Antigravity CLI 异常退出，退出代码: 2');
    });

    it('找不到 agy 命令或其他 spawn 错误应返回清晰提示', async () => {
      const childNotFound = createMockChild();
      spawn.mockReturnValue(childNotFound);
      const p1 = executeAntigravityWithEnv({ name: 'agy-google', ideName: 'antigravity', authMode: 'google_login' });
      await flushMicrotasks();
      const enoent = new Error('not found');
      enoent.code = 'ENOENT';
      childNotFound.emit('error', enoent);
      await expect(p1).rejects.toThrow('找不到 agy 命令');

      const childOther = createMockChild();
      spawn.mockReturnValue(childOther);
      const p2 = executeAntigravityWithEnv({ name: 'agy-google', ideName: 'antigravity', authMode: 'google_login' });
      await flushMicrotasks();
      childOther.emit('error', new Error('permission denied'));
      await expect(p2).rejects.toThrow('启动 Antigravity CLI 失败: permission denied');
    });

    it('取消历史选择时不应启动子进程或调用 onStarted', async () => {
      selectAntigravityHistory.mockResolvedValueOnce(null);
      const onStarted = jest.fn();

      await executeAntigravityWithEnv(
        { name: 'agy-google', ideName: 'antigravity', authMode: 'google_login' },
        ['--resume'],
        { onStarted }
      );

      expect(spawn).not.toHaveBeenCalled();
      expect(onStarted).not.toHaveBeenCalled();
    });

    it('选择历史对话后应以 --conversation <uuid> 启动 agy', async () => {
      const uuid = '22222222-2222-2222-2222-222222222222';
      selectAntigravityHistory.mockResolvedValueOnce({
        launchArgs: ['--dangerously-skip-permissions'],
        conversationId: uuid
      });
      const child = createMockChild();
      spawn.mockReturnValue(child);

      const promise = executeAntigravityWithEnv(
        { name: 'agy-google', ideName: 'antigravity', authMode: 'google_login' },
        ['--resume', '--dangerously-skip-permissions']
      );
      await flushMicrotasks();
      child.emit('close', 0, null);
      await promise;

      expect(spawn).toHaveBeenCalledWith(
        'agy',
        ['--dangerously-skip-permissions', '--conversation', uuid, '--settings', '{"modelProvider":""}'],
        expect.objectContaining({ shell: false })
      );
    });
  });
});
