import type { DiffHunk } from '@diffity/parser';
import type { HighlightedTokens } from '../hooks/use-highlighter';
import type { SyntaxToken } from './syntax-token';

type Highlight = (code: string) => HighlightedTokens[] | null;

// Git numbers a zero-count hunk by the line before it.
function firstOldLine(hunk: DiffHunk) {
  return hunk.oldCount === 0 ? hunk.oldStart + 1 : hunk.oldStart;
}

export function oldLinesFromHunks(hunks: DiffHunk[]) {
  return hunks.flatMap(hunk => hunk.lines.filter(line => line.type !== 'add').map(line => line.content));
}

function applyHunks(oldLines: string[], hunks: DiffHunk[]) {
  const newLines: string[] = [];
  let oldCursor = 1;
  for (const hunk of hunks) {
    for (; oldCursor < firstOldLine(hunk); oldCursor++) {
      newLines.push(oldLines[oldCursor - 1] ?? '');
    }
    for (const line of hunk.lines) {
      if (line.type !== 'delete') newLines.push(line.content);
      if (line.type !== 'add') oldCursor++;
    }
  }
  for (; oldCursor <= oldLines.length; oldCursor++) {
    newLines.push(oldLines[oldCursor - 1]);
  }
  return newLines;
}

// Highlights each side of the file as one document so a line inside an
// embedded block (such as a script or style tag) keeps its surrounding
// grammar. Returns null when the hunks don't line up with the file content.
export function buildFileSyntaxMap(hunks: DiffHunk[], oldLines: string[], highlight: Highlight) {
  const newLines = applyHunks(oldLines, hunks);
  const lines = hunks.flatMap(hunk => hunk.lines);
  const aligned = lines.every(line =>
    (line.type === 'add' || oldLines[line.oldLineNumber! - 1] === line.content)
    && (line.type === 'delete' || newLines[line.newLineNumber! - 1] === line.content));
  if (!aligned) return null;

  const hasDeletes = lines.some(line => line.type === 'delete');
  const newTokens = highlight(newLines.join('\n'));
  const oldTokens = hasDeletes ? highlight(oldLines.join('\n')) : null;
  if (!newTokens || (hasDeletes && !oldTokens)) return null;

  const map = new Map<string, SyntaxToken[]>();
  newTokens.forEach((line, index) => map.set(`context-${index + 1}`, line.tokens));
  for (const line of lines) {
    if (line.type === 'delete') map.set(`delete-${line.oldLineNumber}`, oldTokens![line.oldLineNumber! - 1].tokens);
    else if (line.type === 'add') map.set(`add-${line.newLineNumber}`, newTokens[line.newLineNumber! - 1].tokens);
  }
  return map;
}
