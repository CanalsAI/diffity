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
  | { kind: 'resolve'; thread: string };

export async function writePublishedReview(owner: string, repo: string, pr: number, head: string, base: string, action: PublishedAction, api = publishedApi) {
  if (!/^[a-f0-9]{40}$/.test(head) || !/^[a-f0-9]{40}$/.test(base)) throw new Error('Invalid PR revision.');
  if (!action || !['comment', 'line', 'reply', 'resolve'].includes(action.kind)) throw new Error('Unknown review action.');
  if (action.kind !== 'resolve' && (typeof action.body !== 'string' || !action.body.trim() || action.body.length > 65536)) {
    throw new Error('Enter a comment of at most 65,536 characters.');
  }
  if (action.kind === 'line' && (typeof action.path !== 'string' || !action.path || action.path.length > 4096 ||
      !['LEFT', 'RIGHT'].includes(action.side) || !Number.isSafeInteger(action.start) || !Number.isSafeInteger(action.end) ||
      action.start <= 0 || action.end < action.start)) throw new Error('Invalid line selection.');

  const threadAction = action.kind === 'resolve' || action.kind === 'reply';
  if (threadAction && (typeof action.thread !== 'string' || !action.thread || action.thread.length > 256)) throw new Error('Invalid review thread.');
  const query = `query($owner:String!,$repo:String!,$pr:Int!${threadAction ? ',$thread:ID!' : ''}){
    repository(owner:$owner,name:$repo){ pullRequest(number:$pr){ id headRefOid baseRefOid } }
    ${threadAction ? 'node(id:$thread){ ... on PullRequestReviewThread { pullRequest{id} isResolved viewerCanResolve viewerCanReply comments(first:1){nodes{fullDatabaseId}} } }' : ''}
  }`;
  const variables = ['-f', 'owner=' + owner, '-f', 'repo=' + repo, '-F', 'pr=' + pr];
  if (threadAction) variables.push('-f', 'thread=' + action.thread);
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
      if (node.isResolved) return;
      if (!node.viewerCanResolve) throw new Error('You cannot resolve this GitHub thread.');
      await api('graphql', '-f', 'query=mutation($thread:ID!){resolveReviewThread(input:{threadId:$thread}){thread{id}}}', '-f', 'thread=' + action.thread);
      break;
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
