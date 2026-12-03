import assert from 'node:assert/strict';
import fs from 'node:fs';
import { appendFile, mkdtemp, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { DEFAULT_CONFIG, readConfig } from '../src/config.ts';
import { loadPromptHistory } from '../src/history.ts';
import { SessionFileCache } from '../src/session-files.ts';

async function fixture(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-history-test-'));
  const previous = process.env['PI_CODING_AGENT_DIR'];
  process.env['PI_CODING_AGENT_DIR'] = cwd;
  t.after(async () => {
    if (previous === undefined) delete process.env['PI_CODING_AGENT_DIR'];
    else process.env['PI_CODING_AGENT_DIR'] = previous;
    await rm(cwd, { recursive: true, force: true });
  });
  return { cwd, sessionDir: cwd, cache: new SessionFileCache() };
}

function message(content: string | object, time: number) {
  return JSON.stringify({
    type: 'message',
    id: `id${time}`,
    parentId: null,
    timestamp: new Date(time).toISOString(),
    message: typeof content === 'string' ? { role: 'user', content } : content,
  });
}

async function writeSession(
  cwd: string,
  lines: string[],
  name = 'valid.jsonl',
  savedCwd?: string | null,
) {
  const path = join(cwd, name);
  await writeFile(
    path,
    [
      JSON.stringify({
        type: 'session',
        version: 3,
        id: 'history-test',
        cwd: savedCwd === null ? undefined : (savedCwd ?? cwd),
        timestamp: new Date(0).toISOString(),
      }),
      ...lines,
    ].join('\n') + '\n',
  );
  return path;
}

test('fresh reads merge duplicates and keep the latest original text and top N', async (t) => {
  const options = await fixture(t);
  const file = await writeSession(options.cwd, [
    message('old one', 10),
    message('repeat\n  line', 20),
  ]);
  const extra = [
    { text: 'memory only', time: 40 },
    { text: '  repeat\n  line\n', time: 30 },
  ];
  const config = { ...DEFAULT_CONFIG, historyLimit: 3 };
  assert.deepEqual((await loadPromptHistory({ ...options, config, extra })).prompts, [
    'old one',
    '  repeat\n  line\n',
    'memory only',
  ]);
  await appendFile(file, message('new on disk', 50) + '\n');
  assert.deepEqual((await loadPromptHistory({ ...options, config, extra })).prompts, [
    '  repeat\n  line\n',
    'memory only',
    'new on disk',
  ]);
});

test('applies live configuration to saved and unsaved input including slash and bash commands', async (t) => {
  const options = await fixture(t);
  await writeSession(options.cwd, [
    message('/literal', 10),
    message({ role: 'bashExecution', command: 'echo test', output: 'never show this' }, 20),
    message({ role: 'bashExecution', command: 'ls', excludeFromContext: true }, 30),
    message('<skill name="test" location="/test/SKILL.md">\nbody\n</skill>', 35),
    message('  ', 40),
  ]);
  const extra = [
    { text: '  /memory', time: 50 },
    { text: '\n\t', time: 60 },
    { text: '!!pwd', time: 70 },
    { text: '!date', time: 80 },
    { text: '/skill:live', time: 90 },
  ];
  const ordinary = ['/literal', '  /memory'];
  const settingsFile = join(options.cwd, 'pi-prompt-history.json');
  assert.deepEqual(await readConfig(), { config: DEFAULT_CONFIG });
  assert.deepEqual((await loadPromptHistory({ ...options, extra })).prompts, [
    '/literal',
    '!echo test',
    '!!ls',
    '/skill:test',
    '  /memory',
    '!!pwd',
    '!date',
    '/skill:live',
  ]);
  for (const [settings, expected] of [
    [
      { excludeSkillPrompts: true },
      ['/literal', '!echo test', '!!ls', '  /memory', '!!pwd', '!date'],
    ],
    [{ excludeBashPrompts: true }, ['/literal', '/skill:test', '  /memory', '/skill:live']],
    [{ excludeSkillPrompts: true, excludeBashPrompts: true }, ordinary],
    [
      { excludePrefixes: ['/'], excludeSkillBlocks: true, excludeBashPrompts: true },
      ['/literal', '/skill:test', '  /memory', '/skill:live'],
    ],
  ] as const) {
    await writeFile(settingsFile, JSON.stringify(settings));
    const { config, warning } = await readConfig();
    assert.equal(warning, undefined);
    assert.deepEqual((await loadPromptHistory({ ...options, extra, config })).prompts, expected);
  }
});

test('restores multiline Skill arguments and merges saved commands with raw input before limiting', async (t) => {
  const options = await fixture(t);
  const block = '<skill name="demo" location="/skills/demo/SKILL.md">\nbody\n</skill>';
  await writeSession(options.cwd, [
    message('older prompt', 10),
    message(`${block}\n\nrun\n  this`, 20),
  ]);
  assert.deepEqual((await loadPromptHistory(options)).prompts, [
    'older prompt',
    '/skill:demo run\n  this',
  ]);

  const raw = '/skill:demo   run\n  this';
  const extra = [{ text: raw, time: 30 }];
  const config = { ...DEFAULT_CONFIG, historyLimit: 2 };
  assert.deepEqual((await loadPromptHistory({ ...options, config, extra })).prompts, [
    'older prompt',
    raw,
  ]);
});

test('malformed settings and invalid individual values do not stop history', async (t) => {
  const { cwd } = await fixture(t);
  const file = join(cwd, 'pi-prompt-history.json');
  for (const content of [
    '{broken',
    'null',
    '[]',
    '{"historyLimit":0,"excludeSkillPrompts":0,"excludeBashPrompts":[]}',
  ]) {
    await writeFile(file, content);
    const { config, warning } = await readConfig();
    assert.deepEqual(config, DEFAULT_CONFIG);
    assert.ok(warning);
  }
});

test('keeps valid JSONL rows around malformed rows and ignores an incomplete tail', async (t) => {
  const options = await fixture(t);
  const file = await writeSession(options.cwd, [
    message('before', 10),
    '{secret',
    'null',
    message('after', 20),
  ]);
  await appendFile(file, message('still writing', 30).slice(0, -2));
  const open = t.mock.method(fs, 'createReadStream');
  const result = await loadPromptHistory(options);
  assert.deepEqual(result, { prompts: ['before', 'after'], warning: 'Invalid session lines: 2' });
  assert.deepEqual(await loadPromptHistory(options), result);
  assert.equal(open.mock.callCount(), 2);
  await appendFile(file, '}}\n');
  assert.deepEqual((await loadPromptHistory(options)).prompts, [
    'before',
    'after',
    'still writing',
  ]);
});

test('retains memory on a listing failure and retries; an unreadable file is isolated', async (t) => {
  const options = await fixture(t);
  const extra = [{ text: 'memory', time: 100 }];
  await writeSession(options.cwd, [message('saved', 20)]);
  const blocked = join(options.cwd, 'blocked');
  await writeFile(blocked, 'not a directory');
  assert.deepEqual(await loadPromptHistory({ ...options, sessionDir: blocked, extra }), {
    prompts: ['memory'],
    warning: 'Could not list sessions',
  });
  const broken = await writeSession(options.cwd, [message('unreadable', 30)], 'broken.jsonl');
  const open = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (...args: Parameters<typeof open>) => {
    if (args[0] === broken) throw new Error('sensitive path');
    return open(...args);
  });
  assert.deepEqual(await loadPromptHistory({ ...options, extra }), {
    prompts: ['saved', 'memory'],
    warning: 'Unreadable sessions: 1',
  });
  await rename(broken, join(options.cwd, 'ignored.txt'));
  assert.deepEqual(await loadPromptHistory({ ...options, extra }), {
    prompts: ['saved', 'memory'],
  });
});

test('reads each session once, reuses unchanged files, and observes additions, replacements and deletions', async (t) => {
  const options = await fixture(t);
  const a = await writeSession(options.cwd, [message('a', 10), message('last', 50)], 'a.jsonl');
  const b = await writeSession(options.cwd, [message('b', 20)], 'b.jsonl');
  const open = t.mock.method(fs, 'createReadStream');
  assert.deepEqual(await loadPromptHistory(options), { prompts: ['a', 'b', 'last'] });
  assert.deepEqual(open.mock.calls.map(({ arguments: [path] }) => path).sort(), [a, b]);
  open.mock.resetCalls();
  assert.deepEqual(await loadPromptHistory({ ...options, scope: 'all' }), {
    prompts: ['a', 'b', 'last'],
  });
  assert.equal(open.mock.callCount(), 0);

  await appendFile(a, message('append', 30) + '\n');
  assert.deepEqual(await loadPromptHistory(options), { prompts: ['a', 'b', 'append', 'last'] });
  assert.deepEqual(
    open.mock.calls.map(({ arguments: [path] }) => path),
    [a],
  );
  open.mock.resetCalls();

  const original = await stat(a);
  const replacement = await writeSession(
    options.cwd,
    [message('c', 10), message('last', 50), message('append', 30)],
    'new.tmp',
  );
  await utimes(replacement, original.atime, original.mtime);
  await rename(replacement, a);
  await rm(b);
  const d = await writeSession(options.cwd, [message('d', 40)], 'd.jsonl');
  assert.deepEqual(await loadPromptHistory(options), { prompts: ['c', 'append', 'd', 'last'] });
  assert.deepEqual(open.mock.calls.map(({ arguments: [path] }) => path).sort(), [a, d]);
});

test('orders equal timestamps by session activity and filename, with memory last', async (t) => {
  const options = await fixture(t);
  const assistant = (timestamp: number) =>
    message({ role: 'assistant', content: [], timestamp }, 10);
  await writeSession(options.cwd, [message(' a ', 10), assistant(50)], 'a.jsonl');
  await writeSession(options.cwd, [message('a', 10), message('b', 10), assistant(40)], 'b.jsonl');
  await writeSession(options.cwd, [message('c', 10), assistant(40)], 'c.jsonl');
  await writeSession(
    options.cwd,
    [
      JSON.stringify({ type: 'message', message: { role: 'user', content: 'missing timestamp' } }),
      assistant(30),
    ],
    'd.jsonl',
  );
  const extra = [{ text: 'memory', time: 10 }];
  assert.deepEqual(await loadPromptHistory({ ...options, extra }), {
    prompts: ['b', 'c', ' a ', 'memory', 'missing timestamp'],
  });
});

test('includes older sessions without cwd in the default folder, but not in custom current scope', async (t) => {
  const options = await fixture(t);
  await writeSession(options.cwd, [message('custom legacy', 10)], 'legacy.jsonl', null);
  assert.deepEqual(await loadPromptHistory(options), { prompts: [] });
  assert.deepEqual(await loadPromptHistory({ ...options, scope: 'all' }), {
    prompts: ['custom legacy'],
  });
  const dir = SessionManager.create(options.cwd).getSessionDir();
  await writeSession(dir, [message('default legacy', 10)], 'legacy.jsonl', null);
  assert.deepEqual(await loadPromptHistory({ cwd: options.cwd }), { prompts: ['default legacy'] });
});

test('does not cache an aborted read or a file changed during the scan', async (t) => {
  const options = await fixture(t);
  const file = await writeSession(options.cwd, [message('before', 10)]);
  const controller = new AbortController();
  const open = fs.createReadStream;
  let changed = false;
  const mock = t.mock.method(fs, 'createReadStream', (...args: Parameters<typeof open>) => {
    const stream = open(...args);
    if (!controller.signal.aborted) stream.once('data', () => controller.abort());
    else if (!changed)
      stream.once('data', () => {
        fs.appendFileSync(file, message('after', 20) + '\n');
        changed = true;
      });
    return stream;
  });
  await assert.rejects(loadPromptHistory({ ...options, signal: controller.signal }), {
    name: 'AbortError',
  });
  assert.deepEqual(await loadPromptHistory(options), { prompts: ['before'] });
  assert.deepEqual(await loadPromptHistory(options), { prompts: ['before', 'after'] });
  assert.deepEqual(await loadPromptHistory(options), { prompts: ['before', 'after'] });
  assert.equal(mock.mock.callCount(), 3);
});
