import { expect, it } from 'vitest';
import { createRestoreOffset, fileLayout } from '../src/lib/review-position';

const original = { width: 800, height: 600 };
const saved = { revision: 'abc', layout: fileLayout('split', original), offset: 150 };

it.each([
  { width: 700, height: 600 },
  { width: 800, height: 150 },
])('falls back to the file header if the matched offset is still unusable at the deadline ($width × $height)', size => {
  const offset = createRestoreOffset(saved, 'split');

  expect(offset(original, false)).toBe(150);
  expect(offset(size, false)).toBeUndefined();
  expect(offset(size, true)).toBe(0);
});

it('recovers the offset after temporary measurements before and after a match', () => {
  const offset = createRestoreOffset(saved, 'split');

  expect(offset({ width: 800, height: 500 }, false)).toBeUndefined();
  expect(offset(original, false)).toBe(150);
  expect(offset({ width: 700, height: 600 }, false)).toBeUndefined();
  expect(offset({ width: 800, height: 650 }, true)).toBe(150);
});
