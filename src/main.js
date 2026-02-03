import { Actor } from "apify";
import { HttpCrawler } from "crawlee";

await Actor.init();
console.log("Current run ID:", Actor.getEnv().actorRunId);

// Get input
const input = await Actor.getInput();
const startUrls = input?.startUrls?.length
  ? input.startUrls
  : [{ url: "https://www.reddit.com/r/all/" }];
const skipUserPosts = false; //input?.skipUserPosts === true;
// const skipCommunity = input?.skipCommunity === true;
const sort = input?.sort || "new";
const time = input?.time || "all";
const includeNSFW = input?.includeNSFW === true;
const maxItems = null;
const maxPostCount = Number.isFinite(input?.maxPostCount)
  ? input.maxPostCount
  : 10;
const maxComments = Number.isFinite(input?.maxCommentsPerPost)
  ? input.maxCommentsPerPost
  : 10;
const maxCommunitiesCount = maxPostCount;
const postDateLimit = null;
const maxPostAgeDays = Number.isFinite(input?.maxPostAgeDays)
  ? input.maxPostAgeDays
  : null;
const debugMode = false;
const startPage = 1;
const endPage = null;
const skipComments = input?.skipComments === true;
const maxRequestRetries = 3;
const maxConcurrency = 10;
const proxyInput = input?.proxy || {
  useApifyProxy: true,
  apifyProxyGroups: ["RESIDENTIAL"],
};
const useOldReddit = true;

// Validate input
if (!startUrls?.length || !Array.isArray(startUrls)) {
  throw new Error("Invalid or missing startUrls in input");
}

if (startPage < 1) {
  throw new Error("startPage must be at least 1");
}

if (endPage !== null && endPage < startPage) {
  throw new Error("endPage must be greater than or equal to startPage");
}

if (debugMode) {
  console.log("=== DEBUG MODE ENABLED ===");
  console.log(
    "Configuration:",
    JSON.stringify(
      {
        startUrls: startUrls.length,
        // skipUserPosts,
        // skipCommunity,
        sort,
        time,
        includeNSFW,
        maxPostCount,
        maxCommentsPerPost:maxComments,
        // maxCommunitiesCount,
        postDateLimit,
        maxPostAgeDays,
        skipComments,
        useOldReddit,
        proxyInput,
      },
      null,
      2
    )
  );
}

const REDDIT_ORIGIN = useOldReddit
  ? "https://old.reddit.com"
  : "https://www.reddit.com";
const OUTPUT_REDDIT_ORIGIN = "https://www.reddit.com";

const USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15",
];

function getSessionUserAgent(session) {
  if (!session) {
    return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
  }
  if (!session.userData.userAgent) {
    session.userData.userAgent =
      USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
  }
  return session.userData.userAgent;
}

function toAbsoluteRedditUrl(rawUrl) {
  if (!rawUrl) return null;
  const trimmed = String(rawUrl).trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("/")) {
    return `https://www.reddit.com${trimmed}`;
  }

  if (!/^https?:\/\//i.test(trimmed)) {
    if (/^(r|u|user)\//i.test(trimmed)) {
      return `https://www.reddit.com/${trimmed}`;
    }
  }

  return trimmed;
}

function normalizeRedditBaseUrl(rawUrl) {
  const absolute = toAbsoluteRedditUrl(rawUrl);
  if (!absolute) return null;

  try {
    const url = new URL(absolute);
    if (!/reddit\.com$/i.test(url.hostname)) return null;

    if (useOldReddit) {
      url.hostname = "old.reddit.com";
    } else if (url.hostname === "old.reddit.com") {
      url.hostname = "www.reddit.com";
    }

    url.search = "";
    url.hash = "";

    if (url.pathname.endsWith(".json")) {
      url.pathname = url.pathname.replace(/\.json$/i, "");
    }

    url.pathname = url.pathname.replace(/\/$/, "");
    return url.toString();
  } catch {
    return absolute;
  }
}

function buildJsonUrl(rawUrl, extraParams = {}) {
  const absolute = toAbsoluteRedditUrl(rawUrl);
  if (!absolute) return null;

  try {
    const url = new URL(absolute);
    if (useOldReddit) {
      url.hostname = "old.reddit.com";
    } else if (url.hostname === "old.reddit.com") {
      url.hostname = "www.reddit.com";
    }

    if (!url.pathname.endsWith(".json")) {
      url.pathname = url.pathname.replace(/\/$/, "") + ".json";
    }

    url.searchParams.set("raw_json", "1");
    for (const [key, value] of Object.entries(extraParams)) {
      if (value !== undefined && value !== null && value !== "") {
        url.searchParams.set(key, String(value));
      }
    }

    return url.toString();
  } catch {
    return absolute;
  }
}

function buildListingUrl(baseUrl, { sort: sortParam, time: timeParam, after } = {}) {
  const url = buildJsonUrl(baseUrl);
  if (!url) return null;

  const parsed = new URL(url);
  if (sortParam) parsed.searchParams.set("sort", sortParam);
  if (sortParam === "top" && timeParam && timeParam !== "all") {
    parsed.searchParams.set("t", timeParam);
  }
  if (after) parsed.searchParams.set("after", after);

  return parsed.toString();
}

// Initialize request queue
const requestQueue = await Actor.openRequestQueue();
let totalPostsScraped = 0;
let totalCommentsScraped = 0;
let totalItemsPushed = 0;

const effectiveStartUrls = startUrls.filter(urlObj => {
  let url = typeof urlObj === "string" ? urlObj : urlObj.url;
  if (!url?.includes("reddit.com")) return false;
  
  const isUser = url.includes("/user/") || url.includes("/u/");
  const isCommunity = url.includes("/r/") && !url.includes("/comments/");
  
  if (isUser && skipUserPosts) return false;
  // if (isCommunity && skipCommunity) return false;
  
  return true;
});

const totalValidUrls = effectiveStartUrls.length || 1;
const postsPerUrl = Math.ceil(maxPostCount / totalValidUrls);
const urlPostCounts = new Map(); // Track posts scraped per URL
const commentCountMap = new Map();

// Store posts temporarily to add comments later
const postsMap = new Map();

// Helper function to check if we can push more items
function canPushMoreItems() {
  if (maxItems === null) return true;
  return totalItemsPushed < maxItems;
}
function canPushMoreCommentsItems(postId) {
  return (commentCountMap.get(postId) ?? 0) < maxComments;
}
function incrementCommentCountLimit(postId) {
  let currentCommentCount = (commentCountMap.get(postId) ?? 0);
  commentCountMap.set(postId, currentCommentCount + 1);
}
// Helper function to check if URL can scrape more posts
function canUrlScrapeMorePosts(baseUrl) {
  if (!baseUrl) return totalPostsScraped < maxPostCount;
  const currentCount = urlPostCounts.get(baseUrl) || 0;
  return currentCount < postsPerUrl && totalPostsScraped < maxPostCount;
}

function incrementUrlPostCount(baseUrl) {
  if (!baseUrl) return;
  const currentCount = urlPostCounts.get(baseUrl) || 0;
  urlPostCounts.set(baseUrl, currentCount + 1);
}

// Helper function to check if post meets date limit
function meetsDateLimit(post) {
  if (!postDateLimit) return true;

  const postDate = post.created_utc ? new Date(post.created_utc * 1000) : null;
  if (!postDate) return true;

  const limitDate = new Date(postDateLimit);
  return postDate >= limitDate;
}

function debugPostTimestamps(post, title) {
  console.log(`\n🔍 TIMESTAMP DEBUG for: "${title}"`);
  console.log('Available timestamp fields:');
  
  const timestampFields = ['created_utc', 'created', 'retrieved_utc', 'retrieved_on'];
  
  timestampFields.forEach(field => {
    if (post[field]) {
      const asSeconds = new Date(post[field] * 1000);
      const asMilliseconds = new Date(post[field]);
      
      console.log(`\n${field}: ${post[field]}`);
      console.log(`  As seconds: ${asSeconds}`);
      console.log(`  As milliseconds: ${asMilliseconds}`);
      console.log(`  Field type: ${post[field] > 10000000000 ? 'MILLISECONDS?' : 'SECONDS?'}`);
    }
  });
  
  // Also check if there are any other numeric fields that might be timestamps
  Object.keys(post).forEach(key => {
    if (typeof post[key] === 'number' && post[key] > 1000000000 && !timestampFields.includes(key)) {
      console.log(`\n⚠️  Potential timestamp field "${key}": ${post[key]}`);
      console.log(`  As seconds: ${new Date(post[key] * 1000)}`);
      console.log(`  As milliseconds: ${new Date(post[key])}`);
    }
  });
}

// Helper function to check if post meets maxPostAgeDays
function meetsFilterPostDays(post) {
  if (maxPostAgeDays === null || maxPostAgeDays === undefined) return true;

  // Debug first
  if (debugMode && post.title) {
    debugPostTimestamps(post, post.title);
  }

  let postDate;
  
  // Try different timestamp fields in priority order
  if (post.created_utc) {
    postDate = new Date(post.created_utc * 1000); // Always treat as seconds first
  } else if (post.created) {
    postDate = new Date(post.created * 1000); // Always treat as seconds first
  } else {
    if (debugMode) console.log('   No timestamp found, including post');
    return true; // No date info, include the post
  }

  if (!postDate || isNaN(postDate.getTime())) {
    if (debugMode) console.log('   Invalid date, including post');
    return true;
  }

  const now = new Date();
  const daysDifference = Math.floor((now - postDate) / (1000 * 60 * 60 * 24));
  const meetsCriteria = daysDifference <= maxPostAgeDays;

  if (debugMode) {
    console.log(`📅 Date Check - Post: "${post.title?.substring(0, 50)}..."`);
    console.log(`   Post Date: ${postDate}`);
    console.log(`   Now: ${now}`);
    console.log(`   Days Difference: ${daysDifference}`);
    console.log(`   Filter Days: ${maxPostAgeDays}`);
    console.log(`   Meets Criteria: ${meetsCriteria}`);
    
    if (daysDifference < 0) {
      console.log(`   ⚠️  POST IS FROM THE FUTURE!`);
    }
  }

  return meetsCriteria;
}

// Handle start URLs
for (const urlObj of startUrls) {
  const rawUrl = typeof urlObj === "string" ? urlObj : urlObj.url;
  const absoluteUrl = toAbsoluteRedditUrl(rawUrl);
  if (!absoluteUrl || !absoluteUrl.includes("reddit.com")) continue;

  // Detect URL type
  const isPost = absoluteUrl.includes("/comments/");
  const isUser = absoluteUrl.includes("/user/") || absoluteUrl.includes("/u/");
  const isCommunity = absoluteUrl.includes("/r/") && !isPost;

  if (isUser && skipUserPosts) {
    console.log(`Skipping user URL: ${absoluteUrl}`);
    continue;
  }

  // if (isCommunity && skipCommunity) {
  //   console.log(`Skipping community URL: ${absoluteUrl}`);
  //   continue;
  // }

  const baseUrl = normalizeRedditBaseUrl(absoluteUrl);
  if (!baseUrl) continue;

  let requestUrl = buildJsonUrl(baseUrl);
  if (isCommunity) {
    requestUrl = buildListingUrl(baseUrl, { sort, time });
  }

  await requestQueue.addRequest({
    url: requestUrl,
    userData: {
      page: startPage,
      baseUrl,
      isPost,
      isUser,
      isCommunity,
      type: isUser ? "user" : isPost ? "post" : "community",
    },
  });

  if (debugMode) {
    console.log(
      `Added URL: ${requestUrl} (Type: ${
        isUser ? "user" : isPost ? "post" : "community"
      })`
    );
  }
}

// Create proxy configuration
const proxyConfiguration = await Actor.createProxyConfiguration(proxyInput);

// Create HttpCrawler
const crawler = new HttpCrawler({
  proxyConfiguration,
  requestQueue,
  maxRequestRetries,
  maxConcurrency,
  useSessionPool: true,
  persistCookiesPerSession: true,
  sessionPoolOptions: {
    maxPoolSize: Math.max(20, maxConcurrency * 2),
    sessionOptions: {
      maxUsageCount: 50,
    },
  },

  additionalMimeTypes: ["application/json"],

  preNavigationHooks: [
    async ({ request, session }) => {
      const userAgent = getSessionUserAgent(session);
      request.headers = {
        ...(request.headers || {}),
        "User-Agent": userAgent,
        Accept: "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.9",
        "Accept-Encoding": "gzip, deflate, br",
        Referer: `${REDDIT_ORIGIN}/`,
        Origin: REDDIT_ORIGIN,
      };
    },
  ],

  requestHandler: async ({ request, json, log, response, session }) => {
    const statusCode = response?.statusCode;
    if (statusCode === 404) {
      log.warning(`Not found (404): ${request.url}`);
      return;
    }

    if (statusCode && [401, 403, 429, 503].includes(statusCode)) {
      if (session) session.markBad();
      throw new Error(`Blocked with status ${statusCode}`);
    }

    if (!json) {
      if (session) session.markBad();
      throw new Error(`Missing JSON response for ${request.url}`);
    }

    if (session) session.markGood();

    if (debugMode) {
      log.info(`Processing ${request.url} (Type: ${request.userData.type})`);
    } else {
      log.info(`Processing ${request.url}`);
    }

    try {
      const type = request.userData.type;

      switch (type) {
        case "post":
          log.info(`Processing post json : ${json}`);
          await handlePost(json, request, log);
          break;
        case "community":
          await handleCommunityListing(json, request, log);
          break;
        case "user":
          await handleUserPosts(json, request, log);
          break;
        case "comments":
          await handleComments(json, request, log);
          break;
        default:
          // Legacy handling
          if (request.userData.isPost) {
            await handlePost(json, request, log);
          } else if (request.userData.isUser) {
            await handleUserPosts(json, request, log);
          } else {
            await handleCommunityListing(json, request, log);
          }
      }
    } catch (error) {
      log.error(`Failed to process ${request.url}: ${error.message}`);
      if (debugMode) {
        console.error("Full error:", error);
      }
      throw error;
    }
  },

  failedRequestHandler: async ({ request, log, error }) => {
    log.error(`Request ${request.url} failed after retries: ${error.message}`);
  },
});

// Handle specific post
async function handlePost(json, request, log) {
  if (!canPushMoreItems()) {
    log.info("Max items limit reached, skipping");
    return;
  }

  if (totalPostsScraped >= maxPostCount) {
    log.info("Max post count reached, skipping");
    return;
  }

  if (!Array.isArray(json) || json.length < 1) {
    log.warning("Invalid post response format");
    return;
  }

  const postListing = json[0];
  const postData = postListing?.data?.children?.[0]?.data;

  if (!postData) {
    log.warning("No post data found");
    return;
  }

  // Skip stickied posts
  if (postData.stickied) {
    if (debugMode) log.info(`Skipping stickied post: ${postData.title}`);
    return;
  }

  if (!includeNSFW && postData.over_18) {
    log.info(`Skipping NSFW post: ${postData.title}`);
    return;
  }

  // Check post date limit
  if (!meetsDateLimit(postData)) {
    if (debugMode)
      log.info(`Skipping post outside date limit: ${postData.title}`);
    return;
  }

  // Check maxPostAgeDays
  if (!meetsFilterPostDays(postData)) {
    if (debugMode)
      log.info(`Skipping post outside maxPostAgeDays: ${postData.title}`);
    return;
  }

  const post = extractPostData(postData);

  if (canPushMoreItems()) {
    await Actor.pushData(post);
    totalItemsPushed++;
    totalPostsScraped++;
    incrementUrlPostCount(request.userData.baseUrl);
  } else {
    return;
  }

  log.info(
    `Extracted post: ${post.title} (Total posts: ${totalPostsScraped}/${maxPostCount})`
  );

  // Scrape comments only if maxComments > 0 and not skipping
  if (!skipComments && maxComments > 0 && postData.permalink) {
    const commentsUrl = buildJsonUrl(postData.permalink);
    await requestQueue.addRequest({
      url: commentsUrl,
      userData: {
        type: "comments",
        postId: postData.id,
        postTitle: postData.title,
        communityName: postData.subreddit_name_prefixed || null,
      },
    });
    if (debugMode) {
      log.info(`Added comments URL for post: ${postData.title}`);
    }
  }
}

// Handle comments - flatten structure and limit per post
async function handleComments(json, request, log) {
  // if (!Array.isArray(json) || json.length < 2) {
  //   log.warning('Invalid comments response format');
  //   // Push post without comments
  //   const postId = request.userData.postId;
  //   const post = postsMap.get(postId);
  //   if (post && canPushMoreItems()) {
  //     await Actor.pushData(post);
  //     totalItemsPushed++;
  //     postsMap.delete(postId);
  //   }
  //   return;
  // }

  const commentsListing = json[1];
  const comments = commentsListing?.data?.children;

  // if (!comments || !Array.isArray(comments)) {
  //   log.warning("No comments found");
  //   // Push post without comments
  //   const postId = request.userData.postId;
  //   const post = postsMap.get(postId);
  //   if (post && canPushMoreItems()) {
  //     await Actor.pushData(post);
  //     totalItemsPushed++;
  //     postsMap.delete(postId);
  //   }
  //   return;
  // }

  const postId = request.userData.postId;
  const postTitle = request.userData.postTitle;
  const communityName = request.userData.communityName;

  // Flatten all comments (no nested structure) with hard cap
  function flattenComments(commentsList) {
    const results = [];

    function recurse(list) {
      if (!Array.isArray(list)) return;
      for (const item of list) {
        if (results.length >= maxComments) return; // strict cap
        if (item.kind !== "t1") continue;
        const data = item.data;
        if (
          !data ||
          !data.body ||
          data.body === "[deleted]" ||
          data.body === "[removed]"
        )
          continue;

        let numberOfReplies = 0;
        if (
          data.replies &&
          typeof data.replies === "object" &&
          data.replies.data?.children
        ) {
          numberOfReplies = data.replies.data.children.filter(
            (c) => c.kind === "t1"
          ).length;
        }

        const commentData = {
          id: data.name || null,
          parsedId: data.id || null,
          url: data.permalink
            ? `${OUTPUT_REDDIT_ORIGIN}${data.permalink}`
            : null,
          postId: `t3_${postId}`,
          parentId: data.parent_id || null,
          username: data.author || null,
          userId: data.author_fullname || null,
          category: communityName?.replace("r/", "") || null,
          communityName: communityName || null,
          body: data.body || null,
          createdAt: data.created_utc
            ? new Date(data.created_utc * 1000).toISOString()
            : null,
          scrapedAt: new Date().toISOString(),
          upVotes: data.score || 0,
          numberOfreplies: numberOfReplies,
          html: data.body_html
            ? data.body_html
                .replace(/&amp;/g, "&")
                .replace(/&lt;/g, "<")
                .replace(/&gt;/g, ">")
                .replace(/&quot;/g, '"')
                .replace(/&#39;/g, "'")
            : null,
          dataType: "comment",
        };

        results.push(commentData);

        if (results.length >= maxComments) return; // stop immediately if cap reached

        if (
          data.replies &&
          typeof data.replies === "object" &&
          data.replies.data?.children
        ) {
          recurse(data.replies.data.children);
        }

        if (results.length >= maxComments) return;
      }
    }

    recurse(commentsList);
    return results;
  }

  const extractedComments = flattenComments(comments).slice(0, maxComments); // defensive slice
  const commentCount = extractedComments.length;
  let pushedCount = 0;

  // Then push comments up to the limit
  for (const comment of extractedComments) {
    if (!canPushMoreItems()) {
      log.info(
        `Reached maxItems limit (${maxItems ?? "unlimited"}). Stopping comment push.`
      );
      break;
    }
    if (!canPushMoreCommentsItems(postId)) {
      log.info(
        `Reached maxComments per post limit (${maxComments}) for post ${postId}.`
      );
      break;
    }
    await Actor.pushData(comment);
    totalItemsPushed++;
    totalCommentsScraped++;
    pushedCount++;
    incrementCommentCountLimit(postId);
  }

  log.info(
    `Extracted ${pushedCount}/${commentCount} comments for post: ${postTitle} (Total comments: ${totalCommentsScraped}, Total items: ${totalItemsPushed}/${maxItems ?? "unlimited"})`
  );
}

// Handle community/subreddit listing
async function handleCommunityListing(json, request, log) {
    const currentPage = request.userData.page || 1;
    const baseUrl = request.userData.baseUrl;
  
    // Check if we should skip this page based on startPage
    if (currentPage < startPage) {
      if (debugMode)
        log.info(`Skipping page ${currentPage} (startPage=${startPage}), continuing to next page`);
      
      // Don't scrape, just paginate to reach startPage
      const after = json?.data?.after;
      if (after) {
        const nextUrl = buildListingUrl(baseUrl, { sort, time, after });
        await requestQueue.addRequest({
          url: nextUrl,
          userData: {
            page: currentPage + 1,
            baseUrl: baseUrl,
            type: "community",
          },
        });
      }
      return;
    }
  
    // Check if we've exceeded endPage
    if (endPage !== null && currentPage > endPage) {
      log.info(`Reached endPage limit (${endPage}). Stopping pagination.`);
      return;
    }
  
    if (!canPushMoreItems()) {
      log.info("Max items limit reached, stopping");
      return;
    }
  
    if (!canUrlScrapeMorePosts(baseUrl)) {
      const urlCount = urlPostCounts.get(baseUrl) || 0;
      log.info(`URL reached its post limit (${urlCount}/${postsPerUrl}). Stopping pagination for this URL.`);
      return;
    }
  
    const data = json?.data;
    if (!data) {
      log.warning("No data in response");
      return;
    }
  
    const children = data.children;
    if (!children || !Array.isArray(children)) {
      log.warning("No children found in response");
      return;
    }
  
    let postCount = 0;
    for (const child of children) {
      if (!canPushMoreItems()) {
        log.info(`Reached maxItems limit (${maxItems ?? "unlimited"}). Stopping.`);
        break;
      }
      if (!canUrlScrapeMorePosts(baseUrl)) {
        const urlCount = urlPostCounts.get(baseUrl) || 0;
        log.info(`URL reached its post limit (${urlCount}/${postsPerUrl}). Stopping.`);
        break;
      }
  
      if (child.kind !== "t3") continue;
  
      const post = child.data;
  
      // Skip stickied posts
      if (post.stickied) {
        if (debugMode) log.info(`Skipping stickied post: ${post.title}`);
        continue;
      }
  
      if (!includeNSFW && post.over_18) {
        if (debugMode) log.info(`Skipping NSFW post: ${post.title}`);
        continue;
      }
  
      // Check post date limit
      if (!meetsDateLimit(post)) {
        if (debugMode) log.info(`Skipping post outside date limit: ${post.title}`);
        continue;
      }

      // Check maxPostAgeDays
      if (!meetsFilterPostDays(post)) {
        if (debugMode) log.info(`Skipping post outside maxPostAgeDays: ${post.title}`);
        continue;
      }
  
      const postData = extractPostData(post);
  
      // Store post in map
      postsMap.set(post.id, postData);
      postCount++;
      totalPostsScraped++;
      incrementUrlPostCount(baseUrl);
  
      // Scrape comments only if maxComments > 0 and not skipping
      if (!skipComments && maxComments > 0 && post.permalink) {
        const commentsUrl = buildJsonUrl(post.permalink);
        await requestQueue.addRequest({
          url: commentsUrl,
          userData: {
            type: "comments",
            postId: post.id,
            postTitle: post.title,
            communityName: post.subreddit_name_prefixed || null,
          },
        });
      } else {
        // If not scraping comments, push post immediately
        if (canPushMoreItems()) {
          await Actor.pushData(postData);
          totalItemsPushed++;
          postsMap.delete(post.id);
        }
      }
    }
  
    const urlCount = urlPostCounts.get(baseUrl) || 0;
    log.info(
      `Extracted ${postCount} posts from page ${currentPage} (URL: ${urlCount}/${postsPerUrl}, Total: ${totalPostsScraped}/${maxPostCount}, Items: ${totalItemsPushed}/${maxItems ?? "unlimited"})`
    );
  
    // Handle pagination
    if (canPushMoreItems() && canUrlScrapeMorePosts(baseUrl)) {
      const after = data.after;
  
      if (after && (endPage === null || currentPage < endPage)) {
        const nextUrl = buildListingUrl(baseUrl, { sort, time, after });
  
        await requestQueue.addRequest({
          url: nextUrl,
          userData: {
            page: currentPage + 1,
            baseUrl: baseUrl,
            type: "community",
          },
        });
  
        if (debugMode) {
          log.info(`Added page ${currentPage + 1} to queue`);
        }
      } else if (endPage !== null && currentPage >= endPage) {
        log.info(`Reached endPage (${endPage}). No more pages will be added.`);
      }
    }
  }


// Handle user posts
async function handleUserPosts(json, request, log) {
  if (skipUserPosts) {
    log.info("Skipping user posts (skipUserPosts=true)");
    return;
  }

  const currentPage = request.userData.page || 1;
  const baseUrl = request.userData.baseUrl;

  // Check page range
  if (currentPage < startPage) {
    if (debugMode)
      log.info(`Skipping page ${currentPage} (startPage=${startPage}), continuing to next page`);
    
    // Don't scrape, just paginate to reach startPage
    const after = json?.data?.after;
    if (after) {
      const nextUrl = buildListingUrl(baseUrl, { after });
      await requestQueue.addRequest({
        url: nextUrl,
        userData: {
          page: currentPage + 1,
          baseUrl: baseUrl,
          type: "user",
        },
      });
    }
    return;
  }

  if (endPage !== null && currentPage > endPage) {
    log.info(`Reached endPage limit (${endPage}). Stopping pagination.`);
    return;
  }

  if (!canPushMoreItems()) {
    log.info("Max items limit reached, stopping");
    return;
  }

  if (!canUrlScrapeMorePosts(baseUrl)) {
    const urlCount = urlPostCounts.get(baseUrl) || 0;
    log.info(`URL reached its post limit (${urlCount}/${postsPerUrl}). Stopping.`);
    return;
  }

  const data = json?.data;

  if (!data) {
    log.warning("No data in user response");
    return;
  }

  const children = data.children;

  if (!children || !Array.isArray(children)) {
    log.warning("No children found in user response");
    return;
  }

  let postCount = 0;
  for (const child of children) {
    if (!canPushMoreItems()) break;
    if (!canUrlScrapeMorePosts(baseUrl)) break;

    if (child.kind !== "t3") continue;

    const post = child.data;

    // Skip stickied posts
    if (post.stickied) {
      if (debugMode) log.info(`Skipping stickied post: ${post.title}`);
      continue;
    }

    if (!includeNSFW && post.over_18) {
      if (debugMode) log.info(`Skipping NSFW post: ${post.title}`);
      continue;
    }

    // Check post date limit
    if (!meetsDateLimit(post)) {
      if (debugMode)
        log.info(`Skipping post outside date limit: ${post.title}`);
      continue;
    }

    // Check maxPostAgeDays
    if (!meetsFilterPostDays(post)) {
      if (debugMode)
        log.info(`Skipping post outside maxPostAgeDays: ${post.title}`);
      continue;
    }

    const postData = extractPostData(post);

    // Store post in map
    postsMap.set(post.id, postData);
    postCount++;
    totalPostsScraped++;
    incrementUrlPostCount(baseUrl);

    // Scrape comments only if maxComments > 0 and not skipping
    if (!skipComments && maxComments > 0 && post.permalink) {
      const commentsUrl = buildJsonUrl(post.permalink);
      await requestQueue.addRequest({
        url: commentsUrl,
        userData: {
          type: "comments",
          postId: post.id,
          postTitle: post.title,
          communityName: post.subreddit_name_prefixed || null,
        },
      });
    } else {
      // If not scraping comments, push post immediately
      if (canPushMoreItems()) {
        await Actor.pushData(postData);
        totalItemsPushed++;
        postsMap.delete(post.id);
      }
    }
  }

  const urlCount = urlPostCounts.get(baseUrl) || 0;
  log.info(
    `Extracted ${postCount} posts from user page ${currentPage} (URL: ${urlCount}/${postsPerUrl}, Total: ${totalPostsScraped}/${maxPostCount})`
  );

  // Handle pagination for user posts
  if (canPushMoreItems() && canUrlScrapeMorePosts(baseUrl)) {
    const after = data.after;

    if (after && (endPage === null || currentPage < endPage)) {
      const nextUrl = buildListingUrl(baseUrl, { after });

      await requestQueue.addRequest({
        url: nextUrl,
        userData: {
          page: currentPage + 1,
          baseUrl: baseUrl,
          type: "user",
        },
      });
    }
  }
}

// Extract images from post
function extractImages(post) {
  const images = [];

  // Check preview images
  if (post.preview?.images?.[0]) {
    const previewImage = post.preview.images[0];
    if (previewImage.source?.url) {
      images.push(previewImage.source.url.replace(/&amp;/g, "&"));
    }
  }

  // Check media metadata (for galleries)
  if (post.media_metadata) {
    Object.values(post.media_metadata).forEach((media) => {
      if (media.s?.u) {
        images.push(media.s.u.replace(/&amp;/g, "&"));
      }
    });
  }

  return images;
}

// Helper function to check if URL is an image
function isImageUrl(url) {
  if (!url) return false;
  return /\.(jpg|jpeg|png|gif|webp)$/i.test(url);
}

// Helper function to check if URL is a Reddit post link
function isRedditPostUrl(url) {
  if (!url) return false;
  return url.includes("reddit.com") || url.startsWith("/r/");
}

// Extract post data helper
function extractPostData(post) {
  const postId = post.id || null;
  const fullId = post.name || null;
  const permalink = post.permalink || null;

  const selftext = post.selftext || "";
  const body = selftext.trim() !== "" ? selftext : null;

  let html = post.selftext_html || null;
  if (html) {
    html = html
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'");
  }

  // Get the URL from post
  let postUrl = post.url || null;

  // Determine if this should be in the link field
  // link should only contain external links, NOT images or Reddit links
  let externalLink = null;
  if (postUrl && !isImageUrl(postUrl) && !isRedditPostUrl(postUrl)) {
    externalLink = postUrl;
  }

  return {
    id: fullId,
    parsedId: postId,
    url: permalink ? `${OUTPUT_REDDIT_ORIGIN}${permalink}` : null,
    username: post.author || null,
    userId: post.author_fullname || null,
    title: post.title || null,
    communityName: post.subreddit_name_prefixed || null,
    parsedCommunityName: post.subreddit || null,
    body: body,
    html: html,
    link: externalLink,
    numberOfComments: post.num_comments || 0,
    flair: post.link_flair_text || null,
    upVotes: post.score || 0,
    upVoteRatio: post.upvote_ratio || 0,
    isVideo: post.is_video || false,
    isAd: post.promoted || false,
    over18: post.over_18 || false,
    thumbnailUrl: post.thumbnail || null,
    imageUrls: extractImages(post),
    createdAt: post.created_utc
      ? new Date(post.created_utc * 1000).toISOString()
      : null,
    scrapedAt: new Date().toISOString(),
    dataType: "post",
  };
}

// Run the crawler
await crawler.run();

// Push any remaining posts without comments
for (const [postId, post] of postsMap.entries()) {
  if (canPushMoreItems()) {
    await Actor.pushData(post);
    totalItemsPushed++;
    if (debugMode) {
      console.log(`Pushed remaining post without comments: ${post.title}`);
    }
  }
}

// Log final statistics
// Pretty / Human-Readable Final Statistics Log
console.log("\n=====================================================");
console.log("           🌐 Reddit Scraping Summary Report");
console.log("=====================================================\n");

// console.log("📊 **Scraping Overview**");
// console.log("---------------------------------------------");
// console.log(`• Total Items Scraped   : ${totalItemsPushed}`);
// console.log(`• Posts Scraped         : ${totalPostsScraped}`);
// console.log(`• Comments Scraped      : ${totalCommentsScraped}`);
// console.log(`• Communities Scraped   : ${totalCommunitiesScraped}`);

console.log("⚙️ **Configuration Used**");
console.log("---------------------------------------------");
console.log(`• Max Post Count        : ${maxPostCount}`);
console.log(`• Max Comments Per Post : ${maxComments}`);
console.log(`• Sort Mode             : ${sort}`);
console.log(`• Time Range            : ${time}`);
console.log(`• Include NSFW          : ${includeNSFW}`);
console.log(`• max Post Age Days      : ${maxPostAgeDays}\n`);

console.log("✅ Scraping Completed Successfully!");
console.log("=====================================================\n");


await Actor.exit();
