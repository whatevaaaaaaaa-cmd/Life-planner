# Life Planner service: reminders and meal estimates

A small Cloudflare Worker that does two things for the Life Planner app:

- **Daily reminders.** Each phone saves its reminder time here. At that time the service sends an empty push, and the phone shows "A few minutes for your goals, habits or journal today?". No planner entries are stored or sent.
- **Meal estimates.** The app sends a meal photo, the service asks Claude for estimated calories, protein, carbs and fat, and sends the numbers back. Photos are passed straight through and never stored. There is a daily limit per device (40) and in total (300) to keep costs low; change them in `wrangler.toml`.

The service makes its own reminder keys the first time it runs, so there are no keys to copy by hand.

## Setting it up from your phone

You need a free Cloudflare account, and an Anthropic account with billing if you want meal estimates. Everything below works in a phone browser.

### 1. Cloudflare

1. Sign up at dash.cloudflare.com.
2. Open **Workers & Pages** once. If it asks you to choose a workers.dev subdomain, pick one (for example your name).
3. Copy your **Account ID**. It is on the Workers & Pages overview page, on the right.
4. Go to **Storage & Databases → KV** (also called Workers KV), choose **Create a namespace**, name it `life-planner-subs`, and copy its **ID**.
5. Go to **My Profile → API Tokens → Create Token**, choose the **Edit Cloudflare Workers** template, keep the defaults, create it and copy the token. It is shown only once.

### 2. Anthropic (for meal estimates)

1. Sign in at console.anthropic.com and add a little billing credit.
2. Go to **API Keys → Create Key**, name it `life-planner`, and copy the key. It is shown only once.

Skip this part if you only want reminders. You can add the key later.

### 3. GitHub

In the Life-planner repository, go to **Settings → Secrets and variables → Actions → New repository secret** and add:

| Name | Value |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | the Cloudflare token |
| `CLOUDFLARE_ACCOUNT_ID` | the Account ID |
| `KV_NAMESPACE_ID` | the KV namespace ID |
| `ANTHROPIC_API_KEY` | the Anthropic key (optional) |

### 4. Deploy

Go to **Actions → Deploy reminder and meal service → Run workflow**. When it finishes with a green tick, open the run and find the address ending in `workers.dev` in the "Deploy to Cloudflare" step. Send that address to Claude, who will connect the app to it.

Later changes to the service deploy by themselves whenever they reach `main`.

## Checking it works

Open the service address in a browser. It shows `{"ok":true,"reminders":true,"estimates":true}`. `estimates` is `false` until the Anthropic key is saved.

## Running the tests on a computer

```
node reminder-worker/test/test.mjs
```

## Deploying from a computer instead

```
cd reminder-worker
npx wrangler login
npx wrangler kv namespace create SUBS        # put the id in wrangler.toml
npx wrangler deploy
npx wrangler secret put ANTHROPIC_API_KEY    # optional, for meal estimates
```
