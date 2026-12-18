import { publishedApi } from './published-review.js';

export class UnconfirmedComment extends Error {
  constructor() {
    super('GitHub may have received your comment. Check the PR before posting again.');
  }
}

export type PublishedAction =
  | { kind: 'comment'; body: string }
  | { kind: 'line'; body: string; path: string; start: number; end: number; side: 'LEFT' | 'RIGHT' }
  | { kind: 'reply'; body: string; thread: string }
  | { kind: 'resolve'; thread: string }
  | { kind: 'unresolve'; thread: string }
  | { kind: 'edit'; comment: string; updatedAt: string; body: string }
  | { kind: 'delete'; comment: string; updatedAt: string };

export async function writePublishedReview(owner: string, repo: string, pr: number, head: string, base: string, action: PublishedAction, api = publishedApi) {
  if (!/^[a-f0-9]{40}$/.test(head) || !/^[a-f0-9]{40}$/.test(base)) throw new Error('Invalid PR revision.');
  if (!action || !['comment', 'line', 'reply', 'resolve', 'unresolve', 'edit', 'delete'].includes(action.kind)) throw new Error('Unknown review action.');
  if (action.kind !== 'resolve' && action.kind !== 'unresolve' && action.kind !== 'delete' &&
      (typeof action.body !== 'string' || !action.body.trim() || action.body.length > 65536)) {
    throw new Error('Enter a comment of at most 65,536 characters.');
  }
  if (action.kind === 'line' && (typeof action.path !== 'string' || !action.path || action.path.length > 4096 ||
      !['LEFT', 'RIGHT'].includes(action.side) || !Number.isSafeInteger(action.start) || !Number.isSafeInteger(action.end) ||
      action.start <= 0 || action.end < action.start)) throw new Error('Invalid line selection.');

  const threadAction = action.kind === 'resolve' || action.kind === 'unresolve' || action.kind === 'reply';
  const commentAction = action.kind === 'edit' || action.kind === 'delete';
  if (threadAction && (typeof action.thread !== 'string' || !action.thread || action.thread.length > 256)) throw new Error('Invalid review thread.');
  if (commentAction && (typeof action.comment !== 'string' || !action.comment || action.comment.length > 256 ||
      typeof action.updatedAt !== 'string' || !action.updatedAt)) throw new Error('Invalid GitHub comment.');
  const fields = 'pullRequest{id} viewerDidAuthor viewerCanUpdate viewerCanDelete updatedAt fullDatabaseId';
  const query = `query($owner:String!,$repo:String!,$pr:Int!${threadAction || commentAction ? ',$target:ID!' : ''}){
    repository(owner:$owner,name:$repo){ pullRequest(number:$pr){ id headRefOid baseRefOid } }
    ${threadAction ? 'node(id:$target){ ... on PullRequestReviewThread { pullRequest{id} isResolved viewerCanResolve viewerCanUnresolve viewerCanReply comments(first:1){nodes{fullDatabaseId}} } }' : ''}
    ${commentAction ? `node(id:$target){ __typename ... on IssueComment { ${fields} } ... on PullRequestReviewComment { ${fields} state } }` : ''}
  }`;
  const variables = ['-f', 'owner=' + owner, '-f', 'repo=' + repo, '-F', 'pr=' + pr];
  if (threadAction) variables.push('-f', 'target=' + action.thread);
  if (commentAction) variables.push('-f', 'target=' + action.comment);
  const { repository, node } = JSON.parse(await api('graphql', '-f', 'query=' + query, ...variables)).data;
  const pull = repository?.pullRequest;
  if (!pull || head !== pull.headRefOid || base !== pull.baseRefOid) throw new Error('The PR changed. Refresh before sending.');
  if (threadAction && node?.pullRequest?.id !== pull.id) throw new Error('This thread does not belong to the PR.');
  const root = `repos/${owner}/${repo}`;
  async function postComment(endpoint: string, body: string) {
    try {
      await api(endpoint, '-f', 'body=' + body);
    } catch (error) {
      // A lost response can mean GitHub created the comment. Only retry a definite rejection.
      const { stderr } = error as { stderr?: string };
      if (/\(HTTP 4(?!08)\d\d\)/.test(stderr ?? '')) throw error;
      throw new UnconfirmedComment();
    }
  }
  switch (action.kind) {
    case 'resolve':
    case 'unresolve': {
      const resolve = action.kind === 'resolve';
      if (node.isResolved === resolve) return;
      if (!(resolve ? node.viewerCanResolve : node.viewerCanUnresolve)) throw new Error(`You cannot ${action.kind} this GitHub thread.`);
      const mutation = resolve ? 'resolveReviewThread' : 'unresolveReviewThread';
      await api('graphql', '-f', `query=mutation($thread:ID!){${mutation}(input:{threadId:$thread}){thread{id}}}`, '-f', 'thread=' + action.thread);
      break;
    }
    case 'edit':
    case 'delete': {
      const inline = node?.__typename === 'PullRequestReviewComment' && node.state === 'SUBMITTED';
      if (node?.pullRequest?.id !== pull.id || (!inline && node.__typename !== 'IssueComment') || !node.viewerDidAuthor ||
          !/^[1-9]\d*$/.test(String(node.fullDatabaseId)) || !(action.kind === 'edit' ? node.viewerCanUpdate : node.viewerCanDelete)) {
        throw new Error(`You cannot ${action.kind} this GitHub comment.`);
      }
      if (node.updatedAt !== action.updatedAt) throw new Error('This comment changed on GitHub. Refresh before trying again.');
      const endpoint = `${root}/${inline ? 'pulls' : 'issues'}/comments/${node.fullDatabaseId}`;
      if (action.kind === 'edit') await api('-X', 'PATCH', endpoint, '-f', 'body=' + action.body);
      else await api('-X', 'DELETE', endpoint);
      break;
    }
    case 'reply': {
      const id = node.comments.nodes[0]?.fullDatabaseId;
      if (!node.viewerCanReply || !/^[1-9]\d*$/.test(String(id))) throw new Error('You cannot reply to this GitHub thread.');
      await postComment(root + '/pulls/' + pr + '/comments/' + id + '/replies', action.body);
      break;
    }
    case 'comment':
      await postComment(root + '/issues/' + pr + '/comments', action.body);
      break;
    case 'line':
      await api(root + '/pulls/' + pr + '/comments', '-f', 'commit_id=' + head, '-f', 'body=' + action.body,
        '-f', 'path=' + action.path, '-f', 'side=' + action.side, '-F', 'line=' + action.end,
        ...(action.start === action.end ? [] : ['-F', 'start_line=' + action.start, '-f', 'start_side=' + action.side]));
  }
}
