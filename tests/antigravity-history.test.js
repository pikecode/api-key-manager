const { EventEmitter } = require('events');
const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

jest.mock('cross-spawn', () => jest.fn());

const spawn = require('cross-spawn');
const { BaseCommand } = require('../src/commands/BaseCommand');
const {
  decodeWorkspaceUri,
  parseWorkspaceUris,
  readWorkspaceMapWithSqliteCli,
  loadAntigravityWorkspaceMap,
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

function createTempSummaryDb(dbPath, rows) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch {
    return false;
  }

  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT NOT NULL)');
    const stmt = db.prepare('INSERT INTO conversation_summaries (conversation_id, workspace_uris) VALUES (?, ?)');
    for (const [id, uris] of rows) {
      stmt.run(id, JSON.stringify(uris));
    }
  } finally {
    db.close();
  }
  return true;
}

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

  describe('workspace URI parsing & sqlite loaders', () => {
    it('应该正确解码 file:// URI 与普通路径并忽略非法值', () => {
      const samplePath = path.join(os.tmpdir(), 'my project');
      const uri = pathToFileURL(samplePath).href;

      expect(decodeWorkspaceUri(uri)).toBe(samplePath);
      expect(decodeWorkspaceUri('file://bad%ZZuri')).toBe('bad%ZZuri');
      expect(decodeWorkspaceUri('file://localhost/tmp/test%20dir')).toBeTruthy();
      expect(decodeWorkspaceUri('/plain/path')).toBe('/plain/path');
      expect(decodeWorkspaceUri('   ')).toBeNull();
      expect(decodeWorkspaceUri(null)).toBeNull();

      expect(parseWorkspaceUris(JSON.stringify([uri, '/second/path', '']))).toEqual([samplePath, '/second/path']);
      expect(parseWorkspaceUris([uri])).toEqual([samplePath]);
      expect(parseWorkspaceUris('not-json')).toEqual([]);
      expect(parseWorkspaceUris('')).toEqual([]);
    });

    it('loadAntigravityWorkspaceMap 在数据库不存在时应返回空 Map，存在时读取映射', async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'akm-agy-db-'));
      try {
        const emptyMap = await loadAntigravityWorkspaceMap({ dataDir: tmpDir });
        expect(emptyMap.size).toBe(0);

        const dbPath = path.join(tmpDir, 'conversation_summaries.db');
        const projectDir = path.join(tmpDir, 'demo-repo');
        const created = createTempSummaryDb(dbPath, [
          ['22222222-2222-2222-2222-222222222222', [pathToFileURL(projectDir).href]]
        ]);
        if (created) {
          const loaded = await loadAntigravityWorkspaceMap({ dataDir: tmpDir });
          expect(loaded.get('22222222-2222-2222-2222-222222222222')).toEqual([projectDir]);
        }

        // 损坏数据库文件应平滑降级返回空 Map
        const brokenDir = path.join(tmpDir, 'broken');
        await fs.ensureDir(brokenDir);
        await fs.writeFile(path.join(brokenDir, 'conversation_summaries.db'), 'not-a-sqlite-db');
        const brokenMap = await loadAntigravityWorkspaceMap({ dataDir: brokenDir });
        expect(brokenMap.size).toBe(0);
      } finally {
        await fs.remove(tmpDir);
      }
    });

    it('readWorkspaceMapWithSqliteCli 应解析 sqlite3 JSON 输出并在失败或超时时返回空 Map', async () => {
      const projectDir = path.join(os.tmpdir(), 'cli-project');
      const child1 = createMockChild();
      spawn.mockReturnValueOnce(child1);
      const p1 = readWorkspaceMapWithSqliteCli('/fake/db');
      child1.stdout.emit('data', Buffer.from(JSON.stringify([
        {
          conversation_id: '22222222-2222-2222-2222-222222222222',
          workspace_uris: JSON.stringify([pathToFileURL(projectDir).href])
        },
        { conversation_id: null, workspace_uris: '[]' },
        { conversation_id: '33333333-3333-3333-3333-333333333333', workspace_uris: '[]' }
      ])));
      child1.emit('close', 0);
      const map1 = await p1;
      expect(map1.get('22222222-2222-2222-2222-222222222222')).toEqual([projectDir]);

      const child2 = createMockChild();
      spawn.mockReturnValueOnce(child2);
      const p2 = readWorkspaceMapWithSqliteCli('/fake/db');
      child2.emit('error', new Error('ENOENT'));
      expect((await p2).size).toBe(0);

      const child3 = createMockChild();
      spawn.mockReturnValueOnce(child3);
      const p3 = readWorkspaceMapWithSqliteCli('/fake/db');
      child3.stdout.emit('data', Buffer.from('invalid-json'));
      child3.emit('close', 0);
      expect((await p3).size).toBe(0);

      const childFail = createMockChild();
      spawn.mockReturnValueOnce(childFail);
      const pFail = readWorkspaceMapWithSqliteCli('/fake/db');
      childFail.emit('close', 1);
      expect((await pFail).size).toBe(0);

      const child4 = createMockChild();
      spawn.mockReturnValueOnce(child4);
      const p4 = readWorkspaceMapWithSqliteCli('/fake/db', 15);
      expect((await p4).size).toBe(0);
      expect(child4.kill).toHaveBeenCalledWith('SIGTERM');
    });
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

      const promise = listAntigravityHistory({ includeWorkspaces: false });
      child.stdout.emit('data', Buffer.from(SAMPLE_OUTPUT));
      child.emit('close', 0);

      const items = await promise;
      expect(spawn).toHaveBeenCalledWith(
        'agy',
        ['conversations', 'list', '--limit', '0', '--sort', 'age'],
        expect.objectContaining({ shell: false })
      );
      expect(items).toHaveLength(3);
      expect(items[0].cwd).toBe('');
    });

    it('命令不存在或失败时应该抛出清晰错误，hasAntigravityHistory 应安全返回 false', async () => {
      const child1 = createMockChild();
      spawn.mockReturnValue(child1);
      const p1 = listAntigravityHistory({ includeWorkspaces: false });
      const enoent = new Error('not found');
      enoent.code = 'ENOENT';
      child1.emit('error', enoent);
      await expect(p1).rejects.toThrow('找不到 agy 命令');

      const child2 = createMockChild();
      spawn.mockReturnValue(child2);
      const p2 = listAntigravityHistory({ includeWorkspaces: false });
      child2.stderr.emit('data', Buffer.from('db locked'));
      child2.emit('close', 1);
      await expect(p2).rejects.toThrow('获取 Antigravity 历史对话失败 (退出代码: 1): db locked');

      const child3 = createMockChild();
      spawn.mockReturnValue(child3);
      const hasPromise = hasAntigravityHistory();
      child3.emit('error', enoent);
      await expect(hasPromise).resolves.toBe(false);

      const child4 = createMockChild();
      spawn.mockReturnValue(child4);
      const hasTruePromise = hasAntigravityHistory();
      child4.stdout.emit('data', Buffer.from(SAMPLE_OUTPUT));
      child4.emit('close', 0);
      await expect(hasTruePromise).resolves.toBe(true);
    });

    it('超时应终止子进程并拒绝', async () => {
      const child = createMockChild();
      spawn.mockReturnValue(child);

      const promise = listAntigravityHistory({ timeoutMs: 15, includeWorkspaces: false });

      await expect(promise).rejects.toThrow('获取 Antigravity 历史对话超时');
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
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
      const promise = selectAntigravityHistory(config, ['--resume'], { includeWorkspaces: false });
      child.stdout.emit('data', Buffer.from('Saved conversations: 0'));
      child.emit('close', 0);

      await expect(promise).rejects.toMatchObject({ code: 'NO_CONVERSATION_FOUND' });
    });

    it('非交互终端应拒绝恢复历史', async () => {
      Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
      const child = createMockChild();
      spawn.mockReturnValue(child);
      const promise = selectAntigravityHistory(config, ['--resume'], { includeWorkspaces: false });
      child.stdout.emit('data', Buffer.from(SAMPLE_OUTPUT));
      child.emit('close', 0);

      await expect(promise).rejects.toThrow('恢复历史需要交互终端');
    });

    it('无工作区元数据时支持分页、确认返回、恢复、新建与取消', async () => {
      const promptSpy = jest.spyOn(BaseCommand.prototype, 'promptWithESCAndDefault');
      const destroySpy = jest.spyOn(BaseCommand.prototype, 'destroy').mockImplementation(() => {});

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

      spawnList();
      promptSpy
        .mockResolvedValueOnce({ conversationId: 'more' })
        .mockResolvedValueOnce({ conversationId: '00000000-0000-0000-0000-000000000001' })
        .mockResolvedValueOnce({ confirmed: false })
        .mockResolvedValueOnce({ conversationId: '00000000-0000-0000-0000-000000000001' })
        .mockResolvedValueOnce({ confirmed: true });

      const chosen = await selectAntigravityHistory(config, ['--resume', '--dangerously-skip-permissions'], { includeWorkspaces: false });
      expect(chosen).toEqual({
        launchArgs: ['--dangerously-skip-permissions'],
        conversationId: '00000000-0000-0000-0000-000000000001'
      });

      spawnList();
      promptSpy.mockResolvedValueOnce({ conversationId: 'new' });
      const fresh = await selectAntigravityHistory(config, ['--resume', '--dangerously-skip-permissions'], { includeWorkspaces: false });
      expect(fresh).toEqual({ launchArgs: ['--dangerously-skip-permissions'], conversationId: null });

      spawnList();
      promptSpy.mockResolvedValueOnce({ conversationId: null });
      const cancelled = await selectAntigravityHistory(config, ['--resume'], { includeWorkspaces: false });
      expect(cancelled).toBeNull();

      spawnList();
      promptSpy
        .mockResolvedValueOnce({ conversationId: '00000000-0000-0000-0000-000000000001' })
        .mockResolvedValueOnce({ confirmed: null });
      const escCancelled = await selectAntigravityHistory(config, ['--resume'], { includeWorkspaces: false });
      expect(escCancelled).toBeNull();

      expect(destroySpy).toHaveBeenCalledTimes(4);
    });

    it('存在工作区元数据时应展示文件夹名称、优先分组当前目录并支持切换其他项目', async () => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'akm-agy-group-'));
      const currentRepo = path.join(tmpDir, 'current-repo');
      const otherRepo = path.join(tmpDir, 'other-repo');
      await fs.ensureDir(currentRepo);
      await fs.ensureDir(otherRepo);

      try {
        const dbPath = path.join(tmpDir, 'conversation_summaries.db');
        const created = createTempSummaryDb(dbPath, [
          ['22222222-2222-2222-2222-222222222222', [pathToFileURL(currentRepo).href]],
          ['11111111-1111-1111-1111-111111111111', [pathToFileURL(otherRepo).href]]
        ]);
        if (!created) return;

        const promptSpy = jest.spyOn(BaseCommand.prototype, 'promptWithESCAndDefault');
        jest.spyOn(BaseCommand.prototype, 'destroy').mockImplementation(() => {});

        const child = createMockChild();
        spawn.mockReturnValueOnce(child);
        process.nextTick(() => {
          child.stdout.emit('data', Buffer.from(SAMPLE_OUTPUT));
          child.emit('close', 0);
        });

        promptSpy
          .mockResolvedValueOnce({ conversationId: 'other' })
          .mockResolvedValueOnce({ conversationId: 'back' })
          .mockResolvedValueOnce({ conversationId: 'other' })
          .mockResolvedValueOnce({ conversationId: '11111111-1111-1111-1111-111111111111' })
          .mockResolvedValueOnce({ confirmed: true });

        const chosen = await selectAntigravityHistory(
          config,
          ['--resume'],
          { dataDir: tmpDir, cwd: currentRepo }
        );

        expect(chosen).toEqual({
          launchArgs: [],
          conversationId: '11111111-1111-1111-1111-111111111111'
        });

        // 首次提示仅展示当前文件夹条目，且带有文件夹名称和“查看其他项目历史”
        const firstPrompt = promptSpy.mock.calls[0][0];
        expect(firstPrompt.choices[0].name).toContain('current-repo');
        expect(firstPrompt.choices.some(c => c.value === 'other')).toBe(true);

        // 切换到其他项目后展示 other-repo 与“返回当前文件夹”
        const otherPrompt = promptSpy.mock.calls[1][0];
        expect(otherPrompt.choices.some(c => c.name.includes('other-repo'))).toBe(true);
        expect(otherPrompt.choices.some(c => c.value === 'back')).toBe(true);

        // 确认页包含完整目录路径
        const confirmPrompt = promptSpy.mock.calls[4][0];
        expect(confirmPrompt.message).toContain(`目录: ${otherRepo}`);

        // 当前目录无历史时，默认选择新建会话并提示可查看其他项目
        const emptyRepo = path.join(tmpDir, 'empty-repo');
        await fs.ensureDir(emptyRepo);
        const child2 = createMockChild();
        spawn.mockReturnValueOnce(child2);
        process.nextTick(() => {
          child2.stdout.emit('data', Buffer.from(SAMPLE_OUTPUT));
          child2.emit('close', 0);
        });
        promptSpy.mockResolvedValueOnce({ conversationId: 'new' });
        const freshRes = await selectAntigravityHistory(config, ['--resume'], { dataDir: tmpDir, cwd: emptyRepo });
        expect(freshRes).toEqual({ launchArgs: [], conversationId: null });
        const emptyPrompt = promptSpy.mock.calls[5][0];
        expect(emptyPrompt.message).toContain('当前文件夹没有历史对话');
        expect(emptyPrompt.default).toBe('new');
      } finally {
        await fs.remove(tmpDir);
      }
    });
  });
});
