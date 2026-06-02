## Existing Actor Audit
- Current inputs drive subreddit URLs, user URLs, and direct post URLs.
- Current output saves two record types: `post` and `comment`.
- Existing post fields: `id`, `parsedId`, `url`, `username`, `userId`, `title`, `communityName`, `parsedCommunityName`, `body`, `html`, `link`, `numberOfComments`, `flair`, `upVotes`, `upVoteRatio`, `isVideo`, `isAd`, `over18`, `thumbnailUrl`, `imageUrls`, `createdAt`, `scrapedAt`, `dataType`.
- Existing comment fields: `id`, `parsedId`, `url`, `postId`, `parentId`, `username`, `userId`, `category`, `communityName`, `body`, `createdAt`, `scrapedAt`, `upVotes`, `numberOfreplies`, `html`, `dataType`.

## Missing Fields Worth Adding
- Post metadata: `permalink`, `subredditId`, `domain`, `mediaType`, `ups`, `downs`, `isSelf`, `isPinned`, `isStickied`, `isLocked`, `isSpoiler`, `isArchived`, `authorPremium`, `authorIsBlocked`, `distinguished`, `discussionType`, `category`, `removedByCategory`, `editedAt`, `totalAwardsReceived`, `gilded`.
- Comment metadata: `permalink`, `parsedPostId`, `postTitle`, `postAuthor`, `postUrl`, `parsedCommunityName`, `subredditId`, `depth`, `ups`, `downs`, `controversiality`, `isSubmitter`, `isStickied`, `isLocked`, `isArchived`, `isCollapsed`, `authorPremium`, `authorIsBlocked`, `authorFlairText`, `authorFlairRichtext`, `distinguished`, `editedAt`, `totalAwardsReceived`.
- Operational fields: `sourceUrl`, `retrievalSource`.

## URLScan Discovery
- Searched `https://urlscan.io/api/v1/search/?q=domain:reddit.com` first, per workflow.
- Public scan search results were too broad and not useful for replaying a specific subreddit thread in this environment.
- No scan result provided a richer or easier endpoint than Reddit's own JSON endpoints once a verified browser session was established.

## Selected API
- Endpoint: `https://www.reddit.com/r/<subreddit>/.json?raw_json=1&sort=<sort>&after=<token>`
- Method: `GET`
- Auth: No login, but Reddit requires a browser-verified session cookie before the JSON responds with `200` instead of `403`.
- Pagination: `data.after`
- Fields available: listing metadata plus full `t3` post objects with dozens of scalar fields and nested media/preview structures.
- Fields currently missing in actor: all post metadata listed above.
- Field count: well over 40 useful post-level fields vs roughly 20 previously saved.

## Supporting APIs
- Endpoint: `https://www.reddit.com/r/<subreddit>/comments/<post-id>/<slug>/.json?raw_json=1`
- Method: `GET`
- Auth: Same browser-verified session cookie.
- Purpose: fetches the post body plus the first page of thread comments with nested replies.

- Endpoint: `https://www.reddit.com/api/morechildren.json?api_type=json&link_id=<t3_id>&children=<comma-separated-comment-ids>&limit_children=false&raw_json=1`
- Method: `GET`
- Auth: Same browser-verified session cookie.
- Purpose: expands `kind: "more"` placeholders so larger threads can be completed without HTML parsing.

- Endpoint: `https://www.reddit.com/user/<username>/.json?raw_json=1&after=<token>`
- Method: `GET`
- Auth: Same browser-verified session cookie.
- Purpose: supports user profile feeds with the same listing structure as subreddit pages.

## Why This API Won
- Returns JSON directly: yes.
- Has more than 15 useful fields: yes.
- No credentialed login required: yes, only a live verified browser session.
- Has pagination: yes, via `after` and `morechildren`.
- Extends current fields: yes, for both posts and comments.
- Score: 80+ using the updater rubric.

## Rejected Candidates
- `https://api.reddit.com/...` rejected because direct HTTP requests returned `403 Blocked`.
- `https://old.reddit.com/.../.json` rejected because it also returned `403` and exposed no richer data.
- `https://www.reddit.com/svc/shreddit/comments/<post-id>` rejected because it returned HTML rather than a stable comment JSON shape.
- Full HTML parsing rejected because it exposes fewer fields and does not satisfy the API-first conversion goal.

## Runtime Notes
- A browser session can fetch subreddit listing JSON and post thread JSON successfully with `fetch(..., { credentials: 'include' })`.
- The actor can stay API-based for extraction after the browser bootstrap by replaying the same endpoints with `gotScraping` plus the verified cookie header.
- Duplicate handling is required because nested replies and `morechildren` expansion can surface the same comment more than once if the queue is replayed after pagination retries.
- Null-heavy records should be compacted before dataset writes because many Reddit fields are sparse and would otherwise clutter the output with empty values.
