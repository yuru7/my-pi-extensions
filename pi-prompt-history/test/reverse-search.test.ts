import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import type { Theme } from '@earendil-works/pi-coding-agent';
import { type TUI, visibleWidth } from '@earendil-works/pi-tui';
import { ReverseSearch } from '../src/reverse-search.ts';

const theme = { fg: (_colour: string, text: string) => text } as unknown as Theme;

function open(prompts: string[], loadAll = async () => ({ prompts: [] as string[] })) {
  const terminal = { rows: 40 };
  let renders = 0;
  let picked: string | null | undefined;
  const tui = { terminal, requestRender: () => renders++ } as unknown as TUI;
  const search = new ReverseSearch(
    '',
    (scope) => (scope === 'all' ? loadAll() : Promise.resolve({ prompts })),
    tui,
    theme,
    (value) => {
      picked = value;
    },
  );
  return { search, terminal, picked: () => picked, renders: () => renders };
}

test('keeps the current-folder selection when all-folder history finishes loading', async () => {
  const { promise, resolve } = Promise.withResolvers<{ prompts: string[] }>();
  const { search, picked } = open(['older', 'newer'], () => promise);
  await setImmediate();
  search.handleInput('\t');
  search.handleInput('\t');
  search.handleInput('\x1b[A');
  resolve({ prompts: ['elsewhere'] });
  await setImmediate();
  search.handleInput('\r');
  assert.equal(picked(), 'older');
});

for (const [name, keys, expected] of [
  ['pasted text', ['\x1b[200~deploy\x1b[201~'], 'deploy app'],
  ['typed characters outside the basic plane', ['🚀'], 'ship it 🚀'],
  ['whole-character backspace', ['r', '🚀', '\x7f'], 'run tests'],
  ['characters typed as Kitty key codes', ['\x1b[100u'], 'deploy app'],
] as const) {
  test(`filters by ${name}`, async () => {
    const { search, picked } = open(['deploy app', 'ship it 🚀', 'run tests']);
    await setImmediate();
    for (const key of keys) search.handleInput(key);
    search.handleInput('\r');
    assert.equal(picked(), expected);
  });
}

test('uses chronological order even when an older match has a higher score', async () => {
  const { search, picked } = open(['find', 'unrelated', 'finally named']);
  await setImmediate();
  search.handleInput('find');
  assert.deepEqual(search.render(100).slice(1, 3), ['  find', '> finally named']);
  search.handleInput('\x12');
  assert.ok(search.render(100).includes('> find'));
  search.handleInput('\x1b[B');
  search.handleInput('\r');
  assert.equal(picked(), 'finally named');
});

test('keeps the input visible and pages by the resized list height', async () => {
  const { search, terminal } = open(Array.from({ length: 12 }, (_, i) => `prompt ${i}`));
  await setImmediate();
  terminal.rows = 5;
  assert.deepEqual(search.render(80).slice(1, 3), ['  prompt 10', '> prompt 11']);
  search.handleInput('\x1b[5~');
  assert.ok(search.render(80).includes('> prompt 9'));
  search.handleInput('\x1b[6~');
  assert.ok(search.render(80).includes('> prompt 11'));
  for (const rows of [5, 4, 3, 2, 1]) {
    terminal.rows = rows;
    search.handleInput('日本語🚀');
    const lines = search.render(11);
    assert.ok(lines.length <= rows);
    assert.ok(lines.every((line) => visibleWidth(line) <= 11));
    assert.match(lines.at(-1)!, /^Search:/);
  }
});

test('shows an empty state and cancels without repainting after a late result', async () => {
  const { promise, resolve } = Promise.withResolvers<{ prompts: string[] }>();
  const { search, picked, renders } = open([], () => promise);
  await setImmediate();
  assert.ok(search.render(80).includes('No matching prompts'));
  search.handleInput('\r');
  assert.equal(picked(), undefined);
  search.handleInput('\t');
  assert.ok(search.render(80).includes('Loading history…'));
  search.handleInput('\x03');
  assert.equal(picked(), null);
  const before = renders();
  resolve({ prompts: ['late'] });
  await setImmediate();
  assert.equal(renders(), before);
});
