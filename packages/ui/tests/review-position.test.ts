import { expect, it } from 'vitest';
import { parseDiff } from '@diffity/parser';
import { captureLine, findSavedLine } from '../src/lib/review-position';

function addedFile(...lines: string[]) {
  const patch = [
    'diff --git a/example.txt b/example.txt',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/example.txt',
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
  ].join('\n');
  return parseDiff(patch).files[0];
}

it('follows saved code that moved away from its original line number', () => {
  const anchor = captureLine(addedFile('first', 'saved'), 'add::2')!;

  const restored = findSavedLine(addedFile('inserted', 'first', 'saved'), anchor);

  expect(restored).toBe('add::3');
});

it('falls back to the file when the saved code would match more than one new line', () => {
  const anchor = captureLine(addedFile('first', 'saved'), 'add::2')!;

  const restored = findSavedLine(addedFile('inserted', 'saved', 'saved'), anchor);

  expect(restored).toBeNull();
});
