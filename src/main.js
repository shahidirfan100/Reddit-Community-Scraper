import { readFile } from 'node:fs/promises';

import { Actor, log } from 'apify';
import { Impit } from 'impit';

const ARCTIC_SHIFT_ORIGIN = 'https://arctic-shift.photon-reddit.com';
const REDDIT_ORIGIN = 'https://www.reddit.com';
const COMMENT_FETCH_CONCURRENCY = 4;
const API_REQUEST_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 400;
const RETRY_MAX_DELAY_MS = 8000;
const MAX_API_PAGE_SIZE = 100;
const DATASET_BATCH_SIZE = 50;

await Actor.init();

const actorInput = await Actor.getInput();
const input = actorInput ?? await readLocalInput();
const maxPostCount = firstNonNegativeInteger(
    input.maxPostCount,
    input.resultsWanted,
    input.results_wanted,
    input.maxResults,
    4,
);
const maxCommentsPerPost = firstNonNegativeInteger(
    input.maxCommentsPerPost,
    input.maxComments,
    input.max_comments_per_post,
    2,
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


const proxyConfiguration = effectiveProxyInput
    ? await Actor.createProxyConfiguration(effectiveProxyInput)
    : undefined;
const proxyUrl = proxyConfiguration
    ? await proxyConfiguration.newUrl()
    : undefined;
const client = new Impit({
    browser: 'chrome',
    ignoreTlsErrors: true,
    ...(proxyUrl && { proxyUrl }),
});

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
            ...parseRedditTarget(normalizedUrl),
        };
    })
    .filter(Boolean);

if (normalizedTargets.length === 0) {
    throw new Error('No valid Reddit URLs were found in startUrls.');
}

const state = {
    client,
    postsSaved: 0,
    commentsSaved: 0,
    seenPosts: new Set(),
    seenComments: new Set(),
    commentsSavedByPost: new Map(),
    pendingRecords: [],
    recordsPushed: 0,
    batchesPushed: 0,
    commentFailures: 0,
    retryCount: 0,
};
state.commentsSavedForPost = (postId) => state.commentsSavedByPost.get(postId) ?? 0;

try {
    for (const target of normalizedTargets) {
        if (state.postsSaved >= maxPostCount) {
            break;
        }

        if (target.type === 'community' || target.type === 'user') {
            await processListingTarget({
                target,
                postsLimit: maxPostCount - state.postsSaved,
                state,
            });
            continue;
        }

        await processPostTarget({ target, state });
    }

    await flushPendingRecords(state);
    log.info('Extraction complete.', {
        postsSaved: state.postsSaved,
        commentsSaved: state.commentsSaved,
        recordsPushed: state.recordsPushed,
        batchesPushed: state.batchesPushed,
        commentFailures: state.commentFailures,
        retries: state.retryCount,
        targetsProcessed: normalizedTargets.length,
        retrievalSource: 'arctic_shift',
    });
} finally {
    await flushPendingRecords(state);
    await Actor.exit();
}

async function processListingTarget({ target, postsLimit, state: runState }) {
    let before = null;
    let postsForTarget = 0;
    let previousBefore = null;
    const after = buildListingStartDate();

    while (postsForTarget < postsLimit && runState.postsSaved < maxPostCount) {
        const remainingPosts = Math.min(
            postsLimit - postsForTarget,
            maxPostCount - runState.postsSaved,
        );
        const requestLimit = Math.min(MAX_API_PAGE_SIZE, Math.max(1, remainingPosts));
        const payload = await fetchPosts({
            state: runState,
            subreddit: target.type === 'community' ? target.subreddit : undefined,
            author: target.type === 'user' ? target.username : undefined,
            after,
            before,
            limit: requestLimit,
        });
        const posts = Array.isArray(payload?.data) ? payload.data : [];

        if (posts.length === 0) {
            break;
        }

        const commentTasks = [];
        let oldestCreatedUtc = null;
        for (const rawPost of posts) {
            const post = normalizeArcticPost(rawPost);
            if (!post) {
                continue;
            }

            const createdUtc = numericTimestamp(post.created_utc);
            if (createdUtc !== null && (oldestCreatedUtc === null || createdUtc < oldestCreatedUtc)) {
                oldestCreatedUtc = createdUtc;
            }

            if (!shouldIncludePost(post)) {
                continue;
            }

            const saved = await savePostRecord({
                post,
                sourceUrl: target.normalizedUrl,
                retrievalSource: 'arctic_shift_listing',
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

            if (postsForTarget >= postsLimit || runState.postsSaved >= maxPostCount) {
                break;
            }
        }

        if (commentTasks.length > 0) {
            await runTasksWithConcurrency(commentTasks, COMMENT_FETCH_CONCURRENCY);
        }

        if (posts.length < requestLimit || oldestCreatedUtc === null) {
            break;
        }

        const nextBefore = new Date(Math.max(0, oldestCreatedUtc - 1) * 1000).toISOString();
        if (nextBefore === previousBefore) {
            break;
        }
        previousBefore = nextBefore;
        before = nextBefore;
    }
}

async function processPostTarget({ target, state: runState }) {
    if (maxPostCount === 0) {
        return;
    }

    const payload = await fetchPostById({ state: runState, postId: target.postId });
    const rawPost = Array.isArray(payload?.data) ? payload.data[0] : null;
    const post = normalizeArcticPost(rawPost);

    if (!post) {
        return;
    }

    if (!shouldIncludePost(post)) {
        return;
    }

    const saved = await savePostRecord({
        post,
        sourceUrl: target.normalizedUrl,
        retrievalSource: 'arctic_shift_post',
        state: runState,
    });

    if (!saved || skipComments || maxCommentsPerPost <= 0) {
        return;
    }

    await collectCommentsForPost({
        post,
        state: runState,
        sourceUrl: target.normalizedUrl,
    });
}

async function queueRecord(record, runState) {
    runState.pendingRecords.push(record);

    if (runState.pendingRecords.length >= DATASET_BATCH_SIZE) {
        await flushPendingRecords(runState);
    }
}

async function flushPendingRecords(runState) {
    const currentState = runState;
    if (currentState.pendingRecords.length === 0) {
        return;
    }

    const batch = currentState.pendingRecords.splice(0, DATASET_BATCH_SIZE);
    await Actor.pushData(batch);

    currentState.recordsPushed += batch.length;
    currentState.batchesPushed += 1;

    log.info('Dataset batch pushed.', {
        batchSize: batch.length,
        totalRecords: currentState.recordsPushed,
        batchNumber: currentState.batchesPushed,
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
        communityName: post.subreddit_name_prefixed || subredditPrefix(post.subreddit),
        parsedCommunityName: post.subreddit || null,
        subredditId: post.subreddit_id || null,
        flair: post.link_flair_text || null,
        domain: post.domain || null,
        link: extractExternalLink(post.url_overridden_by_dest || post.url),
        thumbnailUrl: normalizePreviewUrl(post.thumbnail),
        imageUrls: collectImageUrls(post),
        mediaType: inferMediaType(post),
        numberOfComments: post.num_comments ?? 0,
        upVotes: post.score ?? 0,
        upVoteRatio: post.upvote_ratio ?? 0,
        ups: post.ups ?? post.score ?? 0,
        downs: post.downs ?? 0,
        totalAwardsReceived: post.total_awards_received ?? 0,
        gilded: post.gilded ?? 0,
        isVideo: Boolean(post.is_video),
        isAd: Boolean(post.promoted || post.is_created_from_ads_ui),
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

    await queueRecord(record, runState);
    const currentState = runState;
    currentState.seenPosts.add(recordId);
    currentState.postsSaved += 1;

    return true;
}

async function collectCommentsForPost(args) {
    try {
        await collectCommentsForPostInternal(args);
    } catch {
        const currentState = args.state;
        currentState.commentFailures += 1;
    }
}

async function collectCommentsForPostInternal({
    post,
    state: runState,
    sourceUrl,
}) {
    let before = null;
    let previousBefore = null;

    while (runState.commentsSavedForPost(post.id) < maxCommentsPerPost) {
        const remaining = maxCommentsPerPost - runState.commentsSavedForPost(post.id);
        const payload = await fetchComments({
            state: runState,
            postId: post.id,
            limit: Math.min(MAX_API_PAGE_SIZE, Math.max(1, remaining)),
            before,
        });
        const rawComments = Array.isArray(payload?.data) ? payload.data : [];

        if (rawComments.length === 0) {
            break;
        }

        const comments = rawComments
            .map((comment) => normalizeArcticComment(comment, post))
            .filter(Boolean);
        const depthMap = buildCommentDepthMap(comments, post.name);
        let oldestCreatedUtc = null;

        for (const comment of comments) {
            const createdUtc = numericTimestamp(comment.created_utc);
            if (createdUtc !== null && (oldestCreatedUtc === null || createdUtc < oldestCreatedUtc)) {
                oldestCreatedUtc = createdUtc;
            }
            comment.depth = depthMap.get(comment.name) ?? 0;
            await saveCommentRecord({
                comment,
                post,
                sourceUrl,
                runState,
            });
        }

        if (rawComments.length < Math.min(MAX_API_PAGE_SIZE, Math.max(1, remaining)) || oldestCreatedUtc === null) {
            break;
        }

        const nextBefore = new Date(Math.max(0, oldestCreatedUtc - 1) * 1000).toISOString();
        if (nextBefore === previousBefore) {
            break;
        }
        previousBefore = nextBefore;
        before = nextBefore;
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
        communityName: comment.subreddit_name_prefixed || post.subreddit_name_prefixed || subredditPrefix(post.subreddit),
        parsedCommunityName: comment.subreddit || post.subreddit || null,
        subredditId: comment.subreddit_id || post.subreddit_id || null,
        body,
        html,
        depth: comment.depth ?? 0,
        upVotes: comment.score ?? 0,
        ups: comment.ups ?? comment.score ?? 0,
        downs: comment.downs ?? 0,
        controversiality: comment.controversiality ?? 0,
        numberOfreplies: comment.numberOfreplies ?? 0,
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
        retrievalSource: 'arctic_shift_comments',
    });

    await queueRecord(record, runState);
    const currentState = runState;
    currentState.seenComments.add(recordId);
    currentState.commentsSaved += 1;
    currentState.commentsSavedByPost.set(
        post.id,
        currentState.commentsSavedForPost(post.id) + 1,
    );

    return true;
}

async function fetchPosts({ state: runState, subreddit, author, after, before, limit }) {
    const params = new URLSearchParams({
        sort: 'desc',
        limit: String(Math.min(MAX_API_PAGE_SIZE, limit)),
        md2html: 'true',
    });
    if (subreddit) {
        params.set('subreddit', subreddit);
    }
    if (author) {
        params.set('author', author);
    }
    if (after) {
        params.set('after', after);
    }
    if (before) {
        params.set('before', before);
    }

    return fetchArcticJson({
        state: runState,
        path: '/api/posts/search',
        params,
    });
}

async function fetchPostById({ state: runState, postId }) {
    const params = new URLSearchParams({
        ids: postId,
        md2html: 'true',
    });

    return fetchArcticJson({
        state: runState,
        path: '/api/posts/ids',
        params,
    });
}

async function fetchComments({ state: runState, postId, limit, before }) {
    const params = new URLSearchParams({
        link_id: `t3_${postId}`,
        sort: 'desc',
        limit: String(Math.min(MAX_API_PAGE_SIZE, limit)),
        md2html: 'true',
    });
    if (before) {
        params.set('before', before);
    }

    return fetchArcticJson({
        state: runState,
        path: '/api/comments/search',
        params,
    });
}

async function fetchArcticJson({ state: runState, path, params }) {
    const requestUrl = `${ARCTIC_SHIFT_ORIGIN}${path}?${params.toString()}`;
    let lastError;

    for (let attempt = 1; attempt <= API_REQUEST_ATTEMPTS; attempt += 1) {
        let response;
        try {
            response = await runState.client.fetch(requestUrl);
        } catch (error) {
            lastError = error;
            if (attempt === API_REQUEST_ATTEMPTS) {
                break;
            }
            await waitBeforeRetry({ attempt, state: runState });
            continue;
        }

        const responseBody = await response.text();
        if (response.status >= 200 && response.status < 300) {
            try {
                const payload = JSON.parse(responseBody);
                if (!payload || typeof payload !== 'object') {
                    throw new Error('response is not a JSON object');
                }
                return payload;
            } catch (error) {
                throw new Error(`Invalid Arctic Shift JSON from ${path}: ${error.message}`);
            }
        }

        const error = new Error(`Arctic Shift returned HTTP ${response.status} for ${path}`);
        lastError = error;
        if (!isRetryableStatus(response.status) || attempt === API_REQUEST_ATTEMPTS) {
            break;
        }

        await waitBeforeRetry({
            attempt,
            response,
            state: runState,
        });
    }

    throw new Error(`Unable to fetch Arctic Shift ${path}: ${lastError?.message || 'unknown error'}`);
}

function normalizeArcticPost(rawPost) {
    if (!rawPost || typeof rawPost !== 'object' || !rawPost.id) {
        return null;
    }

    const permalink = derivePostPermalink(rawPost);
    return {
        ...rawPost,
        name: rawPost.name || `t3_${rawPost.id}`,
        permalink,
        selftext_html: rawPost.selftext_html || null,
        is_self: rawPost.is_self ?? (rawPost.domain?.startsWith('self.') || false),
        is_video: rawPost.is_video ?? rawPost.post_hint === 'hosted:video',
        subreddit_name_prefixed: rawPost.subreddit_name_prefixed || subredditPrefix(rawPost.subreddit),
    };
}

function normalizeArcticComment(rawComment, post) {
    if (!rawComment || typeof rawComment !== 'object' || !rawComment.id) {
        return null;
    }

    const commentId = rawComment.name || `t1_${rawComment.id}`;
    const postPermalink = post.permalink.endsWith('/') ? post.permalink : `${post.permalink}/`;
    return {
        ...rawComment,
        name: commentId,
        permalink: rawComment.permalink || `${postPermalink}${rawComment.id}/`,
        link_id: rawComment.link_id || post.name,
        subreddit_name_prefixed: rawComment.subreddit_name_prefixed || post.subreddit_name_prefixed,
        body_html: rawComment.body_html || null,
    };
}

function derivePostPermalink(post) {
    if (typeof post.permalink === 'string' && post.permalink.length > 0) {
        return post.permalink.startsWith('/') ? post.permalink : new URL(post.permalink).pathname;
    }

    if (typeof post.url === 'string') {
        try {
            const parsed = new URL(post.url);
            if (parsed.hostname.endsWith('reddit.com') && parsed.pathname.includes('/comments/')) {
                return parsed.pathname;
            }
        } catch {
            // Use the fallback below when the source URL is not a valid URL.
        }
    }

    const subreddit = post.subreddit || 'unknown';
    return `/r/${encodeURIComponent(subreddit)}/comments/${post.id}/`;
}

function buildCommentDepthMap(comments, postId) {
    const byId = new Map(comments.map((comment) => [comment.name, comment]));
    const depths = new Map();

    for (const comment of comments) {
        let depth = 0;
        let parentId = comment.parent_id;
        const visited = new Set();

        while (parentId && parentId !== postId && byId.has(parentId) && !visited.has(parentId)) {
            visited.add(parentId);
            depth += 1;
            parentId = byId.get(parentId).parent_id;
        }

        depths.set(comment.name, depth);
    }

    return depths;
}

function shouldIncludePost(post) {
    if (!post || post.stickied || (!includeNSFW && post.over_18)) {
        return false;
    }

    if (!maxPostAgeDays) {
        return true;
    }

    const createdAt = post.created_utc ? new Date(Number(post.created_utc) * 1000) : null;
    if (!createdAt || Number.isNaN(createdAt.getTime())) {
        return true;
    }

    const ageMs = Date.now() - createdAt.getTime();
    return ageMs <= maxPostAgeDays * 24 * 60 * 60 * 1000;
}

function parseRedditTarget(url) {
    const segments = new URL(url).pathname.split('/').filter(Boolean);
    const commentsIndex = segments.indexOf('comments');
    if (commentsIndex >= 0 && segments[commentsIndex + 1]) {
        return {
            type: 'post',
            subreddit: segments[commentsIndex - 1] === 'r' ? segments[commentsIndex] : null,
            postId: segments[commentsIndex + 1].replace(/^t3_/i, ''),
        };
    }

    const userIndex = segments.findIndex((segment) => segment === 'user' || segment === 'u');
    if (userIndex >= 0 && segments[userIndex + 1]) {
        return {
            type: 'user',
            username: segments[userIndex + 1],
        };
    }

    const subredditIndex = segments.indexOf('r');
    return {
        type: 'community',
        subreddit: subredditIndex >= 0 ? segments[subredditIndex + 1] : segments[0],
    };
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

function buildListingStartDate() {
    const dates = [];
    if (maxPostAgeDays) {
        dates.push(Date.now() - maxPostAgeDays * 24 * 60 * 60 * 1000);
    }

    if (['top', 'comments'].includes(normalizeSort(sort)) && time !== 'all') {
        const durationDays = {
            hour: 1 / 24,
            day: 1,
            week: 7,
            month: 31,
            year: 366,
        }[time];
        if (durationDays) {
            dates.push(Date.now() - durationDays * 24 * 60 * 60 * 1000);
        }
    }

    if (dates.length === 0) {
        return null;
    }

    return new Date(Math.max(...dates)).toISOString();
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

function subredditPrefix(subreddit) {
    return subreddit ? `r/${subreddit}` : null;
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
    return typeof url === 'string' ? decodeHtml(url) : null;
}

function inferMediaType(post) {
    if (post.is_video) {
        return 'video';
    }
    if (collectImageUrls(post).length > 0 || post.post_hint === 'image') {
        return 'image';
    }
    if (post.is_self) {
        return 'text';
    }
    if (extractExternalLink(post.url_overridden_by_dest || post.url)) {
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

function numericTimestamp(value) {
    const numericValue = Number(value);
    return Number.isFinite(numericValue) ? numericValue : null;
}

function firstNonNegativeInteger(...values) {
    for (const value of values) {
        const numericValue = Number(value);
        if (Number.isSafeInteger(numericValue) && numericValue >= 0) {
            return numericValue;
        }
    }

    return undefined;
}

function normalizeSort(sortValue) {
    if (typeof sortValue !== 'string' || sortValue.trim() === '') {
        return 'new';
    }

    return sortValue.trim().toLowerCase();
}

function isRetryableStatus(status) {
    return status === 408 || status === 429 || status >= 500;
}

async function waitBeforeRetry({ attempt, response, state: runState }) {
    const currentState = runState;
    const retryAfterMs = parseRetryAfterMs(response?.headers?.get?.('retry-after'));
    const resetMs = parseRateLimitResetMs(response?.headers);
    const exponentialDelayMs = Math.min(
        RETRY_MAX_DELAY_MS,
        RETRY_BASE_DELAY_MS * (2 ** (attempt - 1)),
    );
    const jitterMs = Math.floor(Math.random() * 250);
    const delayMs = Math.min(
        RETRY_MAX_DELAY_MS,
        retryAfterMs ?? resetMs ?? exponentialDelayMs + jitterMs,
    );

    currentState.retryCount += 1;
    await new Promise((resolve) => {
        setTimeout(resolve, delayMs);
    });
}

function parseRetryAfterMs(value) {
    if (!value) {
        return null;
    }

    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) {
        return Math.min(RETRY_MAX_DELAY_MS, seconds * 1000);
    }

    const timestamp = Date.parse(value);
    if (!Number.isNaN(timestamp)) {
        return Math.min(RETRY_MAX_DELAY_MS, Math.max(0, timestamp - Date.now()));
    }

    return null;
}

function parseRateLimitResetMs(headers) {
    const resetSeconds = Number(headers?.get?.('x-ratelimit-reset'));
    if (Number.isFinite(resetSeconds) && resetSeconds >= 0) {
        return Math.min(RETRY_MAX_DELAY_MS, resetSeconds * 1000);
    }

    const resetAt = headers?.get?.('x-ratelimit-reset-at');
    const resetTimestamp = resetAt ? Date.parse(resetAt) : Number.NaN;
    return Number.isNaN(resetTimestamp)
        ? null
        : Math.min(RETRY_MAX_DELAY_MS, Math.max(0, resetTimestamp - Date.now()));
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

async function readLocalInput() {
    try {
        const raw = await readFile(new URL('../input.json', import.meta.url), 'utf8');
        return JSON.parse(raw);
    } catch {
        return {};
    }
}
