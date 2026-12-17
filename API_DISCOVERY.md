# Reddit API Discovery and Source Decision

## Existing actor audit

The actor accepts subreddit, user profile, and direct post URLs through `startUrls`. It writes two dataset record types: `post` and `comment`. The public input and output field names are preserved by the Arctic Shift adapter.

The previous implementation depended on a browser session and then replayed Reddit `.json` endpoints. That path failed in Apify with repeated `403 Blocked` responses and browser verification timeouts, including when a residential proxy was configured. Switching from `www.reddit.com` to `old.reddit.com` did not remove the block. Direct requests to old Reddit also returned login HTML or 403 responses.

## Discovery results

| Candidate | Transport | Live probe | Coverage | Pagination | Decision |
|---|---|---:|---|---|---|
| Reddit `www` `.json` | Reddit public JSON | 403 from the actor environment | Rich posts and comments when allowed | Reddit `after` and `morechildren` | Rejected as primary because access depends on a browser session and proxy reputation |
| Reddit `old` `.json` | Reddit public JSON | 403/login HTML in direct tests | Rich posts and comments when allowed | Reddit `after` and `morechildren` | Rejected as primary; it is not reliably less protected |
| Patchright plus Reddit JSON | Browser plus JSON replay | Repeated verification timeout/403 in Apify | Rich when the session works | Reddit cursors | Removed; the browser adds startup cost without solving the upstream block |
| Reddit subreddit RSS | Public RSS | Returned current GrowthHacking items in a direct probe | Recent title, author, body, permalink | Shallow recent feed only | Optional freshness fallback, not contract-complete |
| PullPush | Archive API | Rate limited during probes | Historical posts/comments | Time and size parameters | Rejected as primary because availability and freshness are inconsistent |
| Arctic Shift | Public archive query API | Returned current posts and comments as JSON | Rich Reddit-shaped records, posts, comments, IDs, user and subreddit filters | Date windows, `limit`, `after`, `before` | Selected primary source |
| FetchLayer Reddit SDK | Hosted commercial API | Requires a FetchLayer API key | Broadest endpoint surface | Provider-defined | Potential paid fallback, not added without credentials and cost approval |
| YARS | Python requests scraper | Calls Reddit `.json` endpoints | Posts, comments, users | Reddit cursors | Rejected because it inherits the same Reddit block |
| ScrapiReddit | Python requests scraper | Calls Reddit public JSON | Listings, comments, media | Reddit cursors | Rejected because it inherits the same Reddit block |
| `reddit-json-scraper` | Python requests scraper | Calls Reddit public JSON | Posts, comments, media | Reddit cursors | Rejected because it inherits the same Reddit block |
| Reddit local proxy | Go proxy to Reddit JSON | Requires a separate residential machine/IP | Reddit-shaped JSON | Reddit cursors | Not suitable as an Apify dependency; it still depends on Reddit access |

## Selected source

- Provider: Arctic Shift
- Base URL: `https://arctic-shift.photon-reddit.com`
- Authentication: None observed
- Post listing: `/api/posts/search`
- Direct post lookup: `/api/posts/ids`
- Comment listing: `/api/comments/search?link_id=t3_<post-id>`
- Post and comment HTML: `md2html=true`
- Post pagination: `sort=desc`, `before=<ISO date>`, with ID deduplication
- Comment pagination: `sort=desc`, `before=<ISO date>`, with ID deduplication
- Maximum documented post/comment search page size: 100, with `auto` available on the service
- Comment tree endpoint: `/api/comments/tree?link_id=t3_<post-id>` exists, but flat comment search gives a smaller and more predictable response for the actor's per-post limit

### Request examples

```text
/api/posts/search?subreddit=GrowthHacking&sort=desc&limit=20&md2html=true
/api/posts/search?author=some_user&sort=desc&limit=20&md2html=true
/api/posts/ids?ids=1w8ozeg&md2html=true
/api/comments/search?link_id=t3_1w8ozeg&sort=desc&limit=20&md2html=true
```

## Evidence from live probes

A probe on 2026-09-06 returned a current-looking GrowthHacking post with:

- `created_utc` at approximately 07:05 UTC
- `retrieved_on` approximately 25 seconds later
- title, author, subreddit, post ID, body, score, comment count, URL, and generated HTML

The same service returned current comments from GrowthHacking with author, body, post ID, parent ID, score, subreddit, and creation time. Direct post ID lookup also returned the full Reddit-shaped post metadata object.

This proves that Arctic Shift can ingest recent data, but it is not a guarantee of real-time availability or uptime.

## Field coverage

Arctic Shift returned enough fields to preserve the current actor's mapping, including:

- Post identity: `id`, `name` derived as `t3_<id>`, `url`, `permalink` derived when omitted
- Text: `title`, `selftext`, generated `selftext_html`
- Author and community: `author`, `author_fullname`, `subreddit`, `subreddit_id`, derived `subreddit_name_prefixed`
- Engagement: `score`, `ups`, `downs`, `upvote_ratio`, `num_comments`
- Classification and moderation: `is_self`, `is_video`, `post_hint`, `over_18`, `spoiler`, `stickied`, `locked`, `archived`, `distinguished`, `removed_by_category`
- Media and links when present: `url`, `url_overridden_by_dest`, `domain`, `thumbnail`, `preview`, `media_metadata`
- Dates: `created_utc`, `edited`, `retrieved_on`
- Comment identity and context: `id`, derived `name`, `link_id`, `parent_id`, `author`, `author_fullname`, `body`, generated `body_html`, `subreddit`, `subreddit_id`, `score`, `created_utc`

Some fields are sparse or unavailable in archive records. Missing values are omitted or mapped to the same defaults as before. `depth` is derived from parent IDs when the parent is present in the response. `postTitle`, `postAuthor`, and `postUrl` are filled from the parent post kept in memory.

## Input behavior and compatibility

The actor keeps these existing input names:

- `startUrls`
- `maxPostCount`
- `maxCommentsPerPost`
- `skipComments`
- `sort`
- `time`
- `includeNSFW`
- `maxPostAgeDays`
- `proxyConfiguration`

Arctic Shift orders records chronologically. The actor accepts the existing sort values for compatibility, but `new` and `hot` are the only values that map naturally to newest-first retrieval. Other sort values produce newest-first results and a warning. For `top` and `comments`, `time` is used as a date window rather than as a score-ranking instruction.

`maxPostAgeDays` remains enforced locally. Multiple targets continue to share the global post limit. Comments are fetched concurrently with a bounded worker pool and are capped by `maxCommentsPerPost`.

## Why the browser was removed

The actor no longer needs a Reddit cookie, JavaScript challenge, browser fingerprint, or `morechildren` request. Arctic Shift is a separate public data service, so Reddit's web edge block does not affect the primary request path. Removing the browser also reduces cold-start time, image size, memory use, and the repeated failure loop seen in Apify logs.

The actor still uses one shared Impit client for connection reuse and Chrome-compatible TLS behavior. A configured Apify proxy is honored, but no proxy is required for the selected provider.

## Resilience behavior

The adapter:

- Reuses one HTTP client for the run.
- Validates JSON before reading `data`.
- Retries network errors, HTTP 408, 429, and 5xx responses only.
- Uses `Retry-After` and Arctic Shift rate-limit headers when present, with a bounded delay.
- Uses date-window pagination with deduplication instead of pretending the provider has Reddit's opaque cursor.
- Stops cleanly on empty results and reports provider failures instead of returning a false successful empty run.
- Does not log cookies, authorization headers, proxy credentials, or full response bodies.

## Limitations

Arctic Shift documents that it has no uptime or performance guarantee and may dynamically rate limit complex queries. The service also notes that scores and comment counts can lag, with engagement values generally becoming more accurate after roughly 36 hours. The actor therefore provides fast post/comment collection, but live vote counts should not be treated as authoritative.

The Reddit RSS feed remains a possible future freshness overlay. It is intentionally not used as the main adapter because it is shallow, has unreliable access under blocking conditions, lacks full pagination, and does not provide the actor's complete metadata or comment contract.

## GitHub research references

- [datavorous/yars](https://github.com/datavorous/yars) - established Python scraper, but uses Reddit `.json` requests and recommends rotating proxies.
- [vewaxio/ScrapiReddit](https://github.com/vewaxio/ScrapiReddit) - maintained Python scraper with retries and caching, but uses the same public Reddit JSON endpoints.
- [0anxt/reddit-json-scraper](https://github.com/0anxt/reddit-json-scraper) - no-auth public JSON scraper, subject to the same Reddit edge response.
- [fetchlayer-dev/reddit-scraper-js](https://github.com/fetchlayer-dev/reddit-scraper-js) - JavaScript SDK for a hosted paid provider; requires an external API key.
- [ArthurHeitmann/arctic_shift](https://github.com/ArthurHeitmann/arctic_shift) - open-source Reddit archive and public query API selected for this actor.
- [kolegadev/reddit-scraper-local-proxy](https://github.com/kolegadev/reddit-scraper-local-proxy) - local Go proxy that still depends on a residential IP outside Apify.

## Rejected API details

- `api.reddit.com` and public `www`/`old` `.json` endpoints were rejected after 403 or login HTML responses from the actor environment.
- `www.reddit.com/svc/shreddit/...` was rejected because it returned HTML rather than a stable JSON contract.
- PullPush was rejected as the primary live source after rate-limited probes and because it is an archive with variable freshness.
- URLScan domain search was checked, but broad public scans did not reveal a stable Reddit endpoint that was more usable than the selected independent provider.
