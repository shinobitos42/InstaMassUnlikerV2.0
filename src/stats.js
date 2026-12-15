import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, writeJsonAtomic } from './config.js';

export const STATS_PATH = path.join(DATA_DIR, 'stats.json');

export function getTodayKey(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function msUntilNextDay(date = new Date()) {
  const next = new Date(date);
  next.setHours(24, 5, 0, 0); // 00:05 of next local day
  return Math.max(60_000, next.getTime() - date.getTime());
}

const EMPTY_STATS = {
  totalUnliked: 0,
  totalBatches: 0,
  totalRateLimits: 0,
  byDate: {},
  lastRunAt: null,
  lastMode: null,
  lastError: null,
};

export function loadStats(statsPath = STATS_PATH) {
  if (!fs.existsSync(statsPath)) {
    return structuredClone(EMPTY_STATS);
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
    return {
      ...structuredClone(EMPTY_STATS),
      ...parsed,
      byDate: parsed.byDate && typeof parsed.byDate === 'object' ? parsed.byDate : {},
    };
  } catch {
    return structuredClone(EMPTY_STATS);
  }
}

export function saveStats(stats, statsPath = STATS_PATH) {
  writeJsonAtomic(statsPath, stats);
}

export function getTodayCount(stats, date = new Date()) {
  const key = getTodayKey(date);
  return stats.byDate[key] || 0;
}

export function recordUnlikes(stats, count, mode, statsPath = STATS_PATH, date = new Date()) {
  if (count <= 0) return stats;
  const key = getTodayKey(date);
  stats.totalUnliked += count;
  stats.totalBatches += 1;
  stats.byDate[key] = (stats.byDate[key] || 0) + count;
  stats.lastRunAt = date.toISOString();
  stats.lastMode = mode;
  stats.lastError = null;
  saveStats(stats, statsPath);
  return stats;
}

export function recordRateLimit(stats, reason, statsPath = STATS_PATH) {
  stats.totalRateLimits += 1;
  stats.lastError = reason;
  stats.lastRunAt = new Date().toISOString();
  saveStats(stats, statsPath);
  return stats;
}
