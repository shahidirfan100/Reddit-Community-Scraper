import { readFile } from 'node:fs/promises';

import { Actor, log } from 'apify';
import { firefox } from 'playwright';

const REDDIT_ORIGIN = 'https://www.reddit.com';
const JSON_ACCEPT_HEADER = 'application/json, text/plain, */*';
const COMMENT_FETCH_CONCURRENCY = 4;
const SESSION_VERIFY_TIMEOUT_MS = 12000;
const SESSION_VERIFY_INTERVAL_MS = 250;
const USER_AGENTS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:147.0) Gecko/20100101 Firefox/147.0',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 15.5; rv:147.0) Gecko/20100101 Firefox/147.0',
    'Mozilla/5.0 (X11; Linux x86_64; rv:147.0) Gecko/20100101 Firefox/147.0',
];

await Actor.init();

const actorInput = await Actor.getInput();
const input = actorInput ?? await readLocalInput();
const maxPostCount = firstFiniteInteger(
    input.maxPostCount,
    input.resultsWanted,
    input.results_wanted,
    input.maxResults,
    10,
);
const maxCommentsPerPost = firstFiniteInteger(
    input.maxCommentsPerPost,
    input.maxComments,
    input.max_comments_per_post,
    10,
);
const {
    startUrls = [],
    sort = 'new',
    time = 'all',
    includeNSFW = false,
    maxPostAgeDays = null,
    skipComments = false,
    proxy: proxyInput,
} = input;

if (!Array.isArray(startUrls) || startUrls.length === 0) {
    throw new Error('Missing required input: startUrls must contain at least one Reddit URL.');
}

const hasApifyProxyCredentials = Boolean(
    proxyInput?.password
    || process.env.APIFY_TOKEN
    || process.env.APIFY_PROXY_PASSWORD,
);
const effectiveProxyInput = proxyInput && (!proxyInput.useApifyProxy || hasApifyProxyCredentials)
    ? proxyInput
    : undefined;

if (proxyInput?.useApifyProxy && !effectiveProxyInput) {
    log.info('Apify proxy credentials not detected locally, continuing without proxy.');
}

const proxyConfiguration = effectiveProxyInput
    ? await Actor.createProxyConfiguration(effectiveProxyInput)
    : undefined;
const sharedProxyUrl = proxyConfiguration
    ? await proxyConfiguration.newUrl()
    : undefined;

const normalizedTargets = startUrls
    .map((item) => {
        const rawUrl = typeof item === 'string' ? item : item?.url;
        const normalizedUrl = normalizeRedditUrl(rawUrl);

        if (!normalizedUrl) {
            return null;
        }

        return {
            inputUrl: rawUrl,
            normalizedUrl,
            type: detectTargetType(normalizedUrl),
        };
    })
    .filter(Boolean);

if (normalizedTargets.length === 0) {
    throw new Error('No valid Reddit URLs were found in startUrls.');
}

const postsPerTarget = Math.max(1, Math.ceil(maxPostCount / normalizedTargets.length));
const state = {
    postsSaved: 0,
    commentsSaved: 0,
    seenPosts: new Set(),
    seenComments: new Set(),
    commentsSavedByPost: new Map(),
    session: null,
};
state.commentsSavedForPost = (postId) => state.commentsSavedByPost.get(postId) ?? 0;

try {
    state.session = await createVerifiedSession({
        proxyUrl: sharedProxyUrl,
        seedUrl: normalizedTargets[0].normalizedUrl,
    });

    for (const target of normalizedTargets) {
        if (state.postsSaved >= maxPostCount) {
            break;
        }

        if (target.type === 'community' || target.type === 'user') {
            await processListingTarget({
                target,
                postsLimit: postsPerTarget,
                state,
            });
            continue;
        }

        await processPostTarget({ target, state });
    }

    log.info('Extraction complete.', {
        postsSaved: state.postsSaved,
        commentsSaved: state.commentsSaved,
        targetsProcessed: normalizedTargets.length,
    });
} finally {
    if (state.session) {
        await closeSession(state.session);
    }
    await Actor.exit();
}

async function processListingTarget({ target, postsLimit, state: runState }) {
    let after = null;
    let postsForTarget = 0;

    while (postsForTarget < postsLimit && runState.postsSaved < maxPostCount) {
        const commentTasks = [];
        const remainingPosts = Math.min(postsLimit - postsForTarget, maxPostCount - runState.postsSaved);
        const listingUrl = buildListingUrl(target.normalizedUrl, {
            sort,
            time,
            after,
            limit: Math.min(100, Math.max(1, remainingPosts)),
            count: postsForTarget,
        });
        const payload = await fetchJsonWithSession({
            state: runState,
            url: listingUrl,
            referer: target.normalizedUrl,
            seedUrl: target.normalizedUrl,
        });

        const children = payload?.data?.children;
        if (!Array.isArray(children) || children.length === 0) {
            log.info('No listing children returned, stopping pagination.', { url: listingUrl });
            break;
        }

        for (const child of children) {
            if (postsForTarget >= postsLimit || runState.postsSaved >= maxPostCount) {
                break;
            }

            if (child?.kind !== 't3' || !child.data) {
                continue;
            }

            const post = child.data;
            if (!shouldIncludePost(post)) {
                continue;
            }

            const saved = await savePostRecord({
                post,
                sourceUrl: target.normalizedUrl,
                retrievalSource: 'subreddit_listing',
                state: runState,
            });

            if (!saved) {
                continue;
            }

            postsForTarget += 1;

            if (!skipComments && maxCommentsPerPost > 0) {
                commentTasks.push(() => collectCommentsForPost({
                    post,
                    state: runState,
                    sourceUrl: target.normalizedUrl,
                }));
            }
        }

        if (commentTasks.length > 0) {
            await runTasksWithConcurrency(commentTasks, COMMENT_FETCH_CONCURRENCY);
        }

        after = payload?.data?.after;
        if (!after) {
            break;
        }
    }
}

async function processPostTarget({ target, state: runState }) {
    const postUrl = buildPostJsonUrl(target.normalizedUrl);
    const payload = await fetchJsonWithSession({
        state: runState,
        url: postUrl,
        referer: target.normalizedUrl,
        seedUrl: target.normalizedUrl,
    });

    const post = payload?.[0]?.data?.children?.[0]?.data;
    if (!post) {
        log.warning('No post payload returned for target.', { url: postUrl });
        return;
    }

    if (!shouldIncludePost(post)) {
        return;
    }

    const saved = await savePostRecord({
        post,
        sourceUrl: target.normalizedUrl,
        retrievalSource: 'post_thread',
        state: runState,
    });

    if (!saved || skipComments || maxCommentsPerPost <= 0) {
        return;
    }

    await collectCommentsForPost({
        post,
        state: runState,
        sourceUrl: target.normalizedUrl,
        initialPayload: payload,
    });
}

async function savePostRecord({
    post,
    sourceUrl,
    retrievalSource,
    state: runState,
}) {
    const recordId = post.name || post.id;
    if (!recordId || runState.seenPosts.has(recordId) || runState.postsSaved >= maxPostCount) {
        return false;
    }

    const record = compactRecord({
        dataType: 'post',
        id: post.name || null,
        parsedId: post.id || null,
        url: absoluteRedditUrl(post.permalink),
        permalink: absoluteRedditUrl(post.permalink),
        title: post.title || null,
        body: nonEmptyString(post.selftext),
        html: decodeHtml(post.selftext_html),
        username: post.author || null,
        userId: post.author_fullname || null,
        communityName: post.subreddit_name_prefixed || null,
        parsedCommunityName: post.subreddit || null,
        subredditId: post.subreddit_id || null,
        flair: post.link_flair_text || null,
        domain: post.domain || null,
        link: extractExternalLink(post.url),
        thumbnailUrl: normalizePreviewUrl(post.thumbnail),
        imageUrls: collectImageUrls(post),
        mediaType: inferMediaType(post),
        numberOfComments: post.num_comments ?? 0,
        upVotes: post.score ?? 0,
        upVoteRatio: post.upvote_ratio ?? 0,
        ups: post.ups ?? 0,
        downs: post.downs ?? 0,
        totalAwardsReceived: post.total_awards_received ?? 0,
        gilded: post.gilded ?? 0,
        isVideo: Boolean(post.is_video),
        isAd: Boolean(post.promoted),
        isSelf: Boolean(post.is_self),
        isPinned: Boolean(post.pinned),
        isStickied: Boolean(post.stickied),
        isLocked: Boolean(post.locked),
        isSpoiler: Boolean(post.spoiler),
        isArchived: Boolean(post.archived),
        over18: Boolean(post.over_18),
        authorIsBlocked: Boolean(post.author_is_blocked),
        authorPremium: Boolean(post.author_premium),
        distinguished: post.distinguished || null,
        discussionType: post.discussion_type || null,
        category: post.category || null,
        removedByCategory: post.removed_by_category || null,
        createdAt: toIsoString(post.created_utc),
        editedAt: toEditedIsoString(post.edited),
        scrapedAt: new Date().toISOString(),
        sourceUrl,
        retrievalSource,
    });

    await Actor.pushData(record);
    const currentState = runState;
    currentState.seenPosts.add(recordId);
    currentState.postsSaved += 1;

    return true;
}

async function collectCommentsForPost({
    post,
    state: runState,
    sourceUrl,
    initialPayload,
}) {
    const threadPayload = initialPayload ?? await fetchJsonWithSession({
        state: runState,
        url: buildPostJsonUrl(absoluteRedditUrl(post.permalink)),
        referer: absoluteRedditUrl(post.permalink),
        seedUrl: absoluteRedditUrl(post.permalink),
    });

    const children = threadPayload?.[1]?.data?.children;
    if (!Array.isArray(children) || children.length === 0) {
        log.info('No comments found for post.', { postId: post.id, title: post.title });
        return;
    }

    const queue = [];
    await processCommentChildren({
        children,
        post,
        queue,
        runState,
        sourceUrl,
    });

    while (queue.length > 0 && runState.commentsSavedForPost(post.id) < maxCommentsPerPost) {
        const batch = queue.shift();
        if (!batch || batch.length === 0) {
            continue;
        }

        const payload = await fetchJsonWithSession({
            state: runState,
            url: buildMoreChildrenUrl(post.name, batch),
            referer: absoluteRedditUrl(post.permalink),
            seedUrl: absoluteRedditUrl(post.permalink),
        });

        const things = payload?.json?.data?.things;
        if (!Array.isArray(things) || things.length === 0) {
            continue;
        }

        const moreChildren = things.map((item) => ({
            kind: item.kind,
            data: item.data,
        }));

        await processCommentChildren({
            children: moreChildren,
            post,
            queue,
            runState,
            sourceUrl,
        });
    }
}

async function processCommentChildren({
    children,
    post,
    queue,
    runState,
    sourceUrl,
}) {
    for (const child of children) {
        if (runState.commentsSavedForPost(post.id) >= maxCommentsPerPost) {
            return;
        }

        if (child?.kind === 't1' && child.data) {
            const saved = await saveCommentRecord({
                comment: child.data,
                post,
                sourceUrl,
                runState,
            });

            if (!saved) {
                continue;
            }

            const replies = child.data.replies?.data?.children;
            if (Array.isArray(replies) && replies.length > 0) {
                await processCommentChildren({
                    children: replies,
                    post,
                    queue,
                    runState,
                    sourceUrl,
                });
            }
            continue;
        }

        if (child?.kind === 'more') {
            const ids = child.data?.children?.filter(Boolean) || [];
            if (ids.length > 0) {
                queue.push(...chunk(ids, 20));
            }
        }
    }
}

async function saveCommentRecord({
    comment,
    post,
    sourceUrl,
    runState,
}) {
    const recordId = comment.name || comment.id;
    if (!recordId || runState.seenComments.has(recordId)) {
        return false;
    }

    if (runState.commentsSavedForPost(post.id) >= maxCommentsPerPost) {
        return false;
    }

    const body = nonEmptyString(comment.body);
    const html = decodeHtml(comment.body_html);

    if (!body && !html) {
        return false;
    }

    const record = compactRecord({
        dataType: 'comment',
        id: comment.name || null,
        parsedId: comment.id || null,
        url: absoluteRedditUrl(comment.permalink),
        permalink: absoluteRedditUrl(comment.permalink),
        parentId: comment.parent_id || null,
        postId: post.name || null,
        parsedPostId: post.id || null,
        postTitle: post.title || null,
        postAuthor: post.author || null,
        postUrl: absoluteRedditUrl(post.permalink),
        username: comment.author || null,
        userId: comment.author_fullname || null,
        communityName: comment.subreddit_name_prefixed || post.subreddit_name_prefixed || null,
        parsedCommunityName: comment.subreddit || post.subreddit || null,
        subredditId: comment.subreddit_id || post.subreddit_id || null,
        body,
        html,
        depth: comment.depth ?? 0,
        upVotes: comment.score ?? 0,
        ups: comment.ups ?? 0,
        downs: comment.downs ?? 0,
        controversiality: comment.controversiality ?? 0,
        totalAwardsReceived: comment.total_awards_received ?? 0,
        isSubmitter: Boolean(comment.is_submitter),
        isStickied: Boolean(comment.stickied),
        isLocked: Boolean(comment.locked),
        isArchived: Boolean(comment.archived),
        isCollapsed: Boolean(comment.collapsed),
        authorIsBlocked: Boolean(comment.author_is_blocked),
        authorPremium: Boolean(comment.author_premium),
        authorFlairText: comment.author_flair_text || null,
        authorFlairRichtext: joinRichText(comment.author_flair_richtext),
        distinguished: comment.distinguished || null,
        createdAt: toIsoString(comment.created_utc),
        editedAt: toEditedIsoString(comment.edited),
        scrapedAt: new Date().toISOString(),
        sourceUrl,
        retrievalSource: 'comment_thread',
    });

    await Actor.pushData(record);
    const currentState = runState;
    currentState.seenComments.add(recordId);
    currentState.commentsSaved += 1;
    currentState.commentsSavedByPost.set(
        post.id,
        currentState.commentsSavedForPost(post.id) + 1,
    );

    return true;
}

async function createVerifiedSession({ proxyUrl, seedUrl }) {
    const userAgent = USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
    const browser = await firefox.launch({
        headless: true,
        proxy: proxyUrl ? toPlaywrightProxy(proxyUrl) : undefined,
    });
    const context = await browser.newContext({
        userAgent,
        locale: 'en-US',
        viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();

    await page.route('**/*', (route) => {
        const type = route.request().resourceType();
        const url = route.request().url();

        if (
            ['image', 'font', 'media', 'stylesheet'].includes(type) ||
            url.includes('googletagmanager') ||
            url.includes('google-analytics') ||
            url.includes('doubleclick') ||
            url.includes('redditstatic.com/desktop2x/img')
        ) {
            return route.abort();
        }

        return route.continue();
    });

    const capturedHeaders = {};
    page.on('request', (request) => {
        if (!request.url().includes('reddit.com')) {
            return;
        }

        const headers = request.headers();
        for (const key of ['accept-language', 'origin', 'referer']) {
            if (headers[key] && !capturedHeaders[key]) {
                capturedHeaders[key] = headers[key];
            }
        }
    });

    for (let attempt = 1; attempt <= 2; attempt += 1) {
        await page.goto(seedUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });

        const verificationUrl = buildVerificationUrl(seedUrl);
        const status = await waitForVerifiedApiAccess(page, verificationUrl);

        if (status === 200) {
            await page.close().catch(() => {});
            return {
                browser,
                context,
                api: context.request,
                userAgent,
                proxyUrl,
                headers: {
                    'accept-language': capturedHeaders['accept-language'] || 'en-US,en;q=0.9',
                    origin: capturedHeaders.origin || REDDIT_ORIGIN,
                    referer: capturedHeaders.referer || `${REDDIT_ORIGIN}/`,
                },
            };
        }

        log.warning('Reddit session verification failed, retrying bootstrap.', {
            attempt,
            status,
            seedUrl,
        });
    }

    await closeSession({ browser, context, page });
    throw new Error(`Unable to verify a Reddit session for ${seedUrl}.`);
}

async function waitForVerifiedApiAccess(page, verificationUrl) {
    const deadline = Date.now() + SESSION_VERIFY_TIMEOUT_MS;

    while (Date.now() < deadline) {
        const status = await page.evaluate(async (url) => {
            const response = await fetch(url, {
                credentials: 'include',
                headers: { accept: 'application/json, text/plain, */*' },
            }).catch(() => null);
            return response?.status ?? 0;
        }, verificationUrl).catch(() => 0);

        if (status === 200) {
            return status;
        }

        await page.waitForTimeout(SESSION_VERIFY_INTERVAL_MS);
    }

    return 0;
}

async function fetchJsonWithSession({
    state: runState,
    url,
    referer,
    seedUrl,
}) {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
        const response = await runState.session.api.get(url, {
            failOnStatusCode: false,
            headers: {
                'user-agent': runState.session.userAgent,
                accept: JSON_ACCEPT_HEADER,
                'accept-language': runState.session.headers['accept-language'],
                origin: runState.session.headers.origin,
                referer: referer || runState.session.headers.referer,
            },
        });
        const statusCode = response.status();

        if (statusCode === 200) {
            try {
                return await response.json();
            } catch (error) {
                throw new Error(`Invalid JSON from ${url}: ${error.message}`);
            }
        }

        if (statusCode === 403 && attempt === 1) {
            log.warning('Received 403 from Reddit JSON endpoint, refreshing browser session.', { url });
            await closeSession(runState.session);
            const currentState = runState;
            currentState.session = await createVerifiedSession({
                proxyUrl: sharedProxyUrl,
                seedUrl,
            });
            continue;
        }

        throw new Error(`Request failed with status ${statusCode} for ${url}.`);
    }

    throw new Error(`Unable to fetch ${url} after retrying the verified session.`);
}

function shouldIncludePost(post) {
    if (!post || post.kind === 'more') {
        return false;
    }

    if (post.stickied || (!includeNSFW && post.over_18)) {
        return false;
    }

    if (!maxPostAgeDays) {
        return true;
    }

    const createdAt = post.created_utc ? new Date(post.created_utc * 1000) : null;
    if (!createdAt || Number.isNaN(createdAt.getTime())) {
        return true;
    }

    const ageMs = Date.now() - createdAt.getTime();
    return ageMs <= maxPostAgeDays * 24 * 60 * 60 * 1000;
}

function detectTargetType(url) {
    if (url.includes('/comments/')) {
        return 'post';
    }

    if (url.includes('/user/') || url.includes('/u/')) {
        return 'user';
    }

    return 'community';
}

function normalizeRedditUrl(rawUrl) {
    if (!rawUrl) {
        return null;
    }

    try {
        const url = new URL(rawUrl, REDDIT_ORIGIN);
        if (!url.hostname.endsWith('reddit.com')) {
            return null;
        }

        url.hostname = 'www.reddit.com';
        url.search = '';
        url.hash = '';
        url.pathname = url.pathname.replace(/\.json$/i, '').replace(/\/$/, '');
        return url.toString();
    } catch {
        return null;
    }
}

function buildListingUrl(baseUrl, {
    sort: sortParam,
    time: timeParam,
    after,
    limit,
    count,
}) {
    const url = new URL(baseUrl);
    const normalizedSort = normalizeSort(sortParam);

    if (normalizedSort && normalizedSort !== 'hot') {
        url.pathname = `${url.pathname}/${normalizedSort}`.replace(/\/+/g, '/');
    }

    url.pathname = `${url.pathname}.json`.replace(/\/+/g, '/');
    url.searchParams.set('raw_json', '1');
    url.searchParams.set('limit', String(limit ?? 100));
    if (normalizedSort === 'top' && timeParam) {
        url.searchParams.set('t', timeParam);
    }
    if (after) {
        url.searchParams.set('after', after);
    }
    if (Number.isFinite(count) && count > 0) {
        url.searchParams.set('count', String(count));
    }
    return url.toString();
}

function buildPostJsonUrl(url) {
    const parsed = new URL(`${url}.json`);
    parsed.searchParams.set('raw_json', '1');
    return parsed.toString();
}

function buildVerificationUrl(seedUrl) {
    const targetType = detectTargetType(seedUrl);
    if (targetType === 'post') {
        return buildPostJsonUrl(seedUrl);
    }

    return buildListingUrl(seedUrl, {
        sort: 'new',
        time: 'all',
        limit: 1,
        count: 0,
    });
}

function buildMoreChildrenUrl(linkId, childrenIds) {
    const url = new URL(`${REDDIT_ORIGIN}/api/morechildren.json`);
    url.searchParams.set('api_type', 'json');
    url.searchParams.set('link_id', linkId);
    url.searchParams.set('children', childrenIds.join(','));
    url.searchParams.set('limit_children', 'false');
    url.searchParams.set('raw_json', '1');
    return url.toString();
}

function absoluteRedditUrl(path) {
    if (!path) {
        return null;
    }

    if (/^https?:\/\//i.test(path)) {
        return path;
    }

    return `${REDDIT_ORIGIN}${path}`;
}

function extractExternalLink(url) {
    if (!url || !/^https?:\/\//i.test(url) || url.includes('reddit.com')) {
        return null;
    }

    return url;
}

function collectImageUrls(post) {
    const images = new Set();

    if (post.preview?.images?.[0]?.source?.url) {
        images.add(normalizePreviewUrl(post.preview.images[0].source.url));
    }

    if (post.media_metadata) {
        for (const media of Object.values(post.media_metadata)) {
            if (media?.s?.u) {
                images.add(normalizePreviewUrl(media.s.u));
            }
        }
    }

    return [...images].filter(Boolean);
}

function normalizePreviewUrl(url) {
    return typeof url === 'string'
        ? decodeHtml(url)
        : null;
}

function inferMediaType(post) {
    if (post.is_video) {
        return 'video';
    }
    if (collectImageUrls(post).length > 0) {
        return 'image';
    }
    if (post.is_self) {
        return 'text';
    }
    if (extractExternalLink(post.url)) {
        return 'link';
    }
    return null;
}

function decodeHtml(value) {
    if (typeof value !== 'string' || value.length === 0) {
        return null;
    }

    return value
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'");
}

function toIsoString(timestamp) {
    if (!timestamp && timestamp !== 0) {
        return null;
    }

    const date = new Date(Number(timestamp) * 1000);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toEditedIsoString(value) {
    if (!value || typeof value !== 'number') {
        return null;
    }

    return toIsoString(value);
}

function joinRichText(items) {
    if (!Array.isArray(items) || items.length === 0) {
        return null;
    }

    const values = items
        .map((item) => item?.t)
        .filter(Boolean);

    return values.length > 0 ? values.join(' ') : null;
}

function nonEmptyString(value) {
    if (typeof value !== 'string') {
        return null;
    }

    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}

function compactRecord(record) {
    return Object.fromEntries(Object.entries(record).filter(([, value]) => {
        if (value === undefined || value === '') {
            return false;
        }

        if (Array.isArray(value) && value.length === 0) {
            return false;
        }

        return true;
    }));
}

function chunk(items, size) {
    const chunks = [];

    for (let index = 0; index < items.length; index += size) {
        chunks.push(items.slice(index, index + size));
    }

    return chunks;
}

function normalizeSort(sortValue) {
    if (typeof sortValue !== 'string' || sortValue.trim() === '') {
        return 'new';
    }

    return sortValue.trim().toLowerCase();
}

function firstFiniteInteger(...values) {
    for (const value of values) {
        const numericValue = Number(value);
        if (Number.isFinite(numericValue)) {
            return numericValue;
        }
    }

    return undefined;
}

async function runTasksWithConcurrency(tasks, concurrency) {
    const queue = [...tasks];
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
        while (queue.length > 0) {
            const task = queue.shift();
            if (!task) {
                return;
            }
            await task();
        }
    });

    await Promise.all(workers);
}

function toPlaywrightProxy(proxyUrl) {
    const parsed = new URL(proxyUrl);
    return {
        server: `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}`,
        username: decodeURIComponent(parsed.username),
        password: decodeURIComponent(parsed.password),
    };
}

async function closeSession(session) {
    await session?.page?.close().catch(() => {});
    await session?.context?.close().catch(() => {});
    await session?.browser?.close().catch(() => {});
}

async function readLocalInput() {
    try {
        const raw = await readFile(new URL('../input.json', import.meta.url), 'utf8');
        return JSON.parse(raw);
    } catch {
        return {};
    }
}
