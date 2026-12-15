import nodemailer from 'nodemailer';
import { logger } from './logger.js';

function formatElapsed(ms) {
  const totalMin = Math.max(0, Math.floor(ms / 60_000));
  const hrs = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hrs > 0) return `${hrs}h ${mins}m`;
  return `${mins}m`;
}

/**
 * Builds a concise plain-text report suitable for WhatsApp and plain-text email.
 */
export function buildReportText(snapshot) {
  const {
    title = 'Periodic Report',
    mode = 'activity',
    status = 'Running normally',
    sinceLastReport = 0,
    sessionUnliked = 0,
    todayUnliked = 0,
    totalUnliked = 0,
    rateLimitsSession = 0,
    startedAt = Date.now(),
    lastError = null,
  } = snapshot;

  const elapsedMs = Math.max(1, Date.now() - startedAt);
  const perHour = elapsedMs >= 60_000 ? Math.round((sessionUnliked / elapsedMs) * 3_600_000) : sessionUnliked;
  const nowStr = new Date().toLocaleString();
  const modeLabel = mode === 'json' ? 'liked_posts.json' : 'Your Activity (batch)';

  const lines = [
    `📊 InstaMassUnliker — ${title}`,
    `🕒 ${nowStr}`,
    `⚙️ Mode: ${modeLabel}`,
    `📌 Status: ${status}`,
    '',
    `• Since last report: +${sinceLastReport}`,
    `• This session: ${sessionUnliked} (${formatElapsed(elapsedMs)} | ~${perHour}/hr)`,
    `• Today: ${todayUnliked}`,
    `• All-time total: ${totalUnliked}`,
    `• Rate-limit pauses (session): ${rateLimitsSession}`,
  ];

  if (lastError) {
    lines.push(`• Last warning: ${lastError}`);
  }

  return lines.join('\n');
}

/**
 * Builds a clean HTML version of the report for email clients.
 */
export function buildReportHtml(snapshot) {
  const text = buildReportText(snapshot);
  const escaped = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\n/g, '<br>');

  return `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; padding: 16px; border: 1px solid #e5e7eb; border-radius: 10px; background: #fafafa; color: #111827; line-height: 1.55;">
      ${escaped}
    </div>
  `.trim();
}

async function sendEmailReport(emailCfg, subject, text, html) {
  if (!emailCfg.user || !emailCfg.pass) {
    throw new Error('Sender email (user) or App Password / SMTP password (pass) is not configured.');
  }

  const transportOpts = emailCfg.host
    ? {
        host: emailCfg.host,
        port: Number(emailCfg.port) || 465,
        secure: emailCfg.secure !== false,
        auth: { user: emailCfg.user, pass: emailCfg.pass },
      }
    : {
        service: emailCfg.service || 'gmail',
        auth: { user: emailCfg.user, pass: emailCfg.pass },
      };

  const transporter = nodemailer.createTransport(transportOpts);
  await transporter.sendMail({
    from: `"InstaMassUnliker" <${emailCfg.user}>`,
    to: emailCfg.to || emailCfg.user,
    subject: `[InstaMassUnliker] ${subject}`,
    text,
    html,
  });
}

async function sendWhatsAppReport(waCfg, text) {
  const phone = String(waCfg.phone || '').replace(/\D/g, '');
  const apiKey = String(waCfg.apiKey || '').trim();
  if (!phone || !apiKey) {
    throw new Error('CallMeBot phone number or API Key is not configured.');
  }

  const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(phone)}&text=${encodeURIComponent(text)}&apikey=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  const body = await res.text().catch(() => '');
  if (!res.ok || /error|invalid|apikey is wrong/i.test(body)) {
    throw new Error(`CallMeBot returned an error (HTTP ${res.status}): ${body.slice(0, 140)}`);
  }
}

export function hasAnyChannelConfigured(config) {
  const n = config?.notifications;
  if (!n || !n.enabled) return false;
  const hasEmail = Boolean(n.email?.enabled && n.email.user && n.email.pass);
  const hasWa = Boolean(n.whatsapp?.enabled && n.whatsapp.phone && n.whatsapp.apiKey);
  return hasEmail || hasWa;
}

/**
 * Sends a notification to all enabled channels (Email and/or WhatsApp).
 * Never throws when `silentOnError` is true so background runs never crash.
 */
export async function sendNotification(config, snapshot, { silentOnError = true } = {}) {
  const n = config?.notifications;
  if (!n) return { sent: [], errors: [] };

  const subject = snapshot.title || 'Periodic Report';
  const text = buildReportText(snapshot);
  const html = buildReportHtml(snapshot);

  const sent = [];
  const errors = [];

  if (n.email?.enabled) {
    try {
      await sendEmailReport(n.email, subject, text, html);
      sent.push('Email');
      logger.success(`Report sent via Email (${n.email.to || n.email.user}).`);
    } catch (err) {
      const msg = `Failed to send Email: ${err.message}`;
      errors.push(msg);
      logger.warn(msg);
      if (!silentOnError) throw err;
    }
  }

  if (n.whatsapp?.enabled) {
    try {
      await sendWhatsAppReport(n.whatsapp, text);
      sent.push('WhatsApp');
      logger.success(`Report sent via WhatsApp (${n.whatsapp.phone}).`);
    } catch (err) {
      const msg = `Failed to send WhatsApp: ${err.message}`;
      errors.push(msg);
      logger.warn(msg);
      if (!silentOnError) throw err;
    }
  }

  return { sent, errors };
}

/**
 * Creates a periodic background reporter that fires every `intervalMinutes`
 * and also supports immediate event notifications (completion, challenge/login needed).
 */
export function createPeriodicReporter(config, getSnapshot) {
  const n = config?.notifications;
  let lastReportedSessionCount = 0;
  let timer = null;

  const active = hasAnyChannelConfigured(config);
  const intervalMin = Math.max(5, Number(n?.intervalMinutes) || 60);

  async function dispatch(title, overrideStatus = null) {
    if (!hasAnyChannelConfigured(config)) return;
    const base = getSnapshot();
    const sinceLastReport = Math.max(0, (base.sessionUnliked || 0) - lastReportedSessionCount);
    lastReportedSessionCount = base.sessionUnliked || 0;

    await sendNotification(config, {
      ...base,
      title,
      status: overrideStatus || base.status,
      sinceLastReport,
    });
  }

  if (active) {
    logger.info(`Periodic reports enabled (sending every ${intervalMin} min).`);
    timer = setInterval(() => {
      dispatch('Periodic Report').catch(() => {});
    }, intervalMin * 60_000);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  return {
    async sendEvent(title, overrideStatus = null) {
      await dispatch(title, overrideStatus).catch(() => {});
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
