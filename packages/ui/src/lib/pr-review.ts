import type { DiffLine } from '@diffity/parser';
import type { CommentSide } from '../components/comments/types';

export function lineNumber(line: DiffLine, side: CommentSide) {
  return side === 'old' ? line.oldLineNumber : line.newLineNumber;
}
