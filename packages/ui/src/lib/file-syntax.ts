import type { DiffHunk, DiffLine } from '@diffity/parser';
import type { GrammarState } from 'shiki/types';
import type { HighlightedSegment } from '../hooks/use-highlighter';
import type { SyntaxToken } from './syntax-token';

export type HighlightSegment = (code: string, grammarState?: GrammarState) => HighlightedSegment | null;

interface Gap { lines: string[]; oldStart: number; newStart: number }

type Segment = ({ type: 'gap' } & Gap) | { type: 'hunk'; lines: DiffLine[] };

const CHUNK_LINES = 200;
const SLICE_MS = 8;

// Git numbers a zero-count hunk by the line before it.
function firstOldLine(hunk: DiffHunk) {
  return hunk.oldCount === 0 ? hunk.oldStart + 1 : hunk.oldStart;
}

export function oldLinesFromHunks(hunks: DiffHunk[]) {
  return hunks.flatMap(hunk => hunk.lines.filter(line => line.type !== 'add').map(line => line.content));
}

// Keep unchanged gaps and substitute the other side of each hunk.
export function applyHunks(hunks: DiffHunk[], lines: string[], from: 'old' | 'new') {
  const result: string[] = [];
  let cursor = 0;
  const inserted = from === 'old' ? 'add' : 'delete';
  const removed = from === 'old' ? 'delete' : 'add';
  for (const hunk of hunks) {
    const start = from === 'old' ? firstOldLine(hunk) - 1 : hunk.newCount === 0 ? hunk.newStart : hunk.newStart - 1;
    if (start < cursor || start > lines.length) return null;
    while (cursor < start) result.push(lines[cursor++]);
    for (const line of hunk.lines) {
      if (line.type !== inserted && lines[cursor++] !== line.content) return null;
      if (line.type !== removed) result.push(line.content);
    }
  }
  return result.concat(lines.slice(cursor));
}

export function restoreOldLines(hunks: DiffHunk[], newLines: string[]) {
  return applyHunks(hunks, newLines, 'new');
}

// Splits the file into the hunks and the unchanged gaps between them, plus the
// unchanged tail. Returns null when the hunks don't line up with the file content.
function splitSegments(hunks: DiffHunk[], oldLines: string[]) {
  const segments: Segment[] = [];
  let oldCursor = 1;
  let newCursor = 1;
  for (const hunk of hunks) {
    const gap = firstOldLine(hunk) - oldCursor;
    if (gap < 0 || oldCursor - 1 + gap > oldLines.length) return null;
    if (gap > 0) segments.push({ type: 'gap', lines: oldLines.slice(oldCursor - 1, oldCursor - 1 + gap), oldStart: oldCursor, newStart: newCursor });
    oldCursor += gap;
    newCursor += gap;
    for (const line of hunk.lines) {
      if (line.type !== 'add' && (line.oldLineNumber !== oldCursor || oldLines[oldCursor - 1] !== line.content)) return null;
      if (line.type !== 'delete' && line.newLineNumber !== newCursor) return null;
      if (line.type !== 'add') oldCursor++;
      if (line.type !== 'delete') newCursor++;
    }
    segments.push({ type: 'hunk', lines: hunk.lines });
  }
  const tail: Gap = { lines: oldLines.slice(oldCursor - 1), oldStart: oldCursor, newStart: newCursor };
  return { segments, tail };
}

function sameState(a: GrammarState | undefined, b: GrammarState | undefined) {
  return JSON.stringify(a?.getScopes()) === JSON.stringify(b?.getScopes());
}

// An unchanged line is only stored under its old line number when its old-side
// tokens differ from the new-side ones, which happens after a change opens or
// closes an embedded block.
function setOldContext(map: Map<string, SyntaxToken[]>, oldLineNumber: number | null, oldTokens: SyntaxToken[], newTokens: SyntaxToken[] | undefined) {
  if (JSON.stringify(oldTokens) !== JSON.stringify(newTokens)) map.set(`old-context-${oldLineNumber}`, oldTokens);
}

// Highlights each side of the file from the top so a line inside an embedded
// block (such as a script or style tag) keeps its surrounding grammar. The
// unchanged lines above the first hunk are tokenized once and shared by both
// sides. After a hunk the sides carry their own grammar state, and the old side
// is only tokenized through unchanged lines while its state differs from the
// new side's. Work stops after the last hunk, and the lines below it are
// tokenized when loadTail is called. Returns null when cancelled or when the
// hunks don't line up with the file content.
export async function buildFileSyntaxMap(
  hunks: DiffHunk[],
  oldLines: string[] | null,
  highlight: HighlightSegment,
  isCancelled: () => boolean,
) {
  const split = oldLines === null
    ? { segments: hunks.map(hunk => ({
        type: firstOldLine(hunk) === 1 ? 'hunk' as const : 'partial' as const,
        lines: hunk.lines,
      })), tail: null }
    : splitSegments(hunks, oldLines);
  if (!split) return null;

  let sliceStart = performance.now();
  const yieldIfDue = async () => {
    if (performance.now() - sliceStart < SLICE_MS) return;
    await new Promise(resolve => setTimeout(resolve));
    sliceStart = performance.now();
  };

  const tokenize = async (lines: string[], state: GrammarState | undefined) => {
    const tokens: HighlightedSegment['lines'] = [];
    for (let i = 0; i < lines.length; i += CHUNK_LINES) {
      await yieldIfDue();
      if (isCancelled()) return null;
      const chunk = highlight(lines.slice(i, i + CHUNK_LINES).join('\n'), state);
      if (!chunk) return null;
      tokens.push(...chunk.lines);
      state = chunk.state;
    }
    return { tokens, state };
  };

  let newState: GrammarState | undefined;
  let oldState: GrammarState | undefined;
  let diverged = false;

  const addGap = async (gap: Gap, map: Map<string, SyntaxToken[]>) => {
    const newResult = await tokenize(gap.lines, newState);
    if (!newResult) return false;
    newResult.tokens.forEach((line, i) => map.set(`context-${gap.newStart + i}`, line.tokens));
    newState = newResult.state;
    if (!diverged) {
      oldState = newState;
      return true;
    }
    const oldResult = await tokenize(gap.lines, oldState);
    if (!oldResult) return false;
    oldResult.tokens.forEach((line, i) => setOldContext(map, gap.oldStart + i, line.tokens, newResult.tokens[i].tokens));
    oldState = oldResult.state;
    diverged = !sameState(oldState, newState);
    return true;
  };

  const map = new Map<string, SyntaxToken[]>();
  for (const segment of split.segments) {
    if (segment.type === 'gap') {
      if (!await addGap(segment, map)) return null;
      continue;
    }

    // A partial hunk may start inside a string. A closing delimiter mustn't
    // change the grammar for every subsequent line.
    if (segment.type === 'partial') {
      for (const line of segment.lines) {
        await yieldIfDue();
        if (isCancelled()) return null;
        const tokens = highlight(line.content)?.lines[0]?.tokens;
        if (tokens) map.set(`${line.type}-${line.newLineNumber ?? line.oldLineNumber}`, tokens);
      }
      continue;
    }

    const newSide = segment.lines.filter(line => line.type !== 'delete');
    const newResult = await tokenize(newSide.map(line => line.content), newState);
    if (!newResult) return null;
    newSide.forEach((line, i) => map.set(`${line.type}-${line.newLineNumber}`, newResult.tokens[i].tokens));
    newState = newResult.state;

    const oldSide = segment.lines.filter(line => line.type !== 'add');
    const oldResult = await tokenize(oldSide.map(line => line.content), oldState);
    if (!oldResult) return null;
    oldSide.forEach((line, i) => {
      if (line.type === 'delete') map.set(`delete-${line.oldLineNumber}`, oldResult.tokens[i].tokens);
      else setOldContext(map, line.oldLineNumber, oldResult.tokens[i].tokens, map.get(`context-${line.newLineNumber}`));
    });
    oldState = oldResult.state;
    diverged = !sameState(oldState, newState);
  }

  const { tail } = split;
  const loadTail = async () => {
    const tailMap = new Map<string, SyntaxToken[]>();
    return tail && await addGap(tail, tailMap) ? tailMap : new Map<string, SyntaxToken[]>();
  };

  return { map, loadTail };
}
