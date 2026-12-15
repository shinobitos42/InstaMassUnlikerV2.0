import { randomBetween, sleep, sleepWithCountdown } from './config.js';
import { logger } from './logger.js';
import {
  LIKES_ACTIVITY_URL,
  dismissCommonModals,
  ensureAuthenticated,
  launchBrowser,
} from './browser.js';
import {
  getTodayCount,
  loadStats,
  msUntilNextDay,
  recordRateLimit,
  recordUnlikes,
} from './stats.js';
import { createPeriodicReporter } from './notifier.js';

const RATE_LIMIT_TEXT_PATTERNS = [
  /algo deu errado/i,
  /something went wrong/i,
  /tente novamente mais tarde/i,
  /try again later/i,
  /restringimos determinadas atividades/i,
  /we restrict certain activity/i,
  /aguarde alguns minutos/i,
  /please wait a few minutes/i,
  /ação bloqueada/i,
  /action blocked/i,
  /não foi possível descurtir/i,
  /couldn'?t unlike/i,
  /limite.*atingido/i,
];

const EMPTY_LIST_TEXT_PATTERNS = [
  /você não curtiu nada/i,
  /you haven'?t liked anything/i,
  /nenhuma curtida/i,
  /no results found/i,
  /nenhum resultado encontrado/i,
];

/**
 * Finds the first visible element matching one of the text regexes (works across HTML & Bloks tags).
 */
async function findVisibleByText(page, regexes, rootSelector = null) {
  const scope = rootSelector ? page.locator(rootSelector) : page;

  // Primary: Playwright getByText matches any tag (span, div, button, bk.components.TextSpan, etc.)
  for (const rx of regexes) {
    const loc = scope.getByText(rx);
    const count = await loc.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const el = loc.nth(i);
      try {
        if (!(await el.isVisible())) continue;
        const text = (await el.innerText()).trim();
        if (text && rx.test(text)) {
          return { locator: el, text };
        }
      } catch {
        // Element detached while scanning
      }
    }
  }

  // Fallback: explicit clickable elements
  const selector = 'button, [role="button"], [data-bloks-name*="Text"]';
  const candidates = scope.locator(selector);
  const count = await candidates.count().catch(() => 0);

  for (let i = 0; i < count; i++) {
    const el = candidates.nth(i);
    try {
      if (!(await el.isVisible())) continue;
      const text = (await el.innerText()).trim();
      if (!text) continue;
      if (regexes.some((rx) => rx.test(text))) {
        return { locator: el, text };
      }
    } catch {
      // Element detached while scanning
    }
  }
  return null;
}

/**
 * Reads the current selected count from the bottom bar ("Descurtir (12)", "Unlike (12)", "12 selecionados").
 */
async function getSelectedCount(page) {
  return page.evaluate(() => {
    const bodyText = document.body?.innerText || '';
    const patterns = [
      /(?:descurtir|remover curtidas?|unlike|ya no me gusta)\s*\((\d+)\)/i,
      /\b(\d+)\s+(?:itens?\s+|publica[çc][õo]es?\s+)?selecionad[oa]s?\b/i,
      /\b(\d+)\s+(?:items?\s+|posts?\s+)?selected\b/i,
    ];
    for (const rx of patterns) {
      const m = bodyText.match(rx);
      if (m && m[1]) {
        return parseInt(m[1], 10);
      }
    }
    return 0;
  }).catch(() => 0);
}

/**
 * Checks visible dialogs/alerts/toasts for Instagram rate-limit or error messages.
 */
async function detectDomError(page) {
  try {
    const dialogTexts = await page.evaluate(() => {
      const texts = [];
      const nodes = document.querySelectorAll(
        'div[role="dialog"], div[role="alertdialog"], div[role="alert"], div[data-bloks-name="bk.components.Text"], span[data-bloks-name="bk.components.Text"]'
      );
      for (const el of nodes) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const txt = (el.textContent || '').trim();
        if (txt && txt.length < 300) texts.push(txt);
      }
      return texts;
    });

    for (const txt of dialogTexts) {
      if (RATE_LIMIT_TEXT_PATTERNS.some((rx) => rx.test(txt))) {
        return txt;
      }
    }
  } catch {
    // Ignore evaluation errors during navigation
  }
  return null;
}

/**
 * Checks if the page explicitly indicates there are no more liked posts.
 */
async function isExplicitlyEmpty(page) {
  try {
    const bodyText = await page.evaluate(() => (document.body?.innerText || '').slice(0, 4000));
    return EMPTY_LIST_TEXT_PATTERNS.some((rx) => rx.test(bodyText));
  } catch {
    return false;
  }
}

/**
 * Dismisses error/info dialogs ("OK", "Fechar", "Dismiss").
 */
async function dismissErrorDialogs(page) {
  const btn = await findVisibleByText(
    page,
    [/^ok$/i, /^fechar$/i, /^close$/i, /^dismiss$/i, /^dispensar$/i],
    'div[role="dialog"], div[role="alertdialog"]'
  );
  if (btn) {
    await btn.locator.click({ timeout: 3000 }).catch(() => {});
    await sleep(600);
  }
}

/**
 * Clicks a locator normally, falling back to force-click if a Bloks wrapper intercepts pointer events.
 */
async function safeClick(locator, timeoutMs = 4000) {
  try {
    await locator.click({ timeout: timeoutMs });
  } catch {
    await locator.click({ force: true, timeout: 2500 });
  }
}

/**
 * Closes any stray open modal/dialog via Escape or close buttons so it cannot block underlying controls.
 */
async function closeStrayDialogs(page) {
  const hasDialog = await page.locator('div[role="dialog"], div[role="alertdialog"]').first().isVisible().catch(() => false);
  if (hasDialog) {
    await dismissErrorDialogs(page);
    await page.keyboard.press('Escape').catch(() => {});
    await sleep(600);
  }
}

/**
 * Attempts to sort likes by "Mais antigas para mais recentes" / "Oldest to newest".
 */
async function trySortOldestFirst(page, signal) {
  let openedDialog = false;
  try {
    const sortBtn = await findVisibleByText(page, [
      /^classificar e filtrar$/i,
      /^sort\s*&\s*filter$/i,
      /^ordenar e filtrar$/i,
    ]);
    if (!sortBtn) {
      return false;
    }

    await safeClick(sortBtn.locator, 4000);
    openedDialog = true;
    await sleep(1200, signal);

    // Search inside modal first so we never match background text
    const dialogScope = (await page.locator('div[role="dialog"]').first().isVisible().catch(() => false))
      ? 'div[role="dialog"]'
      : null;

    // Must start with "Mais antigas" / "Oldest" so it never matches "Mais recentes para mais antigas"
    const oldestOption = await findVisibleByText(
      page,
      [
        /^mais antig[oa]s/i,
        /^da mais antiga/i,
        /^oldest to newest/i,
        /^de m[áa]s antigu/i,
      ],
      dialogScope
    );
    if (!oldestOption) {
      await page.keyboard.press('Escape').catch(() => {});
      await closeStrayDialogs(page);
      return false;
    }

    await safeClick(oldestOption.locator, 4000);
    await sleep(800, signal);

    const applyBtn = await findVisibleByText(
      page,
      [/^aplicar$/i, /^apply$/i, /^concluir$/i, /^done$/i],
      dialogScope
    );
    if (applyBtn) {
      await safeClick(applyBtn.locator, 4000);
      await sleep(2500, signal);
      await closeStrayDialogs(page);
      logger.success(`Sorting applied: ${oldestOption.text}`);
      return true;
    }

    await page.keyboard.press('Escape').catch(() => {});
    await closeStrayDialogs(page);
  } catch (err) {
    logger.warn(`Could not apply automatic sorting (continuing normally): ${err.message.split('\n')[0]}`);
    if (openedDialog) {
      await page.keyboard.press('Escape').catch(() => {});
      await closeStrayDialogs(page);
    }
  }
  return false;
}

/**
 * Ensures the page is in multi-select mode ("Selecionar" -> "Cancelar"), polling briefly for Bloks hydration.
 */
async function ensureSelectMode(page, signal, timeoutMs = 8_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs && !signal?.aborted) {
    await closeStrayDialogs(page);

    // Check if already in Select mode
    const cancelBtn = await findVisibleByText(page, [/^cancelar$/i, /^cancel$/i]);
    if (cancelBtn) {
      return true;
    }

    const selectBtn = await findVisibleByText(page, [
      /^selecionar$/i,
      /^select$/i,
      /^seleccionar$/i,
      /^escolher$/i,
    ]);
    if (selectBtn) {
      try {
        await safeClick(selectBtn.locator, 4000);
        await sleep(1400, signal);
        const nowInSelect = await findVisibleByText(page, [/^cancelar$/i, /^cancel$/i]);
        if (nowInSelect) {
          return true;
        }
        // Fallback DOM click on closest clickable ancestor if Bloks ignored synthetic mouse click
        await selectBtn.locator.evaluate((el) => {
          (el.closest('button, [role="button"], div[tabindex]') || el).click();
        }).catch(() => {});
        await sleep(1200, signal);
        const afterDomClick = await findVisibleByText(page, [/^cancelar$/i, /^cancel$/i]);
        if (afterDomClick) {
          return true;
        }
      } catch (err) {
        logger.warn(`Attempt to click "Select" failed: ${err.message.split('\n')[0]}`);
        await page.keyboard.press('Escape').catch(() => {});
        await closeStrayDialogs(page);
      }
    }

    if (await isExplicitlyEmpty(page)) {
      return false;
    }
    await sleep(600, signal);
  }

  // Diagnostic log to help identify unexpected labels if Instagram changes UI copy
  const visibleLabels = await page.evaluate(() => {
    const root = document.querySelector('main') || document.body;
    const seen = new Set();
    const out = [];
    for (const el of root.querySelectorAll('button, [role="button"], [data-bloks-name*="Text"], span')) {
      if (el.children.length > 0) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const txt = (el.textContent || '').trim();
      if (txt && txt.length <= 40 && !seen.has(txt)) {
        seen.add(txt);
        out.push(txt);
        if (out.length >= 20) break;
      }
    }
    return out;
  }).catch(() => []);
  if (visibleLabels.length > 0) {
    logger.info(`[Diagnostics] Visible labels on screen: ${visibleLabels.join(' | ')}`);
  }
  return false;
}

/**
 * Waits for Instagram's Bloks likes grid or Select control to finish loading.
 */
async function waitForGridReady(page, signal, timeoutMs = 15_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs && !signal?.aborted) {
    const hasCollectionItems = await page.evaluate(() => {
      const cols = Array.from(document.querySelectorAll('div[data-bloks-name="bk.components.Collection"]'));
      for (const col of cols) {
        const largeImgs = Array.from(col.querySelectorAll('img')).filter((img) => {
          const r = img.getBoundingClientRect();
          return r.width >= 70 && r.height >= 70;
        });
        if (largeImgs.length >= 1) return true;
      }
      const root = document.querySelector('main') || document.body;
      const largeImgs = Array.from(root.querySelectorAll('img')).filter((img) => {
        const r = img.getBoundingClientRect();
        return r.width >= 80 && r.height >= 80;
      });
      return largeImgs.length >= 1;
    }).catch(() => false);

    if (hasCollectionItems) return true;
    if (await isExplicitlyEmpty(page)) return false;
    await sleep(700, signal);
  }
  return false;
}

/**
 * Selects up to `targetCount` items using self-healing multi-strategy selection
 * verified live against the bottom bar counter ("Descurtir (N)" / "N selecionados").
 */
async function selectBatchItems(page, targetCount, clickDelayMs, signal) {
  // Helper expression serialized into evaluate calls to pick the REAL likes grid
  // (ignoring top tab/filter bk.components.Collection bars that contain 0 post thumbnails).
  const findNextByStrategy = (strategyName) =>
    page.evaluate((name) => {
      function findBestGridRoot() {
        const cols = Array.from(document.querySelectorAll('div[data-bloks-name="bk.components.Collection"]'));
        let best = null;
        let bestScore = 0;
        for (const col of cols) {
          const rect = col.getBoundingClientRect();
          if (rect.width < 150 || rect.height < 80) continue;
          const largeImgs = Array.from(col.querySelectorAll('img')).filter((img) => {
            const r = img.getBoundingClientRect();
            return r.width >= 70 && r.height >= 70;
          }).length;
          const score = largeImgs * 10;
          if (score > bestScore) {
            bestScore = score;
            best = col;
          }
        }
        return best || document.querySelector('main') || document.body;
      }

      const root = findBestGridRoot();
      if (!root) return null;

      if (name === 'bloks-icon-unchecked') {
        const icons = Array.from(root.querySelectorAll('div[data-bloks-name="ig.components.Icon"]'));
        for (const el of icons) {
          if (el.getAttribute('data-imu-clicked') === '1') continue;
          const rect = el.getBoundingClientRect();
          if (rect.width < 12 || rect.height < 12 || rect.width > 60 || rect.height > 60) continue;
          const style = window.getComputedStyle(el);
          const mask = (style.maskImage || style.webkitMaskImage || style.backgroundImage || '').toLowerCase();
          if (mask.includes('check') && !mask.includes('outline')) continue;
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          const fresh = el.getBoundingClientRect();
          if (fresh.width === 0 || fresh.height === 0) continue;
          el.setAttribute('data-imu-clicked', '1');
          return { x: fresh.left + fresh.width / 2, y: fresh.top + fresh.height / 2 };
        }
        return null;
      }

      if (name === 'aria-checkbox') {
        const boxes = Array.from(
          root.querySelectorAll('[role="checkbox"], [aria-label*="checkbox" i], [aria-label*="selecionar" i], [aria-label*="toggle" i]')
        );
        for (const el of boxes) {
          if (el.getAttribute('data-imu-clicked') === '1') continue;
          if (el.getAttribute('aria-checked') === 'true') continue;
          const rect = el.getBoundingClientRect();
          if (rect.width < 10 || rect.height < 10) continue;
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          const fresh = el.getBoundingClientRect();
          el.setAttribute('data-imu-clicked', '1');
          return { x: fresh.left + fresh.width / 2, y: fresh.top + fresh.height / 2 };
        }
        return null;
      }

      if (name === 'grid-thumbnail-center' || name === 'grid-thumbnail-corner') {
        const imgs = Array.from(root.querySelectorAll('img')).filter((img) => {
          const r = img.getBoundingClientRect();
          return r.width >= 70 && r.height >= 70;
        });
        for (const img of imgs) {
          if (img.getAttribute('data-imu-clicked') === '1') continue;
          img.scrollIntoView({ block: 'center', behavior: 'instant' });
          const fresh = img.getBoundingClientRect();
          if (fresh.width < 70 || fresh.height < 70) continue;
          img.setAttribute('data-imu-clicked', '1');
          if (name === 'grid-thumbnail-corner') {
            return { x: fresh.right - 20, y: fresh.bottom - 20 };
          }
          return { x: fresh.left + fresh.width / 2, y: fresh.top + fresh.height / 2 };
        }
        return null;
      }

      return null;
    }, strategyName);

  const strategyNames = [
    'bloks-icon-unchecked',
    'aria-checkbox',
    'grid-thumbnail-center',
    'grid-thumbnail-corner',
  ];

  // Clear previous batch click markers
  await page.evaluate(() => {
    document.querySelectorAll('[data-imu-clicked]').forEach((el) => el.removeAttribute('data-imu-clicked'));
  }).catch(() => {});

  let selected = await getSelectedCount(page);
  let activeStrategy = null;

  // Probe strategies until one actually increments the live selected counter
  for (const name of strategyNames) {
    if (signal?.aborted) return selected;
    const pt = await findNextByStrategy(name).catch(() => null);
    if (!pt) continue;

    await page.mouse.click(pt.x, pt.y);
    await sleep(Math.max(500, randomBetween(clickDelayMs.min, clickDelayMs.max)), signal);
    const after = await getSelectedCount(page);
    if (after > selected) {
      selected = after;
      activeStrategy = name;
      logger.info(`Active selection strategy: ${name}`);
      break;
    }
  }

  if (!activeStrategy) {
    const diag = await page.evaluate(() => {
      const cols = Array.from(document.querySelectorAll('div[data-bloks-name="bk.components.Collection"]'));
      const largeImgs = Array.from(document.querySelectorAll('img')).filter((img) => {
        const r = img.getBoundingClientRect();
        return r.width >= 70 && r.height >= 70;
      });
      const icons = document.querySelectorAll('div[data-bloks-name="ig.components.Icon"]');
      const checkboxes = document.querySelectorAll('[role="checkbox"], [aria-label*="checkbox" i]');
      const tailText = (document.body?.innerText || '').slice(-220).replace(/\s+/g, ' ').trim();
      return {
        collections: cols.length,
        largeImgs: largeImgs.length,
        icons: icons.length,
        checkboxes: checkboxes.length,
        tailText,
      };
    }).catch(() => null);
    if (diag) {
      logger.info(
        `[Selection diagnostics] collections=${diag.collections} imgs=${diag.largeImgs} icons=${diag.icons} checkboxes=${diag.checkboxes} | footer="${diag.tailText}"`
      );
    }
    return selected;
  }

  let consecutiveMisses = 0;
  while (selected < targetCount && !signal?.aborted) {
    let pt = await findNextByStrategy(activeStrategy).catch(() => null);
    if (!pt) {
      // Scroll nearest scrollable grid container AND window to lazy-load more items (needed for batches up to 100)
      for (let scrollTry = 0; scrollTry < 2 && !pt && !signal?.aborted; scrollTry++) {
        await page.evaluate(() => {
          const cols = Array.from(document.querySelectorAll('div[data-bloks-name="bk.components.Collection"]'));
          let best = null;
          let bestImgs = 0;
          for (const col of cols) {
            const cnt = col.querySelectorAll('img').length;
            if (cnt > bestImgs) {
              bestImgs = cnt;
              best = col;
            }
          }
          // Walk up from best grid to scroll any scrollable container
          let el = best;
          let scrolledContainer = false;
          while (el && el !== document.body) {
            const st = window.getComputedStyle(el);
            if ((st.overflowY === 'auto' || st.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 20) {
              el.scrollBy(0, 800);
              scrolledContainer = true;
              break;
            }
            el = el.parentElement;
          }
          if (!scrolledContainer) {
            window.scrollBy(0, 800);
          }
        }).catch(() => {});
        await sleep(1500, signal);
        pt = await findNextByStrategy(activeStrategy).catch(() => null);
      }
      if (!pt) break;
    }

    await page.mouse.click(pt.x, pt.y);
    await sleep(randomBetween(clickDelayMs.min, clickDelayMs.max), signal);

    const after = await getSelectedCount(page);
    if (after > selected) {
      selected = after;
      consecutiveMisses = 0;
    } else if (after < selected) {
      selected = after;
      consecutiveMisses += 1;
    } else {
      consecutiveMisses += 1;
    }

    if (consecutiveMisses >= 4) {
      break;
    }
  }

  return selected;
}

/**
 * Clicks the bottom bar Unlike button and confirms the popup modal.
 */
async function clickUnlikeAndConfirm(page, signal) {
  // 1. Click bottom bar "Descurtir (N)" / "Unlike (N)"
  const bottomBtn = await findVisibleByText(page, [
    /^(?:descurtir|remover curtidas?|unlike|ya no me gusta)\s*\(\d+\)$/i,
    /^(?:descurtir|remover curtidas?|unlike|ya no me gusta)$/i,
  ]);

  if (!bottomBtn) {
    throw new Error('"Unlike" button not found in bottom action bar.');
  }

  await safeClick(bottomBtn.locator, 5000);
  await sleep(1400, signal);

  // 2. Confirm inside modal dialog
  const confirmInDialog = await findVisibleByText(
    page,
    [/^(?:descurtir|remover curtidas?|unlike|confirmar|confirm|ya no me gusta)$/i],
    'div[role="dialog"], div[role="alertdialog"]'
  );

  if (confirmInDialog) {
    await safeClick(confirmInDialog.locator, 5000);
    return true;
  }

  // Fallback: sometimes Bloks renders modal without role="dialog"; click last visible "Descurtir"/"Unlike" without "(N)"
  const fallbackClicked = await page.evaluate(() => {
    const candidates = Array.from(
      document.querySelectorAll('button, [role="button"], [data-bloks-name*="Text"], span')
    ).filter((el) => {
      if (el.children.length > 1) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return false;
      return /^(?:descurtir|remover curtidas?|unlike|confirmar|confirm)$/i.test((el.textContent || '').trim());
    });
    if (candidates.length === 0) return false;
    const target = candidates[candidates.length - 1];
    (target.closest('button, [role="button"]') || target).click();
    return true;
  });

  if (!fallbackClicked) {
    throw new Error('"Unlike" confirmation button not found in modal dialog.');
  }

  return true;
}

/**
 * Main Mode 1 runner: bulk unlikes posts on Instagram's official "Your Activity -> Likes" page.
 */
export async function runActivityUnliker(config, signal) {
  const stats = loadStats();
  const { context, page } = await launchBrowser(config);

  let networkAlert = null;
  let consecutiveRateLimits = 0;
  let rateLimitsSession = 0;
  let adaptiveExtraDelaySec = 0;
  let adaptiveBatchCap = config.activityMode.batchSize;
  let batchesSinceBreak = 0;
  let emptyAttempts = 0;
  let sessionUnliked = 0;
  let currentStatus = 'Starting';
  let finishedCleanly = false;
  const startedAt = Date.now();

  const reporter = createPeriodicReporter(config, () => ({
    mode: 'activity',
    status: currentStatus,
    sessionUnliked,
    todayUnliked: getTodayCount(stats),
    totalUnliked: stats.totalUnliked,
    rateLimitsSession,
    startedAt,
    lastError: stats.lastError,
  }));

  // Listen to Instagram backend responses for reliable rate-limit/checkpoint detection
  page.on('response', async (response) => {
    try {
      const url = response.url();
      if (!url.includes('instagram.com')) return;
      const status = response.status();
      if (status === 429) {
        networkAlert = { type: 'rate_limit', reason: 'HTTP 429 (Too Many Requests)' };
        return;
      }
      if (status >= 400 && /\/api\/v1\/|\/async\/wbloks\/|\/graphql/i.test(url)) {
        const text = await response.text().catch(() => '');
        if (/feedback_required|rate_limit|please wait a few minutes|spam|try again later/i.test(text)) {
          networkAlert = { type: 'rate_limit', reason: `Instagram rate-limit (HTTP ${status})` };
        } else if (/checkpoint_required|challenge_required/i.test(text)) {
          networkAlert = { type: 'challenge', reason: 'Instagram requested security verification (checkpoint)' };
        } else if (/login_required/i.test(text)) {
          networkAlert = { type: 'login_required', reason: 'Session expired (login_required)' };
        }
      }
    } catch {
      // Ignore response read errors
    }
  });

  async function handleRateLimit(reason) {
    consecutiveRateLimits += 1;
    rateLimitsSession += 1;
    currentStatus = `In safety cooldown (#${consecutiveRateLimits})`;
    // Adaptive exception: automatically increase interval between batches and soften batch size on rate-limits
    adaptiveExtraDelaySec = Math.min(60, adaptiveExtraDelaySec + 15);
    if (consecutiveRateLimits >= 2 && adaptiveBatchCap > 25) {
      adaptiveBatchCap = Math.max(25, Math.floor(adaptiveBatchCap / 2));
    }
    recordRateLimit(stats, reason);
    await dismissErrorDialogs(page);

    const rl = config.safety.rateLimitCooldown;
    const baseMin = Math.min(
      rl.maxMinutes,
      rl.initialMinutes * Math.pow(rl.multiplier, consecutiveRateLimits - 1)
    );
    const jitterMin = randomBetween(0, 3);
    const totalMs = Math.round((baseMin + jitterMin) * 60 * 1000);

    logger.warn(`Instagram rate-limit/error detected: ${reason}`);
    logger.warn(
      `Safety backoff #${consecutiveRateLimits}: pausing for ${(totalMs / 60000).toFixed(1)} min + adding +${adaptiveExtraDelaySec}s extra delay between batches (temp batch cap: ${adaptiveBatchCap}).`
    );

    await sleepWithCountdown(totalMs, `Automatic cooldown (#${consecutiveRateLimits})`, signal);
    networkAlert = null;

    if (!signal?.aborted) {
      logger.info('Reloading likes page after cooldown...');
      await page.goto(LIKES_ACTIVITY_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      await sleep(3000, signal);
      if (config.activityMode.sortOldestFirst) {
        await trySortOldestFirst(page, signal);
      }
    }
  }

  try {
    const ok = await ensureAuthenticated(context, page, LIKES_ACTIVITY_URL, signal);
    if (!ok || signal?.aborted) return;

    await waitForGridReady(page, signal);

    if (config.activityMode.sortOldestFirst) {
      await trySortOldestFirst(page, signal);
    }

    logger.info(
      `Starting bulk cleanup (batch: ${config.activityMode.batchSize}, daily limit: ${config.safety.dailyLimit || 'unlimited'}). Press Ctrl+C to stop safely.`
    );

    while (!signal?.aborted) {
      // 1. Enforce daily limit
      const dailyLimit = config.safety.dailyLimit;
      const todayCount = getTodayCount(stats);
      if (dailyLimit > 0 && todayCount >= dailyLimit) {
        logger.warn(`Daily safety limit reached (${todayCount}/${dailyLimit} today).`);
        if (config.safety.waitUntilNextDayOnLimit) {
          const waitMs = msUntilNextDay();
          logger.info(`Unattended mode active: waiting until next day (${(waitMs / 3600000).toFixed(1)}h) to resume automatically.`);
          await sleepWithCountdown(waitMs, 'Waiting until next day (daily limit)', signal);
          if (!signal?.aborted) {
            await page.goto(LIKES_ACTIVITY_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
            await sleep(3000, signal);
            if (config.activityMode.sortOldestFirst) {
              await trySortOldestFirst(page, signal);
            }
          }
          continue;
        } else {
          logger.info('Stopping for today per configuration.');
          break;
        }
      }

      // 2. Check session / challenge alerts
      if (networkAlert?.type === 'challenge' || networkAlert?.type === 'login_required' || /\/accounts\/login|\/challenge/i.test(page.url())) {
        const alertReason = networkAlert?.reason || 'Verification required in browser';
        currentStatus = `Waiting for verification: ${alertReason}`;
        logger.warn(`Attention: ${alertReason}.`);
        logger.warn('Please complete verification directly in the open browser window; the script will resume automatically.');
        if (config.notifications?.notifyOnChallenge) {
          await reporter.sendEvent('Action Required: Browser Verification', currentStatus);
        }
        networkAlert = null;
        await ensureAuthenticated(context, page, LIKES_ACTIVITY_URL, signal);
        currentStatus = 'Running normally';
        if (config.activityMode.sortOldestFirst) {
          await trySortOldestFirst(page, signal);
        }
        continue;
      }

      // 3. Check network/DOM rate limits before starting batch
      const preDomErr = await detectDomError(page);
      if (networkAlert?.type === 'rate_limit' || preDomErr) {
        await handleRateLimit(networkAlert?.reason || preDomErr);
        continue;
      }

      await dismissCommonModals(page);

      // 4. Wait for grid items
      const gridReady = await waitForGridReady(page, signal, 10_000);
      if (!gridReady) {
        if (await isExplicitlyEmpty(page)) {
          finishedCleanly = true;
          currentStatus = 'Completed (all likes removed)';
          logger.success('🎉 No liked posts remaining! Cleanup complete.');
          break;
        }
        emptyAttempts += 1;
        if (emptyAttempts > config.activityMode.emptyRetries) {
          finishedCleanly = true;
          currentStatus = 'Completed (empty list)';
          logger.success('🎉 List is empty after multiple reloads. Cleanup complete!');
          break;
        }
        logger.warn(`No items loaded (attempt ${emptyAttempts}/${config.activityMode.emptyRetries}). Reloading page...`);
        await page.goto(LIKES_ACTIVITY_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
        await sleep(3500, signal);
        if (config.activityMode.sortOldestFirst) {
          await trySortOldestFirst(page, signal);
        }
        continue;
      }

      // 5. Enter Select mode
      const inSelectMode = await ensureSelectMode(page, signal);
      if (!inSelectMode) {
        if (await isExplicitlyEmpty(page)) {
          finishedCleanly = true;
          currentStatus = 'Completed (all likes removed)';
          logger.success('🎉 No liked posts remaining! Cleanup complete.');
          break;
        }
        emptyAttempts += 1;
        if (emptyAttempts > config.activityMode.emptyRetries) {
          logger.warn('Could not locate the "Select" button. Please verify posts are visible on screen.');
          break;
        }
        logger.warn(`"Select" button not found (attempt ${emptyAttempts}/${config.activityMode.emptyRetries}). Reloading...`);
        await page.goto(LIKES_ACTIVITY_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
        await sleep(3500, signal);
        continue;
      }

      // 6. Select a batch of items
      const effectiveBatchSize = Math.min(config.activityMode.batchSize, adaptiveBatchCap);
      const remainingToday = dailyLimit > 0 ? Math.max(1, dailyLimit - todayCount) : effectiveBatchSize;
      const targetBatch = Math.min(effectiveBatchSize, remainingToday);

      logger.info(`Selecting batch of up to ${targetBatch} likes...`);
      const selectedCount = await selectBatchItems(
        page,
        targetBatch,
        config.activityMode.clickDelayMs,
        signal
      );

      if (signal?.aborted) break;

      if (selectedCount === 0) {
        emptyAttempts += 1;
        if (emptyAttempts > config.activityMode.emptyRetries) {
          logger.warn('Could not select new items after reloads. Stopping safely.');
          break;
        }
        logger.warn(`No items selected (attempt ${emptyAttempts}/${config.activityMode.emptyRetries}). Reloading page...`);
        await page.goto(LIKES_ACTIVITY_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
        await sleep(3500, signal);
        if (config.activityMode.sortOldestFirst) {
          await trySortOldestFirst(page, signal);
        }
        continue;
      }

      emptyAttempts = 0;
      networkAlert = null;

      // 7. Click Unlike + Confirm
      logger.info(`Unliking ${selectedCount} selected posts...`);
      try {
        await clickUnlikeAndConfirm(page, signal);
      } catch (err) {
        logger.warn(`Failed to click Unlike: ${err.message}`);
        await handleRateLimit(err.message);
        continue;
      }

      // 8. Wait dynamically for Instagram to finish processing the bulk unlike (large batches take longer)
      const settleStart = Date.now();
      const maxSettleMs = selectedCount >= 50 ? 20_000 : 12_000;
      await sleep(2500, signal);
      while (Date.now() - settleStart < maxSettleMs && !signal?.aborted) {
        if (networkAlert?.type === 'rate_limit') break;
        const domErrNow = await detectDomError(page);
        if (domErrNow) break;
        const stillInSelect = await findVisibleByText(page, [/^cancelar$/i, /^cancel$/i]);
        const selectedLeft = await getSelectedCount(page);
        if (!stillInSelect && selectedLeft === 0) {
          break;
        }
        await sleep(700, signal);
      }
      await sleep(1500, signal);

      const postDomErr = await detectDomError(page);
      if (networkAlert?.type === 'rate_limit' || postDomErr) {
        await handleRateLimit(networkAlert?.reason || postDomErr);
        continue;
      }

      // Batch succeeded! Gradually relax adaptive safety throttling back to configured speed
      consecutiveRateLimits = 0;
      currentStatus = 'Running normally';
      if (adaptiveExtraDelaySec > 0) {
        adaptiveExtraDelaySec = Math.max(0, adaptiveExtraDelaySec - 5);
      }
      if (adaptiveBatchCap < config.activityMode.batchSize) {
        adaptiveBatchCap = Math.min(config.activityMode.batchSize, adaptiveBatchCap + 15);
      }
      batchesSinceBreak += 1;
      sessionUnliked += selectedCount;
      recordUnlikes(stats, selectedCount, 'activity');

      const newToday = getTodayCount(stats);
      logger.success(
        `Batch complete (+${selectedCount}) | Session: ${sessionUnliked} | Today: ${newToday}${dailyLimit > 0 ? `/${dailyLimit}` : ''} | All-time: ${stats.totalUnliked}`
      );

      // 9. Periodic longer human-like break or adaptive between-batch delay
      const pb = config.safety.periodicBreak;
      if (pb.everyBatches > 0 && batchesSinceBreak >= pb.everyBatches) {
        batchesSinceBreak = 0;
        const breakMin = randomBetween(pb.minMinutes, pb.maxMinutes);
        logger.info(`Periodic safety break (${breakMin.toFixed(1)} min) to avoid Instagram rate limits...`);
        await sleepWithCountdown(Math.round(breakMin * 60 * 1000), 'Periodic break', signal);
      } else {
        const baseWaitSec = randomBetween(config.activityMode.batchDelaySec.min, config.activityMode.batchDelaySec.max);
        const totalWaitSec = baseWaitSec + adaptiveExtraDelaySec;
        const label = adaptiveExtraDelaySec > 0
          ? `Delay between batches (+${adaptiveExtraDelaySec}s extra safety)`
          : 'Delay between batches';
        await sleepWithCountdown(Math.round(totalWaitSec * 1000), label, signal);
      }
    }
  } finally {
    if (finishedCleanly && config.notifications?.notifyOnComplete) {
      await reporter.sendEvent('🎉 Cleanup Completed!', currentStatus);
    }
    reporter.stop();
    logger.info(`Your Activity mode stopped. Unliked this session: ${sessionUnliked} | All-time total: ${stats.totalUnliked}.`);
    await context.close().catch(() => {});
  }
}
