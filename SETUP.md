# Price Watcher: setup guide

This guide assumes you have never used Cloudflare Workers before. It takes about 15 minutes.

There are two ways to deploy. Pick one:

- **Option A: Dashboard only (recommended for the first time).** You only need a browser and you copy-paste one file.
- **Option B: Wrangler CLI.** Use this from a terminal if you want to manage many workers the same way later.

Both need **Part 1 (Telegram)** first.

---

## What you get

- A web page at `https://price-watcher.<your-subdomain>.workers.dev` where you add products: a name, a URL, a CSS selector and a target price.
- **Each product is checked once an hour** (hardcoded). The checks are spread out: a cron job runs every 5 minutes and checks only the products whose hour is up, so with up to 12 products they are checked one at a time, about 5 minutes apart. Every price **change** is stored in a database.
- A Telegram message when a price reaches your target, for example:
  `📉 Headphones XYZ dropped price from 1,250 ₾ to 1,150 ₾`
- Built-in support for **GEL (Georgian lari, ₾)**, **USD ($)** and **GBP (pound sterling, £)**.
- **Telegram commands with buttons**: add, test, list, info, check, alert, history, edit, rename, currency, pause, resume, remove, stats, digest and export, straight from the chat (see [Telegram commands](#telegram-commands)).
- **A daily summary at 13:00** and **quiet hours from 23:00 to 13:00** for non-urgent messages. Price alerts always come at once (see [Quiet hours and the daily summary](#quiet-hours-and-the-daily-summary)).
- **Self-care**: a broken product is paused after a day of failures, short network hiccups are retried, a huge drop is confirmed before it alerts, and very old history is cleaned up.
- **Admin page extras**: a price chart, search and sort, bulk add, and JSON export/import (backup or moving to a new account).

## Files

| File | What it is |
|---|---|
| `src/worker.js` | The whole application: one file, no dependencies |
| `schema.sql` | The database tables, for reference (the worker creates them by itself) |
| `wrangler.toml` | Config, only used by Option B |
| `LOGIC.md` | Explanation of how the code works |
| `IDEAS.md` | Ideas for further features |
| `effort-change.md` | Log of the review and later changes |

## Free-tier budget (verified December 2026)

| Limit (Workers Free) | Value | What it means here |
|---|---|---|
| CPU time per cron run | 10 ms | Each run checks only the few products that are due (usually 1) |
| Subrequests per run | 50 | At most 20 products per run (enforced in code) |
| **Cron triggers per account** | **5** | **Shared by ALL your workers.** This worker uses 1. |
| Requests per day | 100,000 | The 5-minute cron is 288 runs a day: not a concern |
| D1 writes per day | 100,000 | Each check is about 1-2 writes; a bot message about 1-3 |
| D1 storage | 5 GB | History rows are tiny; you won't reach it |

> Because the cron limit is **5 per account**, don't plan one worker per product. One Price Watcher handles many products: add them all here.

---

## Part 1: Create the Telegram bot (5 min)

1. In Telegram, open a chat with **@BotFather** (it has a blue check mark).
2. Send `/newbot`, choose a display name, then a username ending in `bot`.
3. BotFather replies with a **token** like `7123456789:AAH...`. Save it. This is your `TELEGRAM_BOT_TOKEN`.
4. Open a chat with **your new bot** and press **Start** (or send any message). A bot can't message you until you've written to it.
5. Get your chat id **now, before connecting the bot to the worker** (afterwards this page stops working). In a browser, open
   `https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates`
   (replace `<YOUR_TOKEN>` and keep the word `bot` in front). Find `"chat":{"id":123456789,...`.
   That number is your `TELEGRAM_CHAT_ID`.
   If you see `"result":[]`, send your bot another message and reload the page.
   (If you skip this: once the bot is connected and `TELEGRAM_CHAT_ID` isn't set yet, the bot replies to any message with your chat id.)

Also think of an **admin token**: a long random password for the web page. On Linux you can generate one with:
```
openssl rand -hex 24
```

---

## Option A: Dashboard only

Cloudflare renames dashboard menus from time to time. If a label doesn't match exactly, look for the closest one.

### A1. Create an account
Sign up at <https://dash.cloudflare.com/sign-up>. It's free; no credit card and no domain needed.

### A2. Create the database (D1)
1. In the left menu go to **Storage & databases → D1 SQL database** and click **Create database**.
2. Name it `price-watcher` and click **Create**.
That's all. You don't need to create tables: the worker creates them itself on first use.
(If you prefer to see them right away, open the database's **Console** tab, paste the contents of `schema.sql` and click **Execute**. It's safe either way.)

### A3. Create the worker
1. In the left menu go to **Compute (Workers) → Workers & Pages → Create**.
2. Choose **Start with Hello World** (or "Create Worker"). Name it `price-watcher` and click **Deploy**.
3. Click **Edit code**.
4. Delete everything in the editor and paste the entire contents of `src/worker.js`.
5. Click **Deploy** (top right).

It won't work yet, because it still needs the database and the secrets.

### A4. Connect the database
1. Open your worker and go to **Settings → Bindings → Add binding → D1 database**.
2. Set **Variable name** to `DB` (exactly that, in capitals).
3. Set **D1 database** to `price-watcher`.
4. Click **Add binding** / **Deploy**.

### A5. Add the secrets and settings
In your worker, go to **Settings → Variables and Secrets → Add**:

| Type | Name | Value |
|---|---|---|
| Secret | `ADMIN_TOKEN` | your long random password |
| Secret | `TELEGRAM_BOT_TOKEN` | the token from BotFather |
| Secret | `TELEGRAM_CHAT_ID` | your chat id number (the bot obeys only this chat) |
| Text | `TIME_ZONE` | **recommended**: `Asia/Tbilisi` (for Georgia). Quiet hours, the 13:00 summary and all dates use it. Without it, UTC is used, which is 4 hours behind Tbilisi, so the summary would come at 17:00 Tbilisi time. |


Click **Deploy** after adding them.

### A6. Add the schedule (cron)
1. In your worker, go to **Settings → Trigger events (Triggers) → Add → Cron trigger**.
2. Enter exactly **`*/5 * * * *`** (every 5 minutes) and click **Add**.

Use exactly this expression. The "once an hour per product" schedule is built into the code and assumes a 5-minute cron. If the cron is different, the worker logs a warning. Running every 5 minutes doesn't mean every product is checked every 5 minutes: most runs check one product or none.

Now continue with **Using the app** below.

---


## Using the app

1. Open `https://price-watcher.<your-subdomain>.workers.dev`. The exact URL is shown on the worker's overview page.
2. Enter your **ADMIN_TOKEN** and click **Unlock**. It is remembered in that browser.
3. Click **Test Telegram**. You should get a message within seconds.
4. Click **Connect Telegram bot** (once). This tells Telegram to deliver your commands to this worker and adds the command menu to the chat. Then send `/help` to your bot.
5. Add a product here, or with `/add` in Telegram:
   - **Name**: anything; it appears in the Telegram message.
   - **Page URL**: the product page.
   - **CSS selector**: what to look for (see below).
   - **Attribute**: leave it empty to read the element's text. Fill it in to read an attribute instead (e.g. `content`).
   - **Target price**: you're alerted when the price is **at or below** this.
   - **Currency**: *Auto-detect from page* (default), **GEL**, **USD** or **GBP**. See [Currencies](#currencies).
   - **Extra request headers**: usually empty. Some shops show another language or currency unless the request says what it wants. Then enter JSON such as `{"Accept-Language": "ka"}` or `{"Cookie": "currency=GEL"}`. Header names are shown in `/info`, but the values never are, so a cookie isn't revealed in the chat.
6. Click **Test selector** first. It shows the text found and the parsed number. If both look right, click **Add product**. The product is checked immediately to get a starting price.
   Adding the same URL with the same selector twice is refused ("Already watching this as #3 …").

### Admin page features
- **Search and sort**: type in the search box to filter by name or URL. Sort by name, price, closeness to the target, problems first, or least recently checked.
- **History**: click **History** on a product. You get a chart of the price over time (with your target as a dashed line) and the list of changes below it. Hover the chart, or click it and use the ← → keys, to read each change.
- **Bulk add**: open **Bulk add** and paste one product per line in the same format as Telegram's `/add` (`url selector name`). Each line is tested first; only working lines are saved, and the result is shown line by line. Large lists are sent 10 lines at a time.
- **Export JSON**: downloads all products and their price history in one file. Keep it as a backup.
- **Import JSON**: adds the products and history from an export file, for example on a new Cloudflare account. Products you already watch (same URL and selector) are skipped, so importing twice does no harm.
- Status **paused · 24 errors** means the product was paused automatically (see [Quiet hours and the daily summary](#quiet-hours-and-the-daily-summary)).

### Finding the selector
1. Open the product page in Chrome or Firefox, right-click the price and choose **Inspect**.
2. Look at the highlighted HTML, e.g. `<span class="price-now" id="main-price">1 299 €</span>`.
3. Write the selector:

| You see | Selector |
|---|---|
| `id="main-price"` | `#main-price` |
| `class="price-now"` | `.price-now` |
| `<span class="price-now">` | `span.price-now` |
| a price inside `<div class="product">` | `.product .price-now` |
| `data-test="price"` | `[data-test="price"]` |
| `<meta itemprop="price" content="1299">` | selector `meta[itemprop="price"]`, attribute `content` |
| `<meta property="product:price:amount" content="1299">` | selector `meta[property="product:price:amount"]`, attribute `content` |

- Only the **first** matching element is used, so make the selector specific enough.
- Supported: tag, `.class`, `#id`, `[attr]`, `[attr="x"]`, descendant (`a b`), child (`a > b`), `:nth-child()`, `:first-child`, `:not()`. **Not supported:** `+` and `~`.
- If several numbers are in the element (e.g. "was 20, now 15"), point the selector at the inner element that holds only the current price.

### "Selector matched nothing", but I can see the price in the browser?
The worker reads the raw HTML; it doesn't run JavaScript. Press **Ctrl+U** (view source) on the page and search for the price:
- **Found in the source** → your selector is wrong. Adjust it.
- **Not in the source** → the site loads the price with JavaScript. Look in the source for a `<meta itemprop="price"` or `product:price:amount` tag instead (many shops have one for Google). Without one, that site can't be monitored by this lightweight worker.
- **HTTP 403 / 503** → the site blocks bots (common on Amazon and some big shops). This can't be fixed from a free worker.

### Currencies
Three currencies are supported: **GEL** (Georgian lari, ₾), **USD** (US dollar, $) and **GBP** (pound sterling, £).

- **Recognised in page text:** `₾`, `GEL`, `ლარი`, `ლ`, `Lari`, `лари` for lari; `$`, `US$`, `USD` for dollars; `£`, `GBP` for pounds. Georgian (`1 299,00 ₾`), US (`$1,299.00`) and UK (`£1,299.00`) number formats all work.
- **Messages** use each currency's usual style: `1,150 ₾`, `$1,349`, `£79.50`.
- **Auto-detect** (the default) takes the currency from the page on the first check and remembers it. If the page later shows a **different** currency, the check is marked as an error and **no alert is sent**. Cloudflare's servers are often abroad, and some shops then show prices in another currency, which would otherwise look like a big price drop.
- If the shop shows the symbol as an icon, nothing is detected. Then choose the currency yourself, so messages show the right symbol.
- **Test selector** shows the detected currency and warns about a mismatch before you save.
- You can type the target price in any common format: `1200`, `1 200,00`, `1,200.00`, `₾1200`.

### Telegram commands
After **Connect Telegram bot** (step 4 above), you can manage everything from the chat. The bot answers only your own chat (`TELEGRAM_CHAT_ID`); messages from anyone else are ignored.

**Buttons:** price alerts come with **🔗 Open page · 🔄 Check now · 🕘 History · ⏸ Pause** buttons. `/list` has one button per product, which opens its info card, plus **‹ Previous / Next ›** when you have more than 10 products. `/info`, `/add` and those cards have the same buttons plus **🗑 Remove**, which asks "Yes, remove / Cancel" first.

| Command | What it does |
|---|---|
| `/start`, `/help` | Shows the list of commands with examples |
| `/test <url> <selector>` | Fetches the page once and replies with the value found. **Saves nothing**, so use it to try selectors until you find the right element. |
| `/add <url> <selector> [name]` | Validates the input and fetches once to confirm the selector works. Only then does it save the product, with the current price as its baseline, and reply with its ID and price. Without a name, the page title is used. If you already watch that URL with that selector, it says so and saves nothing. |
| `/list` | All products, 10 per page: ID, name, current price, alert, status, last check. Tap a product for its card. |
| `/info <id>` | Everything about one product: status, price, lowest and highest ever, alerts sent, URL, selector, header names, last error. Comes with buttons. |
| `/check` | Checks products now instead of waiting for the hour: up to **10 per message**, longest-unchecked first. With more products, send `/check` again to continue. |
| `/check <id>` | Checks one product now |
| `/alert <id> below <price>` | Notifies you when the price is **at or below** that price. `/alert 3 1200` and `/alert 3 below ₾1,200` work too. |
| `/alert <id> off` | Removes the alert |
| `/history <id>` | The last 15 price changes (📉/📈), plus the lowest and highest price ever |
| `/edit <id> selector <new>` | Fixes a product after the shop changed its page. The new selector is **tested first** and saved only if it finds a price; then the product is checked. `@attr` works here too. |
| `/edit <id> url <new>` | Same, for a new page address |
| `/edit <id> headers <json>` | Sets extra request headers, e.g. `{"Accept-Language":"ka"}`. `/edit <id> headers off` removes them. |
| `/rename <id> <new name>` | Changes the name shown in messages |
| `/currency <id> GEL\|USD\|GBP\|auto` | Sets the currency. `auto` detects it from the page again on the next check. |
| `/stats` | Products (active, paused, with errors, with alerts), price changes and the biggest drop in the last 7 days, alerts sent, history size |
| `/digest` | The daily summary, right now |
| `/export` | Sends two CSV files: products, and the price history (the newest 10,000 changes). They open correctly in Excel, including ₾ and Georgian text. |
| `/pause <id>`, `/resume <id>` | Stops or restarts the hourly checking of one product |
| `/remove <id>` | Deletes the product and its history, and confirms |
| anything else | "Unknown command, see /help" |

**Selector tips for chat:**
- **Spaces:** a selector may contain spaces: `/add https://shop.ge/tv .box .price Samsung TV`. The words that look like CSS (`.x`, `#x`, `[x]`, `>`, `span.x`) are the selector, and the first plain word starts the name. If that's ambiguous (e.g. `div span`), put `|` before the name: `/add https://shop.ge/tv div span | Samsung TV`.
- **Attributes:** to read an attribute instead of text, end the selector with `@name`, e.g. `meta[itemprop=price]@content`.
- **Quotes:** curly quotes from phone keyboards (“ ”) are fixed automatically.
- **IDs:** IDs are shown by `/list`. `#3` and `3` both work.

**Price alerts** look like this:
```
📉 Samsung TV dropped price from 1,299 ₾ to 1,150 ₾
🏆 Lowest price ever!
Your target: 1,200 ₾
https://shop.ge/tv
```
When it isn't a record, the second line says `Lowest ever: 1,099 ₾` instead (or `Lowest in 90 days`, when the history is long).

**Why is `/check` limited to 10?** One Telegram message gets one worker run, and on the free plan a run has 10 ms CPU, 50 subrequests and about 30 seconds of background time. Ten checks fit safely. The hourly automatic checks cover everything else.

### Quiet hours and the daily summary
Both use your `TIME_ZONE` (set it, see A5 / B4).

**Quiet hours, 23:00 to 13:00.** Messages that aren't urgent are held during this time and delivered together at 13:00, under the title "🌙 Held during quiet hours". These are:
- ⚠️ "check failed 3 times in a row" warnings
- ✅ "works again" messages after a product recovers
- ⏸ "paused automatically" notices

**Never held:** price alerts (a deal may not last until 13:00), and replies to your own commands and buttons.

**Daily summary at 13:00**, right after the held messages. "📰 Daily summary" lists:
- how many products are watched;
- every price change in the last 24 hours, with the percentage;
- the 3 products closest to their target;
- products with problems;
- how many alerts were sent.

Send `/digest` to get it at any time. (It comes with the first cron run at or after 13:00, so up to 5 minutes later.)

**Automatic care:**
- **Auto-pause:** after **24 failed checks in a row** (about a day), a product is paused and you get a message telling you how to fix it (`/edit <id> selector …`, then `/resume <id>`). Resuming resets the error count.
- **Retry:** a network error or a server error (HTTP 5xx) is retried once after 3 seconds before it counts as a failure. Timeouts aren't retried.
- **Huge drops are double-checked:** if the price falls by **70% or more**, the page is fetched a second time. The new price is accepted only if the second fetch shows it too; otherwise the check is marked "Suspicious drop … not confirmed" and no alert is sent. This protects against pages that briefly show a wrong number.
- **Clean-up**, once a day: price changes older than **2 years** are deleted, except the newest one per product, which is its current price.

The times are fixed in the code: `QUIET_FROM_HOUR`, `QUIET_TO_HOUR` and `DIGEST_HOUR` at the top of `src/worker.js`.

### Viewing the data
- **In the app**: click **History** on a product for a chart and the list of changes. **Export JSON** downloads everything.
- **In Telegram**: `/history <id>`, `/info <id>`, `/stats`, or `/export` for CSV files.
- **In the dashboard**: open **D1 → price-watcher → Console** and run SQL, e.g.
  ```sql
  SELECT p.name, h.price, h.checked_at
  FROM history h JOIN products p ON p.id = h.product_id
  ORDER BY h.checked_at DESC LIMIT 100;
  ```
- **Logs**: open your worker → **Logs / Observability** (or `npx wrangler tail`). Each cron run logs a JSON summary.

### How many products, how often?
**Every product is checked once an hour.** This is hardcoded (`CHECK_EVERY_MIN = 60` in `src/worker.js`), and there is nothing to configure.

The cron runs every 5 minutes, which gives 12 runs per hour. Each run checks only products whose last check was about an hour ago, and it checks just enough of them to cover everyone within the hour, one after another:

| Active products | Checked per 5-minute run | Each product checked |
|---|---|---|
| 1-12 | 1 (about 5 min apart) | every hour |
| 13-24 | 2 | every hour |
| 36 | 3 | every hour |
| up to 240 | up to 20 | every hour |
| more than 240 | 20 (the cap) | less often than hourly |

- **New products** are checked once immediately when you add them. After that they get their own slot in the hour.
- **Failed checks** are also retried after an hour, so a broken shop isn't hammered.
- The **Check** button checks a product at once and restarts its hour from that moment.
- **Run due checks** does what one cron run does. It says "Nothing due" when every product was checked within the last hour.

---

## Troubleshooting

| Problem | Fix |
|---|---|
| `ADMIN_TOKEN secret is not set` | Step A5 / B4. Deploy again after adding secrets. |
| `D1 binding "DB" is missing` | Step A4. The variable name must be exactly `DB`. |
| `no such table: …` | Should not happen: the worker creates its tables. Check that the binding (A4) points to the right database, and that the code is the current version. |
| Test Telegram → `chat not found` | You haven't pressed **Start** in your bot's chat, or the chat id is wrong. |
| Test Telegram → `Unauthorized` | Wrong bot token. |
| "error x3" and a ⚠️ Telegram message | Three failed checks in a row. Check the product's error text and use **Test selector**. |
| Price parsed wrong | Use **Test selector** to see the raw text, then target a more specific element. |
| `Page shows USD, but this product is set to GEL` | The shop showed another currency to Cloudflare's server (often based on location). No alert is sent. If it persists, look for a currency switch in the URL (e.g. `?currency=GEL`) or a `meta` price tag. If the shop really changed currency, edit the product. |
| `Price is 0 (out of stock…)` | The page shows 0, usually because the item is out of stock. It recovers by itself when the price returns. |
| `Selector matched nothing in the first 3 MB` | The page is huge and the element wasn't in the first 3 MB. Use a selector for something nearer the top (e.g. a `meta` tag). |
| Forgot admin token | Set a new `ADMIN_TOKEN` secret, deploy, and log in again. Then click **Connect Telegram bot** again: the bot's webhook secret is derived from the admin token. |
| Bot doesn't answer commands | Click **Connect Telegram bot** in the admin page (again after changing `ADMIN_TOKEN`). Check that `TELEGRAM_CHAT_ID` is your chat. In Cloudflare **Logs**, look for errors. |
| Bot answers "Your chat id is …" | `TELEGRAM_CHAT_ID` isn't set. Save that number as the secret and deploy. |
| `Telegram needs an https:// address` | Click **Connect Telegram bot** on the deployed `https://…workers.dev` page, not a local copy. |
| `/check` says "N product(s) not checked in the last hour" | Free-plan limit of 10 per message. Send `/check` again. |
| Buttons do nothing (they show a loading clock) | Click **Connect Telegram bot** again. Versions before the buttons didn't ask Telegram to deliver button presses. |
| The summary comes at the wrong hour, or warnings come at night | Set `TIME_ZONE` (e.g. `Asia/Tbilisi`) and deploy. An invalid name falls back to UTC. |
| A product shows **paused** that you didn't pause | It failed 24 checks in a row. See `/info <id>` for the last error, fix it with `/edit`, then `/resume`. |
| `Suspicious drop … not confirmed` | The page showed a 70%+ lower price once, but not on the second fetch. Nothing is needed; the next check normally works. If it repeats, the page is unstable: try a more specific selector. |
| A shop shows the wrong language or currency | Add extra headers: `/edit <id> headers {"Accept-Language":"ka"}`, or a cookie the shop uses for its currency choice. |
| `Already watching this as #…` | That URL and selector are already a product. Use `/edit` or `/rename` on it instead. |

## Updating an existing deployment
When `worker.js` or `schema.sql` changes (for example after the review described in `effort-change.md`):

0. **From a version with `MAX_PER_RUN` or a 30-minute cron:** change the cron trigger to `*/5 * * * *` (Settings → Trigger events → edit). You can delete the `MAX_PER_RUN` variable; it is no longer used.
1. **Database:** nothing to do any more. The worker adds new tables and columns by itself on its first run (it keeps your data). Running `schema.sql` again is still safe if you want to.
2. **Code:** paste the new `src/worker.js` in **Edit code** and click **Deploy** (Option A), or run `npx wrangler deploy` (Option B).

Your products, history, secrets, binding and cron stay as they are.

3. **First time with Telegram commands, or coming from a version without buttons:** open the admin page and click **Connect Telegram bot** once. This is needed for the buttons: Telegram only delivers button presses to bots that asked for them.
4. **Set `TIME_ZONE`** if you haven't (A5 / B4), so quiet hours and the 13:00 summary use your local time.

## Security notes
- The page itself is public, but it contains no data. Every `/api/*` call needs the admin token.
- The token is stored in your browser's localStorage. Use **Log out** on shared computers.
- Keep the bot token secret. If it leaks, send `/revoke` to @BotFather, update the secret, and click **Connect Telegram bot** again.
- `/telegram` only accepts requests carrying the secret that Telegram got from **Connect Telegram bot**, and the bot obeys only `TELEGRAM_CHAT_ID`. Anyone else who finds your bot gets no reply. Each Telegram update is handled once, even if Telegram delivers it twice.
- Extra request headers can hold a shop cookie. They are stored in your D1 database and included in **Export JSON**, so treat export files as private. `/info` and the admin list show only that headers exist (and their names), never the values. The product CSV from `/export` leaves them out.
