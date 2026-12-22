import type { CommentAuthor, CommentSide, LineSelection } from './types';
import { CommentForm } from './comment-form';

interface CommentFormRowProps {
  colSpan: number;
  filePath: string;
  side: CommentSide;
  startLine: number;
  endLine: number;
  focusRequest: LineSelection;
  originalCode?: string;
  currentAuthor: CommentAuthor;
  onSubmit: (filePath: string, side: CommentSide, startLine: number, endLine: number, body: string, author: CommentAuthor) => void;
  onCancel: () => void;
  viewMode?: 'unified' | 'split';
}

export function CommentFormRow(props: CommentFormRowProps) {
  const { colSpan, filePath, side, startLine, endLine, focusRequest, currentAuthor, onSubmit, onCancel, viewMode } = props;

  const draftKey = JSON.stringify(['comment', filePath, side, startLine, endLine, props.originalCode]);

  return (
    <CommentRow side={side} colSpan={colSpan} viewMode={viewMode}>
      <CommentForm
        key={draftKey}
        draftKey={draftKey}
        focusRequest={focusRequest}
        agentTarget={{ filePath, side, startLine, endLine, anchorContent: props.originalCode }}
        onSubmit={(body) => onSubmit(filePath, side, startLine, endLine, body, currentAuthor)}
        onCancel={onCancel}
        lineLabel={commentLineLabel(startLine, endLine)}
      />
    </CommentRow>
  );
}

export function commentLineLabel(start: number, end: number) {
  return start === end ? `Add a comment on line ${start}` : `Add a comment on lines ${start} to ${end}`;
}

export function CommentRow({ side, colSpan, viewMode, children }: Pick<CommentFormRowProps, 'side' | 'colSpan' | 'viewMode'> & {
  children: React.ReactNode;
}) {
  const spacer = viewMode === 'split' && <td colSpan={colSpan} className="bg-bg-secondary" />;
  return (
    <tr>
      {side === 'new' && spacer}
      <td colSpan={colSpan} className="px-4 py-3 bg-bg-secondary">
        <div className="max-w-[700px]">{children}</div>
      </td>
      {side === 'old' && spacer}
    </tr>
  );
}
