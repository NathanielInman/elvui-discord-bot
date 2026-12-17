![preview of bot](https://github.com/user-attachments/assets/b7100bd7-8388-4381-864e-9ec64da61ad1)

# ElvUI Discord Webhook

A serverless Cloudflare Worker that posts ElvUI update notifications to Discord via webhooks.

Checks for new ElvUI versions every 6 hours and posts changelogs to your Discord channel.

## Setup

### Prerequisites

- [Cloudflare account](https://dash.cloudflare.com/sign-up)
- [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/install-and-update/) installed
- A Discord server with webhook access

### 1. Create a Discord Webhook

1. Go to your Discord server settings
2. Navigate to **Integrations** > **Webhooks**
3. Click **New Webhook**
4. Choose the channel for update notifications
5. Copy the webhook URL

### 2. Configure Cloudflare

```bash
pnpm install
npx wrangler login

# Creates the store for what has been posted, and prints its id
npx wrangler kv namespace create ELVUI_STATE
```

In `wrangler.toml`, put your own:

- KV `id`, from the command above.
- `routes`: your domain in both patterns and in `zone_name`. The domain needs a proxied DNS record (an `A` record to `192.0.2.1` will do, nothing else has to be there).
- `DOWNLOAD_URL`: `https://<your domain>/elvui`. Posts link to it.
- `[[services]]` `WATCHDOG`: a Worker that is told after every check, so a check that stops running is noticed (here
  the author's own `watchdog` Worker, which posts to Discord when a check goes quiet). Delete the table if you have none: without
  the binding the bot skips the beat. A failed beat is logged and never retried or thrown, so it cannot fail a check.

### 3. Set the Discord webhook secret

```bash
npx wrangler secret put DISCORD_WEBHOOK_URL
# Paste your Discord webhook URL when prompted
```

### 4. Deploy

```bash
pnpm run deploy
```

The first check runs within six hours and announces the current release. Until then `/status` says `Waiting`.

## Endpoints

| Route | Description |
|-------|-------------|
| `/elvui` | The latest ElvUI zip. Tukui ties its links to the address that asked, so the zip passes through the Worker, which checks it whole and keeps it in Cloudflare's edge cache per data center for up to three days |
| `/status` | `Online` with the last check's result; 503 `Failing` after two failed checks in a row, 13 hours without a working check, or unreadable storage; 503 `Waiting` before the first check |

The Worker answers nothing else, and no address triggers a check. On theoestudio.com a Cloudflare
redirect rule sends every other path to nathanielinman.com. If you add such a rule, leave `/elvui`
and `/status` out of it: redirect rules apply to the Worker's cache keys too.

`scripts/check-status.sh [url]` is for a scheduler: it prints `/status` and exits 1 with an `error:` line when something is wrong.

## What it announces

- A version is news when it hasn't been posted and isn't older, in Tukui's changelog, than one that has. Numbers are never compared: ElvUI has gone from 11.372 to 11.38.
- Every release since the last post is in the message, newest first. One too long for Discord is cut at a whole line, with how many are left out.
- A version the changelog doesn't list yet waits one check, then is posted with a link instead of changes.
- Changelog text can't ping anyone, hide a link or run on into the rest of the message.

## When something fails

- **Tukui:** the check fails, shows in Cloudflare's metrics and on `/status`, and runs again in six hours. `/elvui` serves the zip it kept.
- **Discord refuses a post** (or stays too busy for two minutes): it is tried again at every check.
- **Discord's answer is unclear** (no answer, or a 5xx): the post may have gone out. It only posts when that check's webhook test passes, tries once more at the next check if the POST answer is unclear, and then counts it as sent (recording the problem on `/status`) so it won't repeat every six hours.
- **Storage:** nothing is posted unless a mark saying so was saved first. If the outcome can't be saved, the post counts as sent.
- **The webhook or the zip breaks between releases:** every check looks at both, without posting.

## Development

```bash
# Put a test webhook in .dev.vars first: DISCORD_WEBHOOK_URL=https://...
pnpm run dev

# Run a check locally. With an empty local store this posts the current release to that webhook.
pnpm run test-cron
curl 'http://localhost:8787/__scheduled?cron=0+*/6+*+*+*'
```
