import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '..');
export const CONFIG_PATH = path.join(ROOT_DIR, 'config.json');
export const CONFIG_EXAMPLE_PATH = path.join(ROOT_DIR, 'config.example.json');
export const DATA_DIR = path.join(ROOT_DIR, 'data');
export const LOGS_DIR = path.join(ROOT_DIR, 'logs');

export const DEFAULT_CONFIG = {
  browser: {
    channel: 'auto', // 'auto' (Chrome -> Edge), 'chrome', 'msedge'
    executablePath: '',
    headless: false,
    profileDir: 'browser_profile',
  },
  activityMode: {
    batchSize: 100,
    sortOldestFirst: true,
    clickDelayMs: { min: 200, max: 450 },
    batchDelaySec: { min: 10, max: 15 },
    emptyRetries: 3,
  },
  jsonMode: {
    inputPath: 'liked_posts.json',
    delaySec: { min: 15, max: 35 },
    maxRetries: 3,
    retryDelaySec: 60,
  },
  safety: {
    dailyLimit: 0,
    waitUntilNextDayOnLimit: true,
    periodicBreak: {
      everyBatches: 5,
      minMinutes: 1.5,
      maxMinutes: 3,
    },
    rateLimitCooldown: {
      initialMinutes: 15,
      maxMinutes: 90,
      multiplier: 2,
    },
  },
  notifications: {
    enabled: false,
    intervalMinutes: 60,
    notifyOnComplete: true,
    notifyOnChallenge: true,
    email: {
      enabled: false,
      service: 'gmail',
      host: '',
      port: 465,
      secure: true,
      user: '',
      pass: '',
      to: '',
    },
    whatsapp: {
      enabled: false,
      phone: '',
      apiKey: '',
    },
  },
};

export function deepMerge(base, override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) {
    return structuredClone(base);
  }
  const result = structuredClone(base);
  for (const [key, value] of Object.entries(override)) {
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      result[key] &&
      typeof result[key] === 'object' &&
      !Array.isArray(result[key])
    ) {
      result[key] = deepMerge(result[key], value);
    } else if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function loadConfig(configPath = CONFIG_PATH) {
  if (!fs.existsSync(configPath)) {
    let initial = structuredClone(DEFAULT_CONFIG);
    if (configPath === CONFIG_PATH && fs.existsSync(CONFIG_EXAMPLE_PATH)) {
      try {
        const example = JSON.parse(fs.readFileSync(CONFIG_EXAMPLE_PATH, 'utf8'));
        initial = deepMerge(DEFAULT_CONFIG, example);
      } catch {
        // Fallback to DEFAULT_CONFIG
      }
    }
    writeJsonAtomic(configPath, initial);
    return initial;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    // If legacy v1 config detected, migrate relevant keys smoothly
    const merged = deepMerge(DEFAULT_CONFIG, raw);
    if (raw?.delay && !raw?.jsonMode) {
      if (typeof raw.delay.min === 'number') merged.jsonMode.delaySec.min = Math.max(5, raw.delay.min);
      if (typeof raw.delay.max === 'number') merged.jsonMode.delaySec.max = Math.max(merged.jsonMode.delaySec.min, raw.delay.max);
    }
    return merged;
  } catch {
    const backup = `${configPath}.bak`;
    try {
      fs.renameSync(configPath, backup);
    } catch {
      // Ignore rename error
    }
    writeJsonAtomic(configPath, DEFAULT_CONFIG);
    return structuredClone(DEFAULT_CONFIG);
  }
}

export function saveConfig(config, configPath = CONFIG_PATH) {
  writeJsonAtomic(configPath, config);
}

export function randomBetween(min, max) {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return lo + Math.random() * (hi - lo);
}

export function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    function onAbort() {
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function sleepWithCountdown(totalMs, label, signal) {
  const end = Date.now() + Math.max(0, totalMs);
  while (Date.now() < end && !signal?.aborted) {
    const remainingSec = Math.ceil((end - Date.now()) / 1000);
    const hrs = Math.floor(remainingSec / 3600);
    const mins = Math.floor((remainingSec % 3600) / 60);
    const secs = remainingSec % 60;
    const formatted = hrs > 0
      ? `${String(hrs).padStart(2, '0')}h${String(mins).padStart(2, '0')}m${String(secs).padStart(2, '0')}s`
      : `${String(mins).padStart(2, '0')}m${String(secs).padStart(2, '0')}s`;
    process.stdout.write(`\r\x1b[36m[⏳] ${label} — resuming in ${formatted}...\x1b[0m   `);
    await sleep(Math.min(1000, Math.max(50, end - Date.now())), signal);
  }
  process.stdout.write('\r' + ' '.repeat(80) + '\r');
}
