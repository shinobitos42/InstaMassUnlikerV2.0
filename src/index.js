#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { ROOT_DIR, loadConfig, saveConfig } from './config.js';
import { COLORS, logger } from './logger.js';
import { getTodayCount, getTodayKey, loadStats } from './stats.js';
import { LIKES_ACTIVITY_URL, ensureAuthenticated, launchBrowser } from './browser.js';
import { runActivityUnliker } from './activityUnliker.js';
import { runJsonUnliker } from './jsonUnliker.js';
import { hasAnyChannelConfigured, sendNotification } from './notifier.js';

function printBanner() {
  console.log(`\n${COLORS.cyan}${COLORS.bold}╔══════════════════════════════════════════════════════╗`);
  console.log(`║          InstaMassUnliker v2.0 (Playwright)          ║`);
  console.log(`║         Automated Instagram Bulk Unlike Tool         ║`);
  console.log(`╚══════════════════════════════════════════════════════╝${COLORS.reset}`);
}

function showStats(config) {
  const stats = loadStats();
  const todayKey = getTodayKey();
  const todayCount = getTodayCount(stats);
  const limit = config.safety.dailyLimit;

  console.log(`\n${COLORS.cyan}${COLORS.bold}📊 Statistics${COLORS.reset}`);
  console.log('─'.repeat(50));
  console.log(`  All-time unliked:       ${COLORS.green}${stats.totalUnliked}${COLORS.reset}`);
  console.log(`  Unliked today (${todayKey}): ${COLORS.green}${todayCount}${COLORS.reset}${limit > 0 ? ` / ${limit}` : ' (unlimited)'}`);
  console.log(`  Batches / actions:      ${stats.totalBatches}`);
  console.log(`  Rate-limit pauses:      ${COLORS.yellow}${stats.totalRateLimits}${COLORS.reset}`);
  console.log(`  Last run:               ${stats.lastRunAt ? new Date(stats.lastRunAt).toLocaleString() : 'Never'}`);
  if (stats.lastError) {
    console.log(`  Last warning/error:     ${COLORS.yellow}${stats.lastError}${COLORS.reset}`);
  }

  const days = Object.entries(stats.byDate).sort((a, b) => b[0].localeCompare(a[0])).slice(0, 7);
  if (days.length > 0) {
    console.log(`\n  ${COLORS.dim}Recent days:${COLORS.reset}`);
    for (const [day, count] of days) {
      console.log(`    • ${day}: ${count} unliked`);
    }
  }
  console.log('─'.repeat(50));
}

async function editSettings(rl, config) {
  while (true) {
    console.log(`\n${COLORS.cyan}${COLORS.bold}⚙️  Settings${COLORS.reset}`);
    console.log('─'.repeat(54));
    console.log(`  1. Batch size (Your Activity):        ${COLORS.green}${config.activityMode.batchSize}${COLORS.reset} posts/batch`);
    console.log(`  2. Sort oldest likes first:           ${COLORS.green}${config.activityMode.sortOldestFirst ? 'Yes' : 'No'}${COLORS.reset}`);
    console.log(`  3. Delay between batches (sec):       ${COLORS.green}${config.activityMode.batchDelaySec.min}–${config.activityMode.batchDelaySec.max}s${COLORS.reset}`);
    console.log(`  4. Daily safety limit:                ${COLORS.green}${config.safety.dailyLimit === 0 ? 'Unlimited' : config.safety.dailyLimit + '/day'}${COLORS.reset}`);
    console.log(`  5. Wait until next day on limit:      ${COLORS.green}${config.safety.waitUntilNextDayOnLimit ? 'Yes (24/7)' : 'No (exit)'}${COLORS.reset}`);
    console.log(`  6. Initial rate-limit cooldown (min): ${COLORS.green}${config.safety.rateLimitCooldown.initialMinutes} min${COLORS.reset} (max ${config.safety.rateLimitCooldown.maxMinutes} min)`);
    console.log(`  7. Path to liked_posts.json:          ${COLORS.green}${config.jsonMode.inputPath}${COLORS.reset}`);
    console.log(`  0. Back`);
    console.log('─'.repeat(54));

    const choice = (await rl.question('Choose an option: ')).trim();
    if (choice === '0') break;

    if (choice === '1') {
      const val = parseInt(await rl.question('New batch size (recommended 20–100): '), 10);
      if (Number.isFinite(val) && val >= 1 && val <= 100) {
        config.activityMode.batchSize = val;
        saveConfig(config);
        logger.success(`Batch size updated to ${val}.`);
      } else {
        logger.warn('Invalid value (use a number between 1 and 100).');
      }
    } else if (choice === '2') {
      config.activityMode.sortOldestFirst = !config.activityMode.sortOldestFirst;
      saveConfig(config);
      logger.success(`Sort oldest first: ${config.activityMode.sortOldestFirst ? 'Yes' : 'No'}.`);
    } else if (choice === '3') {
      const min = parseFloat(await rl.question('Minimum seconds between batches (e.g. 10): '));
      const max = parseFloat(await rl.question('Maximum seconds between batches (e.g. 15): '));
      if (Number.isFinite(min) && Number.isFinite(max) && min >= 5 && max >= min) {
        config.activityMode.batchDelaySec = { min, max };
        saveConfig(config);
        logger.success(`Batch delay updated to ${min}–${max}s.`);
      } else {
        logger.warn('Invalid values (min >= 5 and max >= min).');
      }
    } else if (choice === '4') {
      const val = parseInt(await rl.question('New daily limit (0 = unlimited, recommended 500–1000): '), 10);
      if (Number.isFinite(val) && val >= 0) {
        config.safety.dailyLimit = val;
        saveConfig(config);
        logger.success(`Daily limit updated to ${val === 0 ? 'Unlimited' : val}.`);
      } else {
        logger.warn('Invalid value.');
      }
    } else if (choice === '5') {
      config.safety.waitUntilNextDayOnLimit = !config.safety.waitUntilNextDayOnLimit;
      saveConfig(config);
      logger.success(`Wait until next day automatically: ${config.safety.waitUntilNextDayOnLimit ? 'Yes' : 'No'}.`);
    } else if (choice === '6') {
      const min = parseFloat(await rl.question('Initial cooldown minutes when rate-limited (e.g. 15): '));
      if (Number.isFinite(min) && min >= 1) {
        config.safety.rateLimitCooldown.initialMinutes = min;
        config.safety.rateLimitCooldown.maxMinutes = Math.max(min, config.safety.rateLimitCooldown.maxMinutes);
        saveConfig(config);
        logger.success(`Initial cooldown updated to ${min} min.`);
      } else {
        logger.warn('Invalid value.');
      }
    } else if (choice === '7') {
      const p = (await rl.question('Path to liked_posts.json (or extracted export folder): ')).trim().replace(/^"|"$/g, '');
      if (p) {
        config.jsonMode.inputPath = p;
        saveConfig(config);
        logger.success(`Input path updated to: ${p}`);
      }
    }
  }
}

function formatNotificationSummary(config) {
  const n = config.notifications;
  if (!n || !n.enabled) return 'Off';
  const channels = [];
  if (n.email?.enabled && n.email.user) channels.push('Email');
  if (n.whatsapp?.enabled && n.whatsapp.phone) channels.push('WhatsApp');
  if (channels.length === 0) return 'On (no channel configured)';
  return `${channels.join(' + ')} (every ${n.intervalMinutes}m)`;
}

async function editNotifications(rl, config) {
  const n = config.notifications;
  while (true) {
    console.log(`\n${COLORS.cyan}${COLORS.bold}📬 Periodic Reports (WhatsApp / Email)${COLORS.reset}`);
    console.log('─'.repeat(58));
    console.log(`  1. Automatic reports:          ${n.enabled ? COLORS.green + 'Enabled' : COLORS.yellow + 'Disabled'}${COLORS.reset}`);
    console.log(`  2. Report interval:            ${COLORS.green}${n.intervalMinutes} minutes${COLORS.reset}`);
    console.log(
      `  3. Configure Email (SMTP):     ${n.email.enabled ? COLORS.green + 'Active (' + (n.email.to || n.email.user) + ')' : COLORS.dim + 'Disabled'}${COLORS.reset}`
    );
    console.log(
      `  4. Configure WhatsApp:         ${n.whatsapp.enabled ? COLORS.green + 'Active (' + n.whatsapp.phone + ')' : COLORS.dim + 'Disabled'}${COLORS.reset}`
    );
    console.log(`  5. ${COLORS.cyan}Send test report now${COLORS.reset}`);
    console.log(`  0. Back`);
    console.log('─'.repeat(58));

    const choice = (await rl.question('Choose an option: ')).trim();
    if (choice === '0') break;

    if (choice === '1') {
      n.enabled = !n.enabled;
      saveConfig(config);
      logger.success(`Automatic reports: ${n.enabled ? 'Enabled' : 'Disabled'}.`);
    } else if (choice === '2') {
      const val = parseInt(await rl.question('Send a report every how many minutes? (e.g. 30, 60, 120): '), 10);
      if (Number.isFinite(val) && val >= 5) {
        n.intervalMinutes = val;
        saveConfig(config);
        logger.success(`Report interval updated to ${val} minutes.`);
      } else {
        logger.warn('Please enter at least 5 minutes.');
      }
    } else if (choice === '3') {
      console.log(`\n${COLORS.yellow}Gmail tip:${COLORS.reset} enable 2-Step Verification and generate an App Password at:`);
      console.log(`  https://myaccount.google.com/apppasswords\n`);
      const enableStr = (await rl.question('Enable Email reports? (Y/n): ')).trim().toLowerCase();
      if (enableStr === 'n') {
        n.email.enabled = false;
        saveConfig(config);
        logger.info('Email reports disabled.');
        continue;
      }
      const user = (await rl.question(`Sender email (current: ${n.email.user || 'none'}): `)).trim();
      const pass = (await rl.question('App Password / SMTP password (leave blank to keep current): ')).trim();
      const to = (await rl.question(`Recipient email (Enter to use same: ${user || n.email.user}): `)).trim();
      const service = (await rl.question(`Provider (Enter for "gmail", or type "outlook"/"custom"): `)).trim().toLowerCase();

      if (user) n.email.user = user;
      if (pass) n.email.pass = pass.replace(/\s+/g, '');
      n.email.to = to || n.email.to || n.email.user;

      if (service === 'custom') {
        n.email.service = '';
        n.email.host = (await rl.question('SMTP host (e.g. smtp.provider.com): ')).trim();
        n.email.port = parseInt(await rl.question('SMTP port (e.g. 465 or 587): '), 10) || 465;
        n.email.secure = n.email.port === 465;
      } else if (service) {
        n.email.service = service;
        n.email.host = '';
      } else if (!n.email.host) {
        n.email.service = 'gmail';
      }

      n.email.enabled = true;
      n.enabled = true;
      saveConfig(config);
      logger.success('Email settings saved! Use option 5 to send a test report.');
    } else if (choice === '4') {
      console.log(`\n${COLORS.yellow}Free WhatsApp alerts via CallMeBot (takes ~30s):${COLORS.reset}`);
      console.log('  1. Visit https://www.callmebot.com/blog/free-api-whatsapp-messages/');
      console.log('  2. Save the bot number to your contacts and send the activation message on WhatsApp.');
      console.log('  3. The bot replies immediately with your personal API Key.\n');
      const enableStr = (await rl.question('Enable WhatsApp reports? (Y/n): ')).trim().toLowerCase();
      if (enableStr === 'n') {
        n.whatsapp.enabled = false;
        saveConfig(config);
        logger.info('WhatsApp reports disabled.');
        continue;
      }
      const phone = (await rl.question(`Your WhatsApp number with country code (e.g. 15551234567) [current: ${n.whatsapp.phone || 'none'}]: `)).trim();
      const apiKey = (await rl.question(`CallMeBot API Key [current: ${n.whatsapp.apiKey ? '***' : 'none'}]: `)).trim();
      if (phone) n.whatsapp.phone = phone.replace(/\D/g, '');
      if (apiKey) n.whatsapp.apiKey = apiKey;
      n.whatsapp.enabled = true;
      n.enabled = true;
      saveConfig(config);
      logger.success('WhatsApp settings saved! Use option 5 to send a test report.');
    } else if (choice === '5') {
      if (!hasAnyChannelConfigured(config)) {
        logger.warn('Enable and configure at least Email (option 3) or WhatsApp (option 4) first.');
        continue;
      }
      const stats = loadStats();
      logger.info('Sending test report...');
      const { sent, errors } = await sendNotification(config, {
        title: 'Test Report',
        mode: 'activity',
        status: 'Manual test completed successfully',
        sinceLastReport: 0,
        sessionUnliked: 0,
        todayUnliked: getTodayCount(stats),
        totalUnliked: stats.totalUnliked,
        rateLimitsSession: 0,
        startedAt: Date.now(),
      });
      if (sent.length > 0 && errors.length === 0) {
        logger.success(`Test report sent successfully via: ${sent.join(', ')}!`);
      } else if (errors.length > 0) {
        logger.warn('Please double-check your settings above and try again.');
      }
    }
  }
}

async function loginOnly(config, signal) {
  const { context, page } = await launchBrowser(config);
  try {
    await ensureAuthenticated(context, page, LIKES_ACTIVITY_URL, signal);
    logger.success('Login saved! You are ready to start automated unliking.');
  } finally {
    await context.close().catch(() => {});
  }
}

async function clearSessionProfile(rl, config) {
  const profileDir = path.resolve(ROOT_DIR, config.browser.profileDir || 'browser_profile');
  const confirm = (await rl.question(`Delete saved browser profile at "${profileDir}"? (y/N): `)).trim().toLowerCase();
  if (confirm === 'y' || confirm === 's') {
    fs.rmSync(profileDir, { recursive: true, force: true });
    logger.success('Browser profile deleted. You can log in with another account on the next run.');
  }
}

function parseCliArgs(argv) {
  const opts = {};
  for (const arg of argv) {
    if (arg.startsWith('--mode=')) opts.mode = arg.slice(7);
    if (arg.startsWith('--input=')) opts.input = arg.slice(8);
    if (arg === '--headless') opts.headless = true;
    if (arg === '--help' || arg === '-h') opts.help = true;
  }
  return opts;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`Usage:
  node src/index.js                  Launch interactive menu
  node src/index.js --mode=activity  Start directly in Mode 1 (Your Activity -> Likes)
  node src/index.js --mode=json      Start directly in Mode 2 (liked_posts.json)
  node src/index.js --input=PATH     Specify path to liked_posts.json or export folder
  node src/index.js --headless       Run browser in headless mode (after initial login)
`);
    return;
  }

  const config = loadConfig();
  if (args.headless) config.browser.headless = true;

  const controller = new AbortController();
  const handleSigInt = () => {
    if (!controller.signal.aborted) {
      console.log(`\n${COLORS.yellow}[!] Ctrl+C detected — saving progress and shutting down gracefully...${COLORS.reset}`);
      controller.abort();
    } else {
      process.exit(1);
    }
  };
  process.on('SIGINT', handleSigInt);
  process.on('SIGTERM', handleSigInt);

  // Direct CLI execution mode (no menu)
  if (args.mode === 'activity') {
    printBanner();
    await runActivityUnliker(config, controller.signal);
    return;
  }
  if (args.mode === 'json') {
    printBanner();
    await runJsonUnliker(config, controller.signal, args.input || null);
    return;
  }

  // Interactive Menu
  const rl = readline.createInterface({ input, output });
  try {
    while (!controller.signal.aborted) {
      printBanner();
      const stats = loadStats();
      const todayCount = getTodayCount(stats);
      console.log(
        `${COLORS.dim}Today: ${todayCount}${config.safety.dailyLimit > 0 ? `/${config.safety.dailyLimit}` : ''} | All-time: ${stats.totalUnliked} | Batch: ${config.activityMode.batchSize} | Reports: ${formatNotificationSummary(config)}${COLORS.reset}\n`
      );
      console.log(`  ${COLORS.bold}1.${COLORS.reset} ${COLORS.green}Start bulk cleanup — Your Activity (Recommended)${COLORS.reset}`);
      console.log(`  ${COLORS.bold}2.${COLORS.reset} Start extra mode — via liked_posts.json`);
      console.log(`  ${COLORS.bold}3.${COLORS.reset} Open browser only / log in to account`);
      console.log(`  ${COLORS.bold}4.${COLORS.reset} View statistics`);
      console.log(`  ${COLORS.bold}5.${COLORS.reset} Settings (batch size, delays, daily limit)`);
      console.log(`  ${COLORS.bold}6.${COLORS.reset} Configure reports (WhatsApp / Email)`);
      console.log(`  ${COLORS.bold}7.${COLORS.reset} Switch account (clear saved browser profile)`);
      console.log(`  ${COLORS.bold}0.${COLORS.reset} Exit\n`);

      let choice;
      try {
        choice = (await rl.question(`${COLORS.cyan}▸ Choose an option: ${COLORS.reset}`)).trim();
      } catch {
        break;
      }

      if (choice === '1') {
        rl.pause();
        await runActivityUnliker(config, controller.signal);
        if (controller.signal.aborted) break;
        rl.resume();
      } else if (choice === '2') {
        rl.pause();
        await runJsonUnliker(config, controller.signal, args.input || null);
        if (controller.signal.aborted) break;
        rl.resume();
      } else if (choice === '3') {
        rl.pause();
        await loginOnly(config, controller.signal);
        if (controller.signal.aborted) break;
        rl.resume();
      } else if (choice === '4') {
        showStats(config);
        await rl.question('\nPress Enter to continue...');
      } else if (choice === '5') {
        await editSettings(rl, config);
      } else if (choice === '6') {
        await editNotifications(rl, config);
      } else if (choice === '7') {
        await clearSessionProfile(rl, config);
      } else if (choice === '0') {
        console.log(`\n${COLORS.green}Goodbye!${COLORS.reset}`);
        break;
      } else {
        logger.warn('Invalid option.');
      }
    }
  } finally {
    rl.close();
  }
}

main().catch((err) => {
  logger.error(`Fatal error: ${err.stack || err.message}`);
  process.exit(1);
});
