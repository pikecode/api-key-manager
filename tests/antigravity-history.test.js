const { EventEmitter } = require('events');

jest.mock('cross-spawn', () => jest.fn());

const spawn = require('cross-spawn');
const { BaseCommand } = require('../src/commands/BaseCommand');
const {
  parseAntigravityConversationsOutput,
  listAntigravityHistory,
  hasAntigravityHistory,
  selectAntigravityHistory
} = require('../src/utils/antigravity-history');

function createMockChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = jest.fn();
  return child;
}

const SAMPLE_OUTPUT = [
  'Saved conversations: 3 (total 1.5 MB)',
  '',
  'ID                                    SIZE      MODIFIED          STATUS   TITLE',
  '11111111-1111-1111-1111-111111111111  416.0 KB  2026-11-30 10:11  idle     旧对话',
  '22222222-2222-2222-2222-222222222222  1.0 MB    2026-12-07 18:30  running  最新对话',
  '33333333-3333-3333-3333-333333333333  512 B     2026-12-01 09:00  idle',
  '11111111-1111-1111-1111-111111111111  416.0 KB  2026-11-29 08:00  idle     重复旧记录',
  '',
  'Showing 3 of 3 conversations.'
].join('\n');

describe('antigravity-history', () => {
  const originalStdinTTY = process.stdin.isTTY;
  const originalStdoutTTY = process.stdout.isTTY;

  beforeEach(() => {
    jest.clearAllMocks();
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(process.stdin, 'isTTY', { value: originalStdinTTY, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: originalStdoutTTY, configurable: true });
    jest.restoreAllMocks();
  });

  describe('parseAntigravityConversationsOutput', () => {
    it('应该解析、去重并按最近修改时间倒序排列', () => {
      const list = parseAntigravityConversationsOutput(SAMPLE_OUTPUT);
      expect(list.map(i => i.id)).toEqual([
        '22222222-2222-2222-2222-222222222222',
        '33333333-3333-3333-3333-333333333333',
        '11111111-1111-1111-1111-111111111111'
      ]);
      expect(list[0]).toMatchObject({
        size: '1.0 MB',
        modified: '2026-12-07 18:30',
        status: 'running',
        title: '最新对话'
      });
      expect(list[1].title).toBe('无标题');
    });

    it('空输出或无效输出应该返回空数组', () => {
      expect(parseAntigravityConversationsOutput('')).toEqual([]);
      expect(parseAntigravityConversationsOutput(null)).toEqual([]);
      expect(parseAntigravityConversationsOutput('Saved conversations: 0')).toEqual([]);
    });
  });

  describe('listAntigravityHistory & hasAntigravityHistory', () => {
    it('应该调用 agy conversations list 并解析结果', async () => {
      const child = createMockChild();
      spawn.mockReturnValue(child);

      const promise = listAntigravityHistory();
      child.stdout.emit('data', Buffer.from(SAMPLE_OUTPUT));
      child.emit('close', 0);

      const items = await promise;
      expect(spawn).toHaveBeenCalledWith(
        'agy',
        ['conversations', 'list', '--limit', '0', '--sort', 'age'],
        expect.objectContaining({ shell: false })
      );
      expect(items).toHaveLength(3);
    });

    it('命令不存在或失败时应该抛出清晰错误，hasAntigravityHistory 应安全返回 false', async () => {
      const child1 = createMockChild();
      spawn.mockReturnValue(child1);
      const p1 = listAntigravityHistory();
      const enoent = new Error('not found');
      enoent.code = 'ENOENT';
      child1.emit('error', enoent);
      await expect(p1).rejects.toThrow('找不到 agy 命令');

      const child2 = createMockChild();
      spawn.mockReturnValue(child2);
      const p2 = listAntigravityHistory();
      child2.stderr.emit('data', Buffer.from('db locked'));
      child2.emit('close', 1);
      await expect(p2).rejects.toThrow('获取 Antigravity 历史对话失败 (退出代码: 1): db locked');

      const child3 = createMockChild();
      spawn.mockReturnValue(child3);
      const hasPromise = hasAntigravityHistory();
      child3.emit('error', enoent);
      await expect(hasPromise).resolves.toBe(false);
    });

    it('超时应终止子进程并拒绝', async () => {
      jest.useFakeTimers();
      const child = createMockChild();
      spawn.mockReturnValue(child);

      const promise = listAntigravityHistory({ timeoutMs: 50 });
      jest.advanceTimersByTime(60);

      await expect(promise).rejects.toThrow('获取 Antigravity 历史对话超时');
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      jest.useRealTimers();
    });
  });

  describe('selectAntigravityHistory', () => {
    const config = { name: 'agy-main', displayName: 'AGY Main', ideName: 'antigravity' };

    it('不包含 --resume 时直接透传启动参数', async () => {
      const res = await selectAntigravityHistory(config, ['--continue']);
      expect(res).toEqual({ launchArgs: ['--continue'], conversationId: null });
      expect(spawn).not.toHaveBeenCalled();
    });

    it('没有历史对话时应抛出 NO_CONVERSATION_FOUND', async () => {
      const child = createMockChild();
      spawn.mockReturnValue(child);
      const promise = selectAntigravityHistory(config, ['--resume']);
      child.stdout.emit('data', Buffer.from('Saved conversations: 0'));
      child.emit('close', 0);

      await expect(promise).rejects.toMatchObject({ code: 'NO_CONVERSATION_FOUND' });
    });

    it('非交互终端应拒绝恢复历史', async () => {
      Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
      const child = createMockChild();
      spawn.mockReturnValue(child);
      const promise = selectAntigravityHistory(config, ['--resume']);
      child.stdout.emit('data', Buffer.from(SAMPLE_OUTPUT));
      child.emit('close', 0);

      await expect(promise).rejects.toThrow('恢复历史需要交互终端');
    });

    it('支持确认返回列表、确认恢复指定对话、新建会话、取消与分页加载', async () => {
      const promptSpy = jest.spyOn(BaseCommand.prototype, 'promptWithESCAndDefault');
      const destroySpy = jest.spyOn(BaseCommand.prototype, 'destroy').mockImplementation(() => {});

      // 构造 25 条历史测试分页加载更多
      const manyRows = Array.from({ length: 25 }, (_, i) => {
        const hex = String(i + 1).padStart(12, '0');
        const day = String((i % 28) + 1).padStart(2, '0');
        return `00000000-0000-0000-0000-${hex}  10.0 KB  2026-12-${day} 10:00  idle  会话 ${i + 1}`;
      }).join('\n');

      const spawnList = () => {
        const child = createMockChild();
        spawn.mockReturnValueOnce(child);
        process.nextTick(() => {
          child.stdout.emit('data', Buffer.from(manyRows));
          child.emit('close', 0);
        });
      };

      // 1) 加载更多 -> 选中 -> 拒绝确认返回列表 -> 再次确认恢复
      spawnList();
      promptSpy
        .mockResolvedValueOnce({ conversationId: 'more' })
        .mockResolvedValueOnce({ conversationId: '00000000-0000-0000-0000-000000000001' })
        .mockResolvedValueOnce({ confirmed: false })
        .mockResolvedValueOnce({ conversationId: '00000000-0000-0000-0000-000000000001' })
        .mockResolvedValueOnce({ confirmed: true });

      const chosen = await selectAntigravityHistory(config, ['--resume', '--dangerously-skip-permissions']);
      expect(chosen).toEqual({
        launchArgs: ['--dangerously-skip-permissions'],
        conversationId: '00000000-0000-0000-0000-000000000001'
      });

      // 2) 选择新建会话
      spawnList();
      promptSpy.mockResolvedValueOnce({ conversationId: 'new' });
      const fresh = await selectAntigravityHistory(config, ['--resume', '--dangerously-skip-permissions']);
      expect(fresh).toEqual({ launchArgs: ['--dangerously-skip-permissions'], conversationId: null });

      // 3) 取消选择返回 null
      spawnList();
      promptSpy.mockResolvedValueOnce({ conversationId: null });
      const cancelled = await selectAntigravityHistory(config, ['--resume']);
      expect(cancelled).toBeNull();

      // 4) 确认页 ESC 取消返回 null
      spawnList();
      promptSpy
        .mockResolvedValueOnce({ conversationId: '00000000-0000-0000-0000-000000000001' })
        .mockResolvedValueOnce({ confirmed: null });
      const escCancelled = await selectAntigravityHistory(config, ['--resume']);
      expect(escCancelled).toBeNull();

      expect(destroySpy).toHaveBeenCalledTimes(4);
    });
  });
});
