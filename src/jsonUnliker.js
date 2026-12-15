import fs from 'node:fs';
import path from 'node:path';
import {
  DATA_DIR,
  ROOT_DIR,
  randomBetween,
  sleep,
  sleepWithCountdown,
  writeJsonAtomic,
} from './config.js';
import { logger } from './logger.js';
import {
  INSTAGRAM_URL,
  ensureAuthenticated,
  getInstagramCookies,
  launchBrowser,
} from './browser.js';
import { loadLikedPostsFromPath } from './shortcode.js';
import {
  getTodayCount,
  loadStats,
  msUntilNextDay,
  recordRateLimit,
  recordUnlikes,
} from './stats.js';
import { createPeriodicReporter } from './notifier.js';

const PROGRESS_PATH = path.join(DATA_DIR, 'json_progress.json');
const IG_WEB_APP_ID = '936619743392459';

function loadProgress() {
  if (!fs.existsSync(PROGRESS_PATH)) {
    return { completed: {}, failed: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(PROGRESS_PATH, 'utf8'));
    return {
      completed: parsed.completed && typeof parsed.completed === 'object' ? parsed.completed : {},
      failed: parsed.failed && typeof parsed.failed === 'object' ? parsed.failed : {},
    };
  } catch {
    return { completed: {}, failed: {} };
  }
}

function saveProgress(progress) {
  writeJsonAtomic(PROGRESS_PATH, progress);
}

/**
 * Calls Instagram's internal Web API unlike endpoint from within the authenticated browser context.
 */
async function unlikeMediaViaBrowser(page, mediaId, csrfToken) {
  return page.evaluate(
    async ({ id, csrf, appId }) => {
      try {
        const res = await fetch(`https://www.instagram.com/api/v1/web/likes/${id}/unlike/`, {
          method: 'POST',
          credentials: 'include',
          headers: {
            'x-csrftoken': csrf,
            'x-ig-app-id': appId,
            'x-requested-with': 'XMLHttpRequest',
            'content-type': 'application/x-www-form-urlencoded',
          },
        });
        const text = await res.text();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          // Non-JSON response
        }
        return { ok: res.ok, status: res.status, json, text: text.slice(0, 300) };
      } catch (err) {
        return { ok: false, status: 0, json: null, text: String(err) };
      }
    },
    { id: mediaId, csrf: csrfToken, appId: IG_WEB_APP_ID }
  );
}

/**
 * Main Mode 2 runner: reads liked_posts.json (without mutating it!) and unlikes via browser session.
 */
export async function runJsonUnliker(config, signal, customInputPath = null) {
  const rawInput = customInputPath || config.jsonMode.inputPath || 'liked_posts.json';
  const resolvedInput = path.isAbsolute(rawInput) ? rawInput : path.resolve(ROOT_DIR, rawInput);

  let loaded;
  try {
    loaded = loadLikedPostsFromPath(resolvedInput);
  } catch (err) {
    logger.error(err.message);
    logger.info(
      'Place your "liked_posts.json" file (or extracted Instagram export folder) in the project directory and try again.'
    );
    return;
  }

  const progress = loadProgress();
  const pending = loaded.posts.filter((p) => !progress.completed[p.shortcode]);
  const alreadyDone = loaded.posts.length - pending.length;

  logger.info(`Files loaded: ${loaded.files.length} | Total in JSON: ${loaded.posts.length} | Already processed: ${alreadyDone} | Remaining: ${pending.length}`);

  if (pending.length === 0) {
    logger.success('🎉 All posts in liked_posts.json have already been processed!');
    return;
  }

  const stats = loadStats();
  const { context, page } = await launchBrowser(config);

  let consecutiveRateLimits = 0;
  let rateLimitsSession = 0;
  let processedSinceBreak = 0;
  let sessionUnliked = 0;
  let sessionSkipped = 0;
  let currentStatus = 'Running normally';
  let finishedCleanly = false;
  const startedAt = Date.now();

  const reporter = createPeriodicReporter(config, () => ({
    mode: 'json',
    status: currentStatus,
    sessionUnliked,
    todayUnliked: getTodayCount(stats),
    totalUnliked: stats.totalUnliked,
    rateLimitsSession,
    startedAt,
    lastError: stats.lastError,
  }));

  try {
    const ok = await ensureAuthenticated(context, page, INSTAGRAM_URL, signal);
    if (!ok || signal?.aborted) return;

    let cookies = await getInstagramCookies(context);
    if (!cookies.csrftoken) {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await sleep(2000, signal);
      cookies = await getInstagramCookies(context);
    }

    const postsPerBreak = Math.max(25, (config.safety.periodicBreak.everyBatches || 10) * 10);

    for (let i = 0; i < pending.length && !signal?.aborted; i++) {
      const post = pending[i];

      // 1. Daily limit check
      const dailyLimit = config.safety.dailyLimit;
      const todayCount = getTodayCount(stats);
      if (dailyLimit > 0 && todayCount >= dailyLimit) {
        logger.warn(`Daily safety limit reached (${todayCount}/${dailyLimit} today).`);
        if (config.safety.waitUntilNextDayOnLimit) {
          const waitMs = msUntilNextDay();
          await sleepWithCountdown(waitMs, 'Waiting until next day (daily limit)', signal);
          if (signal?.aborted) break;
          await page.goto(INSTAGRAM_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
          cookies = await getInstagramCookies(context);
        } else {
          break;
        }
      }

      // 2. Attempt unlike with retries
      let done = false;
      for (let attempt = 1; attempt <= config.jsonMode.maxRetries && !signal?.aborted; attempt++) {
        const result = await unlikeMediaViaBrowser(page, post.mediaId, cookies.csrftoken || '');

        // Success
        if (result.ok && (!result.json || result.json.status === 'ok')) {
          consecutiveRateLimits = 0;
          currentStatus = 'Running normally';
          sessionUnliked += 1;
          processedSinceBreak += 1;
          progress.completed[post.shortcode] = 'unliked';
          delete progress.failed[post.shortcode];
          saveProgress(progress);
          recordUnlikes(stats, 1, 'json');

          const newToday = getTodayCount(stats);
          const remaining = pending.length - (i + 1);
          logger.success(
            `[${i + 1}/${pending.length}] Unliked ${post.shortcode} (${post.author || 'post'}) | Remaining: ${remaining} | Today: ${newToday}${dailyLimit > 0 ? `/${dailyLimit}` : ''}`
          );
          done = true;
          break;
        }

        // Deleted or unavailable post -> skip permanently
        if (result.status === 404 || /media not found|sorry, this media has been deleted/i.test(result.text)) {
          sessionSkipped += 1;
          progress.completed[post.shortcode] = 'not_found';
          saveProgress(progress);
          logger.info(`[${i + 1}/${pending.length}] Post ${post.shortcode} no longer exists (404) — skipped.`);
          done = true;
          break;
        }

        // Auth / checkpoint required
        if (
          result.status === 401 ||
          /login_required|checkpoint_required|challenge_required/i.test(result.text)
        ) {
          currentStatus = 'Waiting for verification in browser';
          logger.warn('Session expired or Instagram requested verification. Please resolve it in the open browser window...');
          if (config.notifications?.notifyOnChallenge) {
            await reporter.sendEvent('Action Required: Browser Verification', currentStatus);
          }
          await ensureAuthenticated(context, page, INSTAGRAM_URL, signal);
          currentStatus = 'Running normally';
          cookies = await getInstagramCookies(context);
          continue;
        }

        // Rate limit / feedback_required
        const isRateLimit =
          result.status === 429 ||
          /feedback_required|rate_limit|please wait a few minutes|spam|try again later/i.test(result.text);

        if (isRateLimit) {
          consecutiveRateLimits += 1;
          rateLimitsSession += 1;
          currentStatus = `In safety cooldown (#${consecutiveRateLimits})`;
          const reason = `JSON mode rate-limit (HTTP ${result.status})`;
          recordRateLimit(stats, reason);

          const rl = config.safety.rateLimitCooldown;
          const baseMin = Math.min(
            rl.maxMinutes,
            rl.initialMinutes * Math.pow(rl.multiplier, consecutiveRateLimits - 1)
          );
          const totalMs = Math.round((baseMin + randomBetween(0, 3)) * 60 * 1000);
          logger.warn(`${reason}. Automatic cooldown #${consecutiveRateLimits} for ${(totalMs / 60000).toFixed(1)} min...`);
          await sleepWithCountdown(totalMs, `JSON mode cooldown (#${consecutiveRateLimits})`, signal);
          if (signal?.aborted) break;
          await page.goto(INSTAGRAM_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
          cookies = await getInstagramCookies(context);
          continue;
        }

        // Generic transient error
        logger.warn(
          `Failed to unlike ${post.shortcode} (attempt ${attempt}/${config.jsonMode.maxRetries}, HTTP ${result.status}): ${result.text.slice(0, 120)}`
        );
        if (attempt < config.jsonMode.maxRetries) {
          await sleepWithCountdown(config.jsonMode.retryDelaySec * 1000, 'Waiting before retry', signal);
        } else {
          progress.failed[post.shortcode] = `HTTP ${result.status}: ${result.text.slice(0, 100)}`;
          saveProgress(progress);
        }
      }

      if (signal?.aborted) break;

      // 3. Delays & periodic break
      if (done && processedSinceBreak >= postsPerBreak) {
        processedSinceBreak = 0;
        const pb = config.safety.periodicBreak;
        const breakMin = randomBetween(pb.minMinutes, pb.maxMinutes);
        logger.info(`Periodic break (${breakMin.toFixed(1)} min)...`);
        await sleepWithCountdown(Math.round(breakMin * 60 * 1000), 'Periodic break', signal);
      } else if (done && i < pending.length - 1) {
        const delaySec = randomBetween(config.jsonMode.delaySec.min, config.jsonMode.delaySec.max);
        await sleepWithCountdown(Math.round(delaySec * 1000), 'Waiting for next post', signal);
      }
    }

    if (!signal?.aborted) {
      finishedCleanly = true;
      currentStatus = 'Completed (JSON finished)';
    }
  } finally {
    if (finishedCleanly && config.notifications?.notifyOnComplete) {
      await reporter.sendEvent('🎉 Cleanup Completed!', currentStatus);
    }
    reporter.stop();
    logger.info(
      `JSON mode finished. Unliked this session: ${sessionUnliked} | Skipped (404): ${sessionSkipped} | All-time total: ${stats.totalUnliked}.`
    );
    await context.close().catch(() => {});
  }
}
