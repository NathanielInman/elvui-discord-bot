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
# Login to Cloudflare
wrangler login

# Create the KV namespace for storing version state
wrangler kv:namespace create ELVUI_STATE
```

Update `wrangler.toml` with your KV namespace ID and route configuration.

### 3. Set the Discord Webhook Secret

```bash
wrangler secret put DISCORD_WEBHOOK_URL
# Paste your Discord webhook URL when prompted
```

### 4. Deploy

```bash
pnpm install
pnpm run deploy
```

## Endpoints

| Route | Description |
|-------|-------------|
| `/elvui` | The latest ElvUI zip. Tukui ties its links to the address that asked, so the zip passes through the Worker, which caches it for six hours |
| `/status` | `Online`, with the last check's result; 503 `Failing` when no check has worked for 13 hours |

Everything else is a 404. There is no public way to trigger a check: it runs every six hours, and
`pnpm run test-cron` runs it locally.

## When something fails

- Tukui down or answering nonsense: the check fails, shows in Cloudflare's metrics and on `/status`, and runs again in six hours. `/elvui` keeps serving the cached zip.
- The changelog missing or in a new format: the release is still posted, with a link instead of the changes. Long changelogs are cut at a whole line, with how many are left out.
- Discord busy: the post is tried three times. The version is only stored after Discord accepts it.
- An older version than the one posted is ignored, and changelog text can't ping anyone.

## Development

```bash
# Run locally
pnpm run dev

# Test cron trigger locally
pnpm run test-cron
```
