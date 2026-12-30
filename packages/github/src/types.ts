export interface ReviewAnchor {
  path: string;
  side: 'old' | 'new';
  start: number;
  end: number;
}

export interface ReviewDraft {
  id: string;
  source: 'agent' | 'user';
  anchor: ReviewAnchor | null;
  body: string;
  status: 'pending' | 'included' | 'dismissed';
  locked?: boolean;
  restoreStatus?: 'pending' | 'included' | null;
  version: number;
}

export interface EarlierDraft extends Pick<ReviewDraft, 'id' | 'source' | 'status' | 'body'> {
  head: string | null;
  anchor: (ReviewAnchor & { snippet?: string }) | null;
}

export interface ReviewDrafts {
  submitting?: boolean;
  unconfirmed?: string;
  earlierCount: number;
  run?: { round: number; complete: boolean };
  drafts: ReviewDraft[];
}

export interface GitHubRemote {
  owner: string;
  repo: string;
}

export interface GitHubDetails {
  prNumber: number;
  prTitle: string;
  prUrl: string;
  prCreatedAt: string;
  headSha: string;
}

export interface PulledThreadComment {
  body: string;
  authorName: string;
  authorType: 'user' | 'agent';
  createdAt: string;
}

export interface PulledThread {
  filePath: string;
  side: 'old' | 'new';
  startLine: number;
  endLine: number;
  comments: PulledThreadComment[];
}

export interface PrComment {
  filePath: string;
  side: 'LEFT' | 'RIGHT';
  startLine: number | null;
  endLine: number;
  body: string;
}

export interface PushResult {
  pushed: number;
  skipped: number;
  failed: number;
  errors: string[];
}

export interface ReviewSubmission {
  event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';
  body: string;
  drafts: { id: string; version: number }[];
}
