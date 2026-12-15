import fs from 'node:fs';
import path from 'node:path';

const CHARMAP = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const URL_SHORTCODE_RE = /instagram\.com\/(?:[^/?#]+\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i;

/**
 * Extracts the Instagram shortcode from a post/reel/tv URL or returns a bare shortcode.
 */
export function extractShortcode(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  const match = trimmed.match(URL_SHORTCODE_RE);
  if (match && match[1]) {
    return match[1];
  }
  // Allow bare shortcode if it only contains valid base64url chars
  if (/^[A-Za-z0-9_-]{5,30}$/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

/**
 * Converts an Instagram shortcode to its exact 64-bit numeric media ID string using BigInt.
 */
export function shortcodeToMediaId(input) {
  const code = extractShortcode(input);
  if (!code) {
    throw new Error(`Invalid shortcode or unrecognized URL: "${input}"`);
  }
  // Strip any extra suffix (some private/collab links append extra characters after 11 chars,
  // though Instagram shortcodes are typically 11 chars; only reject chars not in alphabet)
  let id = 0n;
  for (const ch of code) {
    const idx = CHARMAP.indexOf(ch);
    if (idx === -1) {
      throw new Error(`Invalid character "${ch}" in shortcode "${code}"`);
    }
    id = id * 64n + BigInt(idx);
  }
  return id.toString();
}

/**
 * Parses a single liked_posts*.json structure supporting multiple Instagram export formats:
 * - { likes_media_likes: [ { title, string_list_data: [{ href, timestamp }] } ] }
 * - Direct array of entries
 * - Entries with href at root or inside string_list_data
 */
export function parseLikedPostsData(data) {
  let rawEntries = [];
  if (Array.isArray(data)) {
    rawEntries = data;
  } else if (data && typeof data === 'object') {
    if (Array.isArray(data.likes_media_likes)) {
      rawEntries = data.likes_media_likes;
    } else {
      // Fallback: find the first array property in the root object
      const firstArr = Object.values(data).find((v) => Array.isArray(v));
      if (firstArr) rawEntries = firstArr;
    }
  }

  const results = [];
  const seen = new Set();

  for (const entry of rawEntries) {
    if (!entry || typeof entry !== 'object') continue;
    const candidates = [];

    if (Array.isArray(entry.string_list_data)) {
      for (const item of entry.string_list_data) {
        if (item?.href) {
          candidates.push({
            href: item.href,
            timestamp: item.timestamp ?? null,
            author: entry.title || '',
          });
        }
      }
    }
    if (typeof entry.href === 'string') {
      candidates.push({
        href: entry.href,
        timestamp: entry.timestamp ?? null,
        author: entry.title || '',
      });
    }

    for (const c of candidates) {
      const shortcode = extractShortcode(c.href);
      if (!shortcode) continue;
      if (seen.has(shortcode)) continue;
      seen.add(shortcode);
      try {
        const mediaId = shortcodeToMediaId(shortcode);
        results.push({
          shortcode,
          mediaId,
          href: c.href,
          author: c.author,
          timestamp: c.timestamp,
        });
      } catch {
        // Skip malformed entries
      }
    }
  }

  return results;
}

/**
 * Loads liked posts from either a single JSON file or a directory (searching recursively for liked_posts*.json).
 */
export function loadLikedPostsFromPath(targetPath) {
  if (!fs.existsSync(targetPath)) {
    throw new Error(`File or directory not found: ${targetPath}`);
  }
  const stat = fs.statSync(targetPath);
  const files = [];

  if (stat.isFile()) {
    files.push(targetPath);
  } else if (stat.isDirectory()) {
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (/^liked_posts.*\.json$/i.test(entry.name)) {
          files.push(full);
        }
      }
    };
    walk(targetPath);
  }

  if (files.length === 0) {
    throw new Error(`No liked_posts*.json files found in: ${targetPath}`);
  }

  const allPosts = [];
  const seen = new Set();
  for (const file of files) {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const post of parseLikedPostsData(parsed)) {
      if (!seen.has(post.shortcode)) {
        seen.add(post.shortcode);
        allPosts.push(post);
      }
    }
  }

  // Sort oldest first if timestamps are present
  allPosts.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
  return { files, posts: allPosts };
}
