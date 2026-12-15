import fs from 'node:fs';
import path from 'node:path';
import { LOGS_DIR, ensureDir } from './config.js';

export const COLORS = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
};

const LOG_FILE = path.join(LOGS_DIR, 'unliker.log');
const MAX_LOG_BYTES = 5 * 1024 * 1024; // 5 MB

function timestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function rotateIfNeeded() {
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size >= MAX_LOG_BYTES) {
      const rotated = path.join(LOGS_DIR, `unliker.${Date.now()}.log`);
      fs.renameSync(LOG_FILE, rotated);
    }
  } catch {
    // Ignore rotation errors
  }
}

function writeFileLog(level, message) {
  try {
    ensureDir(LOGS_DIR);
    rotateIfNeeded();
    fs.appendFileSync(LOG_FILE, `[${timestamp()}] [${level}] ${message}\n`, 'utf8');
  } catch {
    // Ignore logging failures
  }
}

export const logger = {
  info(msg) {
    console.log(`${COLORS.dim}[${timestamp().slice(11)}]${COLORS.reset} ${COLORS.cyan}[INFO]${COLORS.reset} ${msg}`);
    writeFileLog('INFO', msg);
  },
  success(msg) {
    console.log(`${COLORS.dim}[${timestamp().slice(11)}]${COLORS.reset} ${COLORS.green}[OK]${COLORS.reset}   ${msg}`);
    writeFileLog('OK', msg);
  },
  warn(msg) {
    console.log(`${COLORS.dim}[${timestamp().slice(11)}]${COLORS.reset} ${COLORS.yellow}[WARN]${COLORS.reset} ${msg}`);
    writeFileLog('WARN', msg);
  },
  error(msg) {
    console.error(`${COLORS.dim}[${timestamp().slice(11)}]${COLORS.reset} ${COLORS.red}[ERROR]${COLORS.reset} ${msg}`);
    writeFileLog('ERROR', msg);
  },
};
