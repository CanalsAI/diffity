import { UnifiedViewIcon } from '../icons/unified-view-icon';
import { SplitViewIcon } from '../icons/split-view-icon';
import { SegmentedToggle } from '../ui/segmented-toggle';
import { GitBranchIcon } from '../icons/git-branch-icon';
import { DiffStats } from '../diff/diff-stats';
import type { ParsedDiff } from '@diffity/parser';
import type { ViewMode } from '../../lib/diff-utils';

const viewModeOptions = [
  { value: 'unified' as ViewMode, label: 'Unified', icon: <UnifiedViewIcon className="w-3.5 h-3.5" /> },
  { value: 'split' as ViewMode, label: 'Split', icon: <SplitViewIcon className="w-3.5 h-3.5" /> },
];

export function ViewModeToggle({ value, onChange }: { value: ViewMode; onChange: (mode: ViewMode) => void }) {
  return <SegmentedToggle options={viewModeOptions} value={value} onChange={onChange} />;
}

export function BranchBadge({ branch }: { branch: string }) {
  return <span className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-diff-hunk-bg text-diff-hunk-text rounded font-mono text-[11px] min-w-0 max-w-full">
    <GitBranchIcon className="w-3 h-3 shrink-0" />
    <span className="truncate" title={branch}>{branch}</span>
  </span>;
}

export function DiffSummaryStats({ diff }: { diff: ParsedDiff }) {
  return <span className="inline-flex items-center bg-bg-tertiary rounded-md overflow-hidden text-text-muted shrink-0">
    <span className="px-2 py-0.5">{diff.stats.filesChanged} file{diff.stats.filesChanged !== 1 ? 's' : ''} changed</span>
    <span className="px-2 py-0.5">
      <DiffStats additions={diff.stats.totalAdditions} deletions={diff.stats.totalDeletions} />
    </span>
  </span>;
}
