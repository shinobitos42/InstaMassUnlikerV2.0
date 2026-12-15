# 📱 InstaMassUnliker v2.0

> A free, open-source, resilient tool to bulk-unlike thousands of Instagram posts and Reels and take back control of your digital footprint.

<div align="center">

[![Node.js](https://img.shields.io/badge/node-18%2B-brightgreen.svg)](https://nodejs.org/)
[![Playwright](https://img.shields.io/badge/playwright--core-chromium-blue.svg)](https://playwright.dev/)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Fork](https://img.shields.io/badge/fork%20of-TahaGorme%2FInstaMassUnliker-orange.svg)](https://github.com/TahaGorme/InstaMassUnliker)

</div>

---

## 🙏 Credits & Acknowledgments

This project is an **open-source v2.0 fork/rewrite** of **[InstaMassUnliker](https://github.com/TahaGorme/InstaMassUnliker)**, originally created by **[Taha Gorme](https://github.com/TahaGorme)**.

The original repository was archived in 2026 and stopped working due to the discontinued `ensta` library, Instagram 2FA/checkpoint changes, and web endpoint updates. Version 2.0 rebuilds the tool from the ground up in **Node.js + Playwright** while honoring the original mission of local, privacy-first digital footprint cleanup. The original Python implementation is preserved in [`legacy/instagram_unliker.py`](legacy/instagram_unliker.py) for reference.

---

## ✨ What's New in v2.0

- **Lightweight setup — no `ensta`, FFmpeg, Chocolatey, or Admin/UAC prompts:** runs directly on **Node.js 18+** using your existing **Google Chrome** or **Microsoft Edge** installation.
- **Native bulk unlike (Mode 1 — Recommended):** automates Instagram's official *"Your Activity → Likes"* page (`instagram.com/your_activity/interactions/likes/`), selecting batches of posts (e.g., 20–100 at once) instead of firing single suspicious API calls.
- **No plaintext password storage:** uses a local persistent browser profile (`browser_profile/`). You log in normally once (including 2FA/challenges) and your session stays local.
- **Oldest-first sorting:** automatically sorts from oldest to newest so you can clean up likes going back years.
- **Multi-language Instagram UI support:** resilient Bloks DOM selectors supporting **English**, **Portuguese (PT-BR)**, and **Spanish** interfaces.
- **Built for unattended runs:**
  - Monitors both network responses (`HTTP 429`, `feedback_required`, `challenge_required`) and on-screen error dialogs.
  - Triggers **exponential backoff cooldowns** (`15 min → 30 min → 60 min`, capped at `90 min`), dynamically adds extra inter-batch delay, and temporarily scales down batch size on repeated limits before easing back to normal speed.
  - Configurable periodic breaks and optional daily limit with automatic midnight rollover.
- **Extra `liked_posts.json` Mode (Mode 2):** optional fallback using Instagram's official data export. Reuses your authenticated browser session cookies, **never mutates/corrupts** your `liked_posts.json` (saves atomic progress to `data/json_progress.json`), and converts 64-bit Media IDs accurately using `BigInt`.
- **Periodic Email & WhatsApp Reports:** sends scheduled progress summaries (unlikes since last report, session/hourly rate, daily/all-time totals) plus immediate alerts on completion or when Instagram requires human verification.

---

## 🚀 Quick Start

### Prerequisites
- [Node.js 18+](https://nodejs.org/)
- Google Chrome or Microsoft Edge installed

### Windows
1. Clone or download this repository.
2. Double-click **`run.bat`** (dependencies are installed automatically on first run).
3. Choose option **`1`** (*Start bulk cleanup — Your Activity*).
4. Log in to your Instagram account in the browser window that opens. Once authenticated, the tool takes over automatically.

### macOS / Linux
```bash
chmod +x run.sh
./run.sh
```

### CLI Commands
```bash
npm install         # Install dependencies (playwright-core + nodemailer)
npm start           # Launch interactive menu
npm run activity    # Start directly in Mode 1 (Your Activity -> Likes)
npm run json        # Start directly in Mode 2 (via liked_posts.json)
npm test            # Run unit tests
```

> **Tip for running in the background:** keep the script's Chrome/Edge window **open behind other windows** (or on a separate virtual desktop) rather than **minimized**, so the browser does not throttle scrolling/rendering in the background.

---

## ⚙️ Configuration

On first launch, a local `config.json` is automatically created from [`config.example.json`](config.example.json). You can adjust settings through the interactive menu (options **`5`** and **`6`**) or by editing `config.json` directly:

| Section | Option | Description |
| --- | --- | --- |
| `activityMode` | `batchSize` | Number of posts selected per batch (e.g., `20`–`100`). |
| `activityMode` | `sortOldestFirst` | `true` to start cleaning from your oldest likes. |
| `activityMode` | `batchDelaySec` | Random wait range in seconds between batches (`min` / `max`). |
| `safety` | `dailyLimit` | Daily safety cap (`0` = unlimited). |
| `safety` | `periodicBreak` | Short breather break every `N` batches to mimic human behavior. |
| `safety` | `rateLimitCooldown` | Automatic exponential pause when Instagram throttles actions. |
| `notifications` | `email` / `whatsapp` | Periodic reports via SMTP (e.g., Gmail App Password) and/or WhatsApp (CallMeBot). |

---

## 📬 Periodic Reports (Optional)

In the interactive menu, select option **`6` (Configure reports — WhatsApp / Email)**:
- **Email (Gmail / SMTP):** enter your email address and an *App Password* (for Gmail, create one at [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords)).
- **WhatsApp (Free via CallMeBot):** activate your personal bot key at [callmebot.com/blog/free-api-whatsapp-messages](https://www.callmebot.com/blog/free-api-whatsapp-messages/), then enter your phone number (with country code) and API Key.
- Use **"Send test report now"** to verify delivery before starting a long run.

---

## 🔒 Privacy & Security

- **100% local execution:** your cookies, stats, and credentials never leave your machine (except when sending optional reports through your own SMTP server or CallMeBot).
- **Safe `.gitignore` defaults:** `config.json`, `browser_profile/`, `data/`, `logs/`, and `liked_posts*.json` are gitignored so personal sessions and credentials are never accidentally committed.

---

## 🤝 Contributing

Contributions, bug reports, and Pull Requests are welcome! If Instagram updates its *"Your Activity"* layout or labels, feel free to open an issue with the relevant lines from `logs/unliker.log` (removing any personal info first).

---

## ⚠️ Disclaimer

This tool is provided for educational purposes and personal management of your own Instagram account. Automating actions on Instagram may violate Instagram's Terms of Service and can result in temporary action blocks if used aggressively. Use responsibly and at your own risk.

---

## 📄 License

Distributed under the **MIT License** — see [LICENSE](LICENSE) for details. Original copyright © 2025 Taha Gorme.
