import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  extractShortcode,
  shortcodeToMediaId,
  parseLikedPostsData,
  loadLikedPostsFromPath,
} from '../src/shortcode.js';
import { deepMerge, DEFAULT_CONFIG, loadConfig, saveConfig } from '../src/config.js';
import {
  getTodayCount,
  getTodayKey,
  loadStats,
  msUntilNextDay,
  recordUnlikes,
} from '../src/stats.js';
import { buildReportText, hasAnyChannelConfigured } from '../src/notifier.js';

test('extractShortcode handles posts, reels, tv, query strings and missing trailing slash', () => {
  assert.equal(extractShortcode('https://www.instagram.com/p/CGh4a0iASGS/'), 'CGh4a0iASGS');
  assert.equal(extractShortcode('https://www.instagram.com/p/CGh4a0iASGS'), 'CGh4a0iASGS');
  assert.equal(extractShortcode('https://www.instagram.com/reel/C5abc123_-Z/?igsh=xyz'), 'C5abc123_-Z');
  assert.equal(extractShortcode('https://www.instagram.com/reels/DEF456uvw/'), 'DEF456uvw');
  assert.equal(extractShortcode('https://www.instagram.com/tv/GHI789rst/'), 'GHI789rst');
  assert.equal(extractShortcode('https://www.instagram.com/someuser/p/JKL012mno/'), 'JKL012mno');
  assert.equal(extractShortcode('CGh4a0iASGS'), 'CGh4a0iASGS');
  assert.equal(extractShortcode('https://example.com/not-insta'), null);
});

test('shortcodeToMediaId computes exact 64-bit BigInt media ID without precision loss', () => {
  // Known verified shortcode -> media_id conversion:
  // 'B' is index 1, 'A' is index 0 -> 'BA' = 1*64 + 0 = 64
  assert.equal(shortcodeToMediaId('AAAAAABA'), '64');
  // Standard 11-char Instagram shortcode produces > 2^53 integer, requiring BigInt
  const id = shortcodeToMediaId('https://www.instagram.com/p/CGh4a0iASGS/');
  assert.equal(id, '2423466208218128786');
  assert.equal(BigInt(id) > BigInt(Number.MAX_SAFE_INTEGER), true);
});

test('parseLikedPostsData supports official export format, direct arrays, and deduplication', () => {
  const official = {
    likes_media_likes: [
      {
        title: 'user1',
        string_list_data: [
          { href: 'https://www.instagram.com/p/CGh4a0iASGS/', value: '👍', timestamp: 1700000000 },
        ],
      },
      {
        title: 'user2',
        string_list_data: [
          { href: 'https://www.instagram.com/reel/C5abc123_-Z', value: '❤️', timestamp: 1680000000 },
        ],
      },
      {
        title: 'duplicate',
        string_list_data: [
          { href: 'https://www.instagram.com/p/CGh4a0iASGS/?igsh=123', timestamp: 1700000001 },
        ],
      },
    ],
  };

  const parsed = parseLikedPostsData(official);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].shortcode, 'CGh4a0iASGS');
  assert.equal(parsed[1].shortcode, 'C5abc123_-Z');

  const arrayFormat = [
    { title: 'a', href: 'https://www.instagram.com/p/CGh4a0iASGS/', timestamp: 1690000000 },
  ];
  const parsedArr = parseLikedPostsData(arrayFormat);
  assert.equal(parsedArr.length, 1);
  assert.equal(parsedArr[0].mediaId, '2423466208218128786');
});

test('loadLikedPostsFromPath reads nested export directories and sorts oldest first', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imu-test-'));
  try {
    const likesDir = path.join(tmpDir, 'your_instagram_activity', 'likes');
    fs.mkdirSync(likesDir, { recursive: true });
    fs.writeFileSync(
      path.join(likesDir, 'liked_posts_1.json'),
      JSON.stringify({
        likes_media_likes: [
          { title: 'newer', string_list_data: [{ href: 'https://www.instagram.com/p/CGh4a0iASGS/', timestamp: 1700000000 }] },
        ],
      })
    );
    fs.writeFileSync(
      path.join(likesDir, 'liked_posts_2.json'),
      JSON.stringify({
        likes_media_likes: [
          { title: 'older', string_list_data: [{ href: 'https://www.instagram.com/reel/C5abc123_-Z/', timestamp: 1675000000 }] },
        ],
      })
    );

    const { files, posts } = loadLikedPostsFromPath(tmpDir);
    assert.equal(files.length, 2);
    assert.equal(posts.length, 2);
    assert.equal(posts[0].author, 'older');
    assert.equal(posts[1].author, 'newer');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('config deepMerge and atomic save/load work reliably', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imu-cfg-'));
  try {
    const cfgPath = path.join(tmpDir, 'config.json');
    const merged = deepMerge(DEFAULT_CONFIG, { activityMode: { batchSize: 15 } });
    assert.equal(merged.activityMode.batchSize, 15);
    assert.equal(merged.activityMode.sortOldestFirst, true);

    saveConfig(merged, cfgPath);
    const loaded = loadConfig(cfgPath);
    assert.equal(loaded.activityMode.batchSize, 15);
    assert.equal(loaded.safety.dailyLimit, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('stats tracks daily totals and calculates msUntilNextDay', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imu-stats-'));
  try {
    const statsPath = path.join(tmpDir, 'stats.json');
    const fixedDate = new Date(2026, 11, 14, 18, 30, 0);
    assert.equal(getTodayKey(fixedDate), '2026-12-14');

    const stats = loadStats(statsPath);
    recordUnlikes(stats, 20, 'activity', statsPath, fixedDate);
    recordUnlikes(stats, 15, 'activity', statsPath, fixedDate);

    const reloaded = loadStats(statsPath);
    assert.equal(reloaded.totalUnliked, 35);
    assert.equal(reloaded.totalBatches, 2);
    assert.equal(getTodayCount(reloaded, fixedDate), 35);

    const ms = msUntilNextDay(fixedDate);
    assert.ok(ms > 5 * 3600 * 1000 && ms < 6 * 3600 * 1000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('notifier builds formatted report text and detects configured channels', () => {
  const report = buildReportText({
    title: 'Periodic Report',
    mode: 'activity',
    status: 'Running normally',
    sinceLastReport: 120,
    sessionUnliked: 340,
    todayUnliked: 500,
    totalUnliked: 1500,
    rateLimitsSession: 1,
    startedAt: Date.now() - 3_600_000,
  });
  assert.match(report, /Since last report: \+120/);
  assert.match(report, /This session: 340/);
  assert.match(report, /All-time total: 1500/);
  assert.match(report, /Rate-limit pauses \(session\): 1/);

  assert.equal(hasAnyChannelConfigured(DEFAULT_CONFIG), false);
  const withWa = deepMerge(DEFAULT_CONFIG, {
    notifications: {
      enabled: true,
      whatsapp: { enabled: true, phone: '15551234567', apiKey: '123456' },
    },
  });
  assert.equal(hasAnyChannelConfigured(withWa), true);
});
