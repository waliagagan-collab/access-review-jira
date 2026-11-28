// Forge's runtime fails a queue retry request without retryData (TypeError ERR_INVALID_ARG_TYPE in its
// wrapper, seen November 2026): the retry turns into a failed invocation that Forge repeats every
// 15 minutes for a day. So every InvocationError the app returns must carry retryData.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const sourceFiles = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(js|jsx|mjs)$/.test(name) ? [path] : [];
  });

test('every retry request sends retryData', () => {
  const key = 'new InvocationError(';
  const calls = [];
  for (const file of sourceFiles(fileURLToPath(new URL('../src', import.meta.url)))) {
    const text = readFileSync(file, 'utf8');
    for (let at = text.indexOf(key); at >= 0; at = text.indexOf(key, at + 1)) {
      // The call runs to the bracket that closes it.
      let depth = 0;
      let end = at + key.length - 1;
      for (; end < text.length; end++) {
        if (text[end] === '(') depth++;
        else if (text[end] === ')' && --depth === 0) break;
      }
      calls.push({ file, ok: text.slice(at, end).includes('retryData') });
    }
  }
  assert.ok(calls.length > 0, 'the app returns retry requests');
  assert.deepEqual(calls.filter((c) => !c.ok).map((c) => c.file), []);
});
