import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { ROOT_DIR, ensureDir, sleep } from './config.js';
import { logger } from './logger.js';

export const INSTAGRAM_URL = 'https://www.instagram.com/';
export const LIKES_ACTIVITY_URL = 'https://www.instagram.com/your_activity/interactions/likes/';

/**
 * Launches a persistent browser context reusing Chrome or Edge installed on the system.
 */
export async function launchBrowser(config) {
  const profileDir = path.resolve(ROOT_DIR, config.browser.profileDir || 'browser_profile');
  ensureDir(profileDir);

  const commonOptions = {
    headless: Boolean(config.browser.headless),
    viewport: null,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--start-maximized',
    ],
  };

  const attempts = [];
  if (config.browser.executablePath && fs.existsSync(config.browser.executablePath)) {
    attempts.push({ label: `Custom (${config.browser.executablePath})`, opts: { ...commonOptions, executablePath: config.browser.executablePath } });
  } else if (config.browser.channel && config.browser.channel !== 'auto') {
    attempts.push({ label: config.browser.channel, opts: { ...commonOptions, channel: config.browser.channel } });
  } else {
    attempts.push({ label: 'Google Chrome', opts: { ...commonOptions, channel: 'chrome' } });
    attempts.push({ label: 'Microsoft Edge', opts: { ...commonOptions, channel: 'msedge' } });
    attempts.push({ label: 'Default Chromium', opts: { ...commonOptions } });
  }

  let lastError = null;
  for (const attempt of attempts) {
    try {
      logger.info(`Launching browser (${attempt.label}) with profile at ${profileDir}...`);
      const context = await chromium.launchPersistentContext(profileDir, attempt.opts);
      const page = context.pages()[0] || (await context.newPage());
      logger.success(`Browser launched (${attempt.label}).`);
      return { context, page };
    } catch (err) {
      lastError = err;
      logger.warn(`Could not launch via ${attempt.label}: ${err.message.split('\n')[0]}`);
    }
  }

  throw new Error(
    `Failed to launch browser. Make sure Google Chrome or Microsoft Edge is installed (and no other instance is locking the profile).\nDetails: ${lastError?.message}`
  );
}

/**
 * Checks whether the current browser context has a valid Instagram session cookie.
 */
export async function getInstagramCookies(context) {
  const cookies = await context.cookies('https://www.instagram.com');
  const map = {};
  for (const c of cookies) {
    map[c.name] = c.value;
  }
  return map;
}

export async function isLoggedIn(context, page) {
  const cookies = await getInstagramCookies(context);
  if (!cookies.sessionid) return false;
  const url = page.url();
  if (/\/accounts\/login|\/challenge|\/consent|\/accounts\/onetap/i.test(url)) {
    return false;
  }
  return true;
}

/**
 * Dismisses common Instagram post-login modals ("Save login info?", "Turn on notifications", Cookies).
 */
export async function dismissCommonModals(page) {
  const buttonPatterns = [
    /^not now$/i,
    /^agora não$/i,
    /^ahora no$/i,
    /^allow all cookies$/i,
    /^permitir todos os cookies$/i,
    /^permitir todas las cookies$/i,
    /^accept$/i,
    /^aceitar$/i,
  ];

  for (const pattern of buttonPatterns) {
    try {
      const btn = page.locator('button, div[role="button"]').filter({ hasText: pattern }).first();
      if (await btn.isVisible({ timeout: 400 })) {
        await btn.click({ timeout: 1000 });
        await sleep(500);
      }
    } catch {
      // Ignore modal dismiss failures
    }
  }
}

/**
 * Navigates to targetUrl and waits for the user to log in manually (including 2FA/checkpoints) if needed.
 */
export async function ensureAuthenticated(context, page, targetUrl = LIKES_ACTIVITY_URL, signal) {
  logger.info(`Navigating to ${targetUrl}...`);
  await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await sleep(2500, signal);
  await dismissCommonModals(page);

  if (await isLoggedIn(context, page)) {
    const cookies = await getInstagramCookies(context);
    logger.success(`Authenticated session detected (user_id: ${cookies.ds_user_id || 'active'}).`);
    if (!page.url().includes('/your_activity/interactions/likes') && targetUrl === LIKES_ACTIVITY_URL) {
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      await sleep(2000, signal);
    }
    return true;
  }

  logger.warn('You are not logged in yet (or Instagram requested 2FA / security verification).');
  logger.warn('👉 Please log in normally in the open browser window. The script will detect it and continue automatically!');

  while (!signal?.aborted) {
    await sleep(2500, signal);
    try {
      await dismissCommonModals(page);
      const cookies = await getInstagramCookies(context);
      const url = page.url();
      const onAuthPage = /\/accounts\/login|\/challenge|\/two_factor/i.test(url);

      if (cookies.sessionid && !onAuthPage) {
        logger.success('Login detected! Session saved to local browser profile.');
        if (!url.includes('/your_activity/interactions/likes') && targetUrl === LIKES_ACTIVITY_URL) {
          await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
          await sleep(2500, signal);
        }
        return true;
      }
    } catch {
      // Page might be navigating
    }
  }

  return false;
}
