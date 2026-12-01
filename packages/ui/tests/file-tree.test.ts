import { describe, expect, it } from 'vitest';
import type { DiffFile } from '@diffity/parser';
import { buildFileTree, filterTree, filterTreeToPaths, flattenTreeFiles, sortFilesByTree } from '../src/lib/file-tree';

function makeFile(path: string): DiffFile {
  return {
    oldPath: path,
    newPath: path,
    status: 'modified',
    additions: 1,
    deletions: 0,
    hunks: [],
    isBinary: false,
  };
}

describe('filterTreeToPaths', () => {
  it('keeps only matching files and the directories needed to reach them', () => {
    const tree = buildFileTree([
      makeFile('src/app.ts'),
      makeFile('src/nested/utils.ts'),
      makeFile('tests/app.test.ts'),
    ]);

    const filtered = filterTreeToPaths(tree, new Set(['src/nested/utils.ts']));

    expect(filtered).toHaveLength(1);
    expect(filtered[0]).toMatchObject({ type: 'dir', name: 'src' });

    if (filtered[0].type !== 'dir') {
      throw new Error('Expected directory node');
    }

    expect(filtered[0].children).toHaveLength(1);
    expect(filtered[0].children[0]).toMatchObject({ type: 'dir', name: 'nested' });
  });

  it('returns an empty tree when nothing matches', () => {
    const tree = buildFileTree([makeFile('src/app.ts')]);

    expect(filterTreeToPaths(tree, new Set(['docs/readme.md']))).toEqual([]);
  });
});

describe('filterTree', () => {
  it.each([
    { search: 'old-name', expected: ['new/place.ts'] },
    { search: 'place', expected: ['new/place.ts'] },
    { search: 'missing', expected: [] },
  ])('matches a renamed file by either path when searching "$search"', ({ search, expected }) => {
    const renamed: DiffFile = { ...makeFile('new/place.ts'), oldPath: 'old/old-name.ts', status: 'renamed' };

    const filtered = filterTree(buildFileTree([renamed, makeFile('other.ts')]), search);

    expect(flattenTreeFiles(filtered).map(file => file.path).filter(path => path !== 'other.ts')).toEqual(expected);
  });

  it.each(['dev', 'null'])('does not match an added file by its /dev/null old path when searching "%s"', search => {
    const added: DiffFile = { ...makeFile('src/fresh.ts'), oldPath: '/dev/null', status: 'added' };

    expect(filterTree(buildFileTree([added]), search)).toEqual([]);
  });
});

describe('sortFilesByTree', () => {
  it('orders files to match the tree: directories first, then alphabetical', () => {
    const files = [
      makeFile('zebra.ts'),
      makeFile('src/app.ts'),
      makeFile('README.md'),
      makeFile('src/nested/utils.ts'),
      makeFile('tests/app.test.ts'),
    ];

    const ordered = sortFilesByTree(files).map(f => f.newPath);

    expect(ordered).toEqual([
      'src/nested/utils.ts',
      'src/app.ts',
      'tests/app.test.ts',
      'README.md',
      'zebra.ts',
    ]);
  });

  it('preserves the original file objects', () => {
    const files = [makeFile('b.ts'), makeFile('a.ts')];

    const ordered = sortFilesByTree(files);

    expect(ordered).toHaveLength(2);
    expect(ordered[0]).toBe(files[1]);
    expect(ordered[1]).toBe(files[0]);
  });
});
