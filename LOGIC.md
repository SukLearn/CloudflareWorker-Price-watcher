# LOGIC: how Price Watcher works

Everything lives in one file, `src/worker.js` (about 2400 lines: roughly 1,800 of logic and comments, plus about 560 for the admin page). It has no npm packages and no build step. It only uses what the Workers runtime provides: `fetch`, `HTMLRewriter`, `crypto`, `Intl`, and the D1 binding.

Every change after the first version (the review pass, the hourly schedule, the Telegram bot, and the buttons/digest/reliability features) is listed in `effort-change.md`.

## 1. Big picture

```
                ┌──────────── Cloudflare Worker (src/worker.js) ────────────┐
 Cron trigger ──► scheduled() ─┬─ ensureSchema()  (once per isolate)        │
 (every 5 min)  │               ├─ runBatch() ──► checkProduct() ×N         │
                │               │                   ├─ extractText() ──fetch──► shop page
                │               │                   │   (fetchPage: retry once on 5xx/network)
                │               │                   ├─ analyzePrice(), priceProblem()
                │               │                   ├─ big drop? re-fetch to confirm
                │               │                   ├─ alert + buttons ──fetch──► Telegram API
                │               │                   └─ save (1 batch) ─────────► D1 database
                │               └─ dailyTasks(): flush held messages, 13:00 digest, clean-up
                │                                                           │
 Browser ───────► fetch() ──► route() ─┬─ GET /        → admin page (HTML)  │
                │                      ├─ /api/*  (Bearer ADMIN_TOKEN)      │
                │                      │   CRUD, test, check, run, bulk,    │
                │                      │   export, import                   │
 Telegram ──────►                      └─ POST /telegram (webhook secret)   │
 (commands and  │                          processUpdate() → runCommand()   │
  button taps)  │                          or handleButton() ──fetch─────────► Telegram API
                └───────────────────────────────────────────────────────────┘
```

A Worker module exports an object with two handlers:

- `fetch(request, env)`: runs for every HTTP request (the admin page and its API).
- `scheduled(controller, env, ctx)`: runs when the cron trigger fires.

`env` holds the bindings you configured: `env.DB` (D1), `env.ADMIN_TOKEN`, `env.TELEGRAM_BOT_TOKEN`, `env.TELEGRAM_CHAT_ID`, and the optional `env.TIME_ZONE`. The schedule, quiet hours and digest time aren't configurable: they are hardcoded in constants (§4, §8).

## 2. Why these technology choices

| Choice | Why |
|---|---|
| **Plain JavaScript, one file** | You can paste it into the dashboard editor, there's nothing to install or build, and you can copy the pattern for future workers. |
| **HTMLRewriter** | Cloudflare's built-in streaming HTML parser, written in Rust. It's much lighter than a DOM library such as cheerio or linkedom, which would blow the 10 ms CPU budget. It understands CSS selectors, which is how you naturally describe "element/class/id". |
| **Early cancel and size caps** | Downloading stops as soon as the element is read. If the selector never matches, it stops after 3 MB. If it matches a huge container, it stops after 500 characters. |
| **D1 (SQLite)** | The free plan allows 100k writes a day, and SQL makes history queries easy. KV was rejected because its free plan allows only 1,000 writes a day and has no queries. |
| **History only on change** | The `history` table grows only when a price actually changes, not on every check. |
| **Hourly checks, spread out** | Each product is checked once an hour. A 5-minute cron checks only due products, a few at a time and one after another, so the CPU time per run stays small and shops aren't all hit at once. |
| **`RETURNING *` on writes** | Writes return the updated row, so no extra SELECT is needed afterwards. |
| **Telegram Bot API** | One HTTPS POST and no SDK. |
| **Token in a header** | Simplest auth that works for one person. No accounts or sessions. |

## 3. Database

The worker creates and upgrades its own tables (§3.1). `schema.sql` contains the same definitions, for reference.

**`products`** has one row per watched product:

| Column | Meaning |
|---|---|
| `name, url, selector, attr, target_price` | What you typed in the form |
| `currency` | `GEL`, `USD` or `GBP`, or any other text as a plain label. `NULL` means "auto-detect": it's filled from the page on the first successful check (§6). |
| `active` | 1 = checked by cron, 0 = paused |
| `last_price, last_text` | Result of the last successful check (`last_text` is the raw text, useful for debugging) |
| `last_checked` | ISO time of the last attempt. Used to pick who goes next. |
| `last_error, fail_count` | Last failure message and how many failures in a row |
| `alert_price` | The price we last alerted at. It prevents repeated messages (§7). |
| `headers` | Optional JSON object of extra request headers for this shop, e.g. `{"Accept-Language":"ka"}` (§5.1) |

**`history`** has one row per price change: `product_id, price, raw_text, checked_at`. It has an index on `(product_id, checked_at)` for the History view.

The other tables are small:

| Table | Holds |
|---|---|
| `alerts` | One row per price alert sent (`product_id, price, sent_at`), for `/stats`, `/info` and the digest |
| `pending_messages` | Non-urgent messages held during quiet hours (§8.1) |
| `seen_updates` | Telegram `update_id`s already handled, so a re-delivered update runs once (§10.2) |
| `state` | Key/value: `last_digest` and `last_cleanup` (local dates) |

**There is deliberately no index on `products.last_checked`.** That column changes on every check, and D1 counts each index update as an extra written row, so the index would double the writes per check. The products table is small, so scanning it is trivial, and reads are 50× more plentiful than writes on the free plan. `schema.sql` contains `DROP INDEX IF EXISTS idx_products_due` to remove the index from databases created with the first version.

All times are stored as UTC ISO strings (`2026-12-19T19:36:06.148Z`), which also sort correctly as text.

### 3.1 Self-migration: `ensureSchema()`

Before the first database use, `ensureSchema()` calls `migrate()` once per isolate (the promise is memoized in a module variable, so later requests cost nothing):

1. One `batch` reads `sqlite_master` (existing tables and indexes) and `PRAGMA table_info(products)` (existing columns).
2. It builds a list of only what's missing: `CREATE TABLE` for each absent table in `TABLES`, the history index, `ALTER TABLE products ADD COLUMN headers TEXT` when an older database lacks it, and `DROP INDEX idx_products_due` (see above) if it's still there.
3. If the list isn't empty, it runs as one batch.

So a new database needs no `schema.sql`, and an upgrade needs no manual SQL. If migration fails (for example, the binding is missing), the memo is cleared so the next request tries again. It runs after the auth check for `/api/*`, at the start of each cron run, and in `processUpdate()` for Telegram. During testing, a first-version database was upgraded with its data intact, and an empty database was created from scratch.

## 4. The scheduled run: `runBatch()`

The schedule is hardcoded at the top of `worker.js`:

```js
const CHECK_EVERY_MIN = 60;                // each product once an hour
const CRON_EVERY_MIN = 5;                  // cron trigger "*/5 * * * *"
const SLOTS_PER_HOUR = 60 / 5;             // = 12 runs per hour
const MAX_PER_RUN = 20;                    // subrequest safety cap
```

Each 5-minute run does this:

1. In **one D1 round trip** (`batch`), it counts the active products and fetches the **due** ones:
   ```sql
   SELECT COUNT(*) AS n FROM products WHERE active = 1;
   SELECT * FROM products WHERE active = 1
     AND (last_checked IS NULL OR last_checked <= ?)  -- ? = now − 57.5 min
     ORDER BY last_checked ASC LIMIT 20;
   ```
   A product counts as due half a cron interval early (57.5 instead of 60 minutes). So a product checked at 10:00:03 is due at the 11:00 run instead of slipping to 11:05 every hour.
2. **How many to check:** `perRun = ceil(active / 12)`, capped at 20. With up to 12 products that's 1 per run, so the products of an hour are spread across its 12 runs about 5 minutes apart. With 36 products it's 3 per run.
3. **One after another:** the chosen products are checked in sequence (a `for … await` loop, not `Promise.all`), so two shops are never fetched at the same moment. Waiting on the network doesn't count as CPU time, so going sequential costs nothing on the free plan.
4. A JSON summary is logged (without the full product rows, to keep logs small).

The spreading comes about by itself. Products that start together (e.g. after a restore) are drained `perRun` at a time, so they end up in different 5-minute slots and keep them. Every check, successful or failed, sets `last_checked`, so a broken shop is retried after an hour, not every 5 minutes.

If the cron expression differs from `*/5 * * * *`, `scheduled()` logs a warning, because the per-run count assumes 12 runs an hour.

`scheduled()` wraps the work in `ctx.waitUntil(...)`, which tells the runtime to keep the worker alive until the work finishes. It runs three steps in order (`ensureSchema`, `runBatch`, `dailyTasks`), each in its own `try/catch`, so a failing digest can't stop the price checks or the other way round.

## 5. Checking one product: `checkProduct()`

```
extractText(url, selector, attr) ── not found / HTTP error / timeout ─┐
        │ text                                                        │
        ▼                                                             ▼
analyzePrice(text, product.currency) → { price, currency }      recordFailure():
        ▼                                                       fail_count + 1 (in SQL)
priceProblem(): no number? price ≤ 0? wrong currency? ── yes ──► 3rd in a row → ⚠️ (notifyLater)
        │ no                                                    24th → active = 0 + ⏸ (notifyLater)
        ▼
dropped ≥ 70 %? → fetch again; not the same price? ─── yes ───► "Suspicious drop … not confirmed"
        │ no / confirmed
        ▼
alert decision (§7) → maybe Telegram (with buttons) + INSERT alerts
        ▼
D1 batch: [INSERT history if price changed] + UPDATE products … RETURNING *
        ▼
had ≥ 3 failures before? → "✅ works again" (notifyLater)
```

The writes go in one `env.DB.batch()`, a single round trip that runs as a transaction. `RETURNING *` hands back the saved row, which the API returns, so creating a product needs no extra SELECT.

**The sanity re-fetch.** A drop of 70% or more (`SUSPICIOUS_DROP`) is more often a page glitch than a deal: a placeholder price, an "installments from 49 ₾" banner loaded in place of the price, or an A/B test. The page is then fetched a second time. The new price is accepted only if the second reading gives the same price. Otherwise the check is recorded as a failure with both numbers in the message, and nothing is alerted or stored. A real drop costs one extra fetch, rarely.

**Auto-pause.** `recordFailure()` increments `fail_count` and, in the same `UPDATE`, sets `active = CASE WHEN fail_count + 1 >= 24 THEN 0 ELSE active END`. Doing it in SQL means two overlapping checks can't skip the threshold. At exactly 24 a "⏸ paused automatically" message explains how to fix and resume. `updateProduct({active: true})` resets `fail_count` to 0, so a resumed product gets another 24 tries.

**Recovery message.** If the product had failed 3 or more times in a row (so you were warned), the first success sends "✅ <name> works again: <price> (after N failed checks)".

### 5.1 `extractText()`: finding the element

1. `fetchPage()` calls `fetch(url)` with browser-like headers, merged with the product's own `headers` (they win on a name clash), `cache: 'no-store'` (always a fresh page, never a cached copy) and a 15 s timeout (`AbortSignal.timeout`).
   - **Retry once:** if the request throws a network error, or the shop answers 5xx, it waits 3 s (`RETRY_DELAY_MS`) and tries once more. A **timeout is not retried**: it already used 15 s, and a bot command has about 30 s in total. 4xx answers (403 bot-block, 404) aren't retried either: they won't change in 3 s.
   - Any final status other than 2xx is an error.
2. It registers an HTMLRewriter handler for your selector:
   - The `element()` callback fires when an opening tag matches. Only the **first** match is used (the `found` flag).
     - If an **attribute** was given, the value is read with `getAttribute()` and the work is done.
     - Otherwise it sets `capturing = true` and registers `onEndTag()`. When the closing tag arrives, `done = true`. Void tags like `<meta>` have no end tag, so `onEndTag` throws. That's caught and treated as done.
   - The `text()` callback receives text chunks **including text from nested elements**. So for `<span class="price"><b>1 299</b> <i>₾</i></span>` the result is `1 299 ₾`. Once more than 500 characters are collected (the selector matched a big container such as `body`), it stops.
3. **Streaming and early stop.** `rewriter.transform(response)` returns a response whose body is parsed only as it's read. The code reads it chunk by chunk and, as soon as `done` is true, calls `reader.cancel()`. The rest of the page is never downloaded or parsed. It also counts bytes and gives up after **3 MB** if nothing matched, which caps CPU on huge pages.
4. HTMLRewriter gives **raw** HTML text, so `decodeEntities()` turns `&nbsp;`, `&pound;`, `&#8382;` (₾) and so on into real characters. It returns immediately if the text has no `&`. Whitespace is collapsed and the text is cut to 300 characters.

## 6. Prices and currencies

### 6.1 Supported currencies

| Code | Currency | Symbol | Recognised in page text | Displayed as |
|---|---|---|---|---|
| `GEL` | Georgian lari | ₾ | `₾`, `GEL`, `ლარი`, a standalone `ლ`, `Lari`/`lari`, `лари` | `1,299.50 ₾` (symbol after, Georgian style) |
| `USD` | US dollar | $ | `$`, `US$`, `USD` | `$1,299.50` |
| `GBP` | Pound sterling | £ | `£`, `&pound;`, `GBP` | `£1,299.50` |

- **The currency field** accepts the codes or common spellings: `gel`, `₾`, `lari`, `ლარი`, `$`, `usd`, `dollar`, `£`, `gbp`, `pound`, `sterling`, `pound sterling`. `normalizeCurrency()` turns them into the code. Any other text (e.g. `€`) is kept as a plain label: it's shown in messages but not checked against the page.
- **Codes inside words don't count.** `CURRENCY_IN_TEXT` uses lookarounds, so the "GEL" in "ANGEL" isn't a marker. Likewise a `ლ` inside a Georgian word such as "ელექტრონიკა" isn't one; only a standalone `ლ` or `ლარი` is.
- **Formatting** (`fmt()` in the worker and `money()` in the page) uses `toLocaleString('en-US')` for thousands separators. It shows 2 decimals only when the price has cents.

### 6.2 `analyzePrice(text, wanted)`: picking the price and its currency

1. **Join thousands groups** split by spaces or apostrophes, but only when exactly 3 digits follow: `1 299,99` → `1299,99` and `1'299` → `1299`. Text like `2 x 15` is left alone.
2. **Every number-like run is a candidate**: a digit followed by digits, `.` and `,` (`\d[\d.,]*`).
3. **Find currency markers** (the table above).
4. **Choose:**
   - With markers, the number **closest to a marker** wins. Ties go to the earlier number. So in `Save 20% now £15.99`, 15.99 is picked, not 20. If the product's currency is one of the three, markers of **that** currency are preferred: in `₾130 ($49)` a USD product gets 49 and a GEL product gets 130.
   - Without markers, the first number wins and `currency` is `null`. Many shops show the symbol as an icon or image; that's fine.
5. **`parseNumber()`** decides the decimal separator:
   - When both `.` and `,` appear, **the last one is decimal**: `1,299.99` → 1299.99 and `1.299,99` → 1299.99.
   - When only one kind appears, it's decimal **unless** it appears more than once or is followed by exactly 3 digits: `49,90` → 49.9, `1,299` → 1299, `1.234.567` → 1234567.
   - The result is rounded to cents.

The same parser reads the **target price** you type, so `1 200,00`, `$1,400` and `₾150` are all accepted.

Development tested 61 parser and formatting cases. They include all the earlier cases and Georgian, US and UK formats such as `1 299 ₾`, `₾ 1,299.00`, `49,90₾`, `ფასი: 2 499 ლარი`, `US$ 1,499.00`, `£1,299.99` and `GBP 75`.

One known ambiguity: a price with exactly 3 decimals, such as `0.500`, would be read as 500. Shops practically never show that.

### 6.3 `priceProblem()`: guards against false alerts

A parsed price is **rejected** (recorded as a failed check, with no alert and no history row) when:

| Situation | Why it matters |
|---|---|
| No number found | Nothing to compare |
| Price ≤ 0 | Out-of-stock pages often show `0.00`. That would have fired an alert. |
| The product's currency is GEL/USD/GBP and the page shows a **different** one of the three | Cloudflare fetches from its own data centres, often outside your country, and some shops switch currency by visitor location. Without this guard, `₾1,150` turning into `$415` would read as a huge price drop and send a false alert. |

**Auto-detect:** when the currency is left on *Auto-detect*, the first successful check stores what it found (`currency = COALESCE(currency, ?)`). From then on the guard protects that product too. If the shop really changed currency, edit the product.

The **Test selector** button runs the same checks and shows any problem as a WARNING line.

## 7. Alert decision: when to send Telegram

The aim is to message you **once** when the target is reached, again only if it gets **even cheaper**, and to reset when the price goes back up.

```
price <= target ?
 ├─ yes ─ alert_price is empty OR price < alert_price ?
 │         ├─ yes → send message; if sent OK → alert_price = price
 │         └─ no  → stay quiet (already told you about this price or lower)
 └─ no  ─ alert_price = NULL   (re-arm: the next drop below target alerts again)
```

This trace was checked during development with target ₾1,200:

| New price | Message | alert_price after |
|---|---|---|
| 1,299 → 1,250 | - (above target) | - |
| 1,150 | 📉 TV dropped price from 1,250 ₾ to 1,150 ₾ | 1150 |
| 1,150 | - (same) | 1150 |
| 1,100 | 📉 TV dropped price from 1,150 ₾ to 1,100 ₾ | 1100 |
| 1,300 | - (re-armed) | - |
| 1,190.50 | 📉 TV dropped price from 1,300 ₾ to 1,190.50 ₾ | 1190.5 |

Details:

- **The message format** comes from `alertMessage()`. When the old price was higher it's `📉 <name> dropped price from <old> to <new>`. Otherwise it's `🎯 <name> is now <new>`. That happens when the first check is already below target, or when you raise the target above the current price.
- **The record line:** one query reads the lowest price ever and the lowest of the last 90 days from `history` (before the new row is written). The second line is then `🏆 Lowest price ever!`, `Matches the lowest price ever (…)`, `Lowest in 90 days (lowest ever: …)`, or `Lowest ever: …`. Then come `Your target: …` and the URL.
- **Buttons:** the alert carries an inline keyboard from `productButtons(p, 'alert')`: 🔗 Open page (a URL button), and 🔄 Check now, 🕘 History, ⏸ Pause (callback buttons, §10.4). If Telegram refuses the message because of a button (for example a URL it won't accept), `notify()` sends the text alone; the alert matters more than its buttons.
- **Each alert sent** is stored in `alerts` (for `/stats`, `/info` and the digest).
- **If Telegram is down or slow** (10 s timeout), `alert_price` isn't updated, so the alert is retried on the next check.
- **Editing the target** resets `alert_price`, so the new target is evaluated fresh.
- **Failure warnings**: on exactly the 3rd failure in a row you get `⚠️ <name>: check failed 3 times in a row`. It isn't repeated on every later failure, and it resets after a success. The counter is incremented in SQL (`fail_count = fail_count + 1`), so two overlapping checks can't lose a count. Warnings, recovery and auto-pause messages go through `notifyLater()` (§8.1); **price alerts never do**.

## 8. Quiet hours, daily digest and clean-up

```js
const QUIET_FROM_HOUR = 23;  // non-urgent messages are held from 23:00 ...
const QUIET_TO_HOUR = 13;    // ... until 13:00
const DIGEST_HOUR = 13;      // daily summary
```

All three are in the local time of `TIME_ZONE`. `localNow(env)` uses `Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23' })` to get the local date (`2026-12-19`) and hour. An invalid zone name falls back to UTC instead of crashing.

### 8.1 Holding messages: `notifyLater()`

`isQuietHour(hour)` handles a window that crosses midnight (23 → 13 means `hour >= 23 || hour < 13`). During it, `notifyLater()` inserts the text into `pending_messages` instead of sending. Only three message types use it: failure warning, recovery, auto-pause. Price alerts and command replies call `notify()` / `sendTelegram()` directly, so they're never delayed.

### 8.2 `dailyTasks()`, after every cron batch

One batch reads `state` and the number of pending messages, so most runs cost one read and nothing else.

1. **Flush:** if it's not quiet and messages are waiting, `flushPending()` sends up to 50 in one message ("🌙 Held during quiet hours", each with its time), then deletes exactly those rows (`id <= last sent id`). If Telegram fails, they stay and go with the next run.
2. **Digest:** if it's not quiet, the hour is ≥ 13, and `state.last_digest` isn't today's local date, it sends `buildDigest()` and, **only if that worked**, stores today's date. So it comes once a day, with the first run at or after 13:00 (right after the flush), and a Telegram outage only delays it.
3. **Clean-up:** once per local date (`state.last_cleanup`), `cleanup()` deletes in one batch:
   - history rows older than 730 days, **except the newest row of each product** (a correlated `MAX(checked_at)` subquery). A product whose price hasn't changed in 2 years keeps its current price.
   - alerts older than 730 days;
   - `seen_updates` older than 2 days.

### 8.3 `buildDigest()`

One D1 batch:
- product counts;
- price changes of the last 24 h, from `CHANGES_SQL`, which pairs each history row with the previous price of the same product using the window function `LAG(price) OVER (PARTITION BY product_id ORDER BY checked_at)`;
- the 3 products with the lowest `last_price / target_price` (closest to target);
- active products with errors, plus auto-paused ones;
- the number of alerts in the last 24 h.

Long digests are split like any message (§10.6). `/digest` sends the same text at any time without touching `last_digest`.

## 9. HTTP API (used by the admin page)

Every `/api/*` request needs the header `Authorization: Bearer <ADMIN_TOKEN>`. Request bodies must be JSON objects.

| Method & path | Does |
|---|---|
| `GET /` | Admin page (no auth needed; it has no data in it) |
| `GET /api/products` | List all products |
| `POST /api/products` | Create `{name,url,selector,attr?,currency?,target_price?,headers?}`, check it immediately and return the saved row. **409** if the same URL + selector + attribute is already watched. |
| `PUT /api/products/:id` | Update any of those fields, or `{active:false}` to pause. Returns the row; 404 if missing. |
| `DELETE /api/products/:id` | Delete the product and its history; 404 if missing |
| `GET /api/products/:id/history?limit=200` | Price changes, newest first |
| `POST /api/products/:id/check` | Check this product now. Returns the result and the updated `product`. |
| `POST /api/test` | Try `{url,selector,attr,currency,headers}` without saving. Returns the text, price, detected currency and any warning. |
| `POST /api/bulk` | `{lines: [...]}`, at most 10 lines in `/add` format. Each is parsed, de-duplicated, probed and saved like `/add`. Returns one `{ok, line, product \| error}` per line. |
| `GET /api/export` | `{app, version, exported_at, products, history}`: everything, as JSON |
| `POST /api/import` | An export file. Adds products that aren't watched yet (same duplicate rule), maps their old ids to new ones, and inserts their history (the newest 5,000 rows at most), in batches of 50/100 statements. Returns `{added, skipped, invalid, history, truncated}`. |
| `POST /api/run` | Do what one cron run does: check the products that are due (often none) |
| `POST /api/telegram-test` | Send a test message |
| `POST /api/telegram-setup` | Register `<this origin>/telegram` as the bot's webhook and set the command menu (the **Connect Telegram bot** button) |
| `POST /telegram` | Telegram webhook. No admin token; it needs the webhook secret header instead (§10). |

**Validation** (`cleanInput`): the URL must be http(s), the name and selector must not be empty, and the target must contain a number. The selector is compiled with `new HTMLRewriter().on(selector)`, so an unsupported selector is rejected when you save, not later in cron. **Headers** (`cleanHeaders`) must be a JSON object of at most 2,000 characters, with valid header names (`[A-Za-z0-9-]`) and text values; curly quotes are straightened first. Changing the URL, selector, attribute, currency or headers clears old errors.

**Shared add path** (`addProduct`): `/add`, bulk add and nothing else use it. It runs `findDuplicate` (same `url`, `selector` and `IFNULL(attr,'')`), then `probe(…, withTitle, headers)`, then one batch inserting the product **and** its first history row (`last_insert_rowid()`).

**Auth** (`requireAuth` / `safeEqual`): both the given token and the real one are hashed with SHA-256 and compared with `crypto.subtle.timingSafeEqual`. That way the response time doesn't reveal how many characters were correct.

**Errors**: functions throw `httpError(status, message)`, and the top-level `fetch` turns that into `{"error": "..."}` with that status.

## 10. Telegram bot

Telegram can deliver every message you send the bot, and every button you tap, to a URL (a **webhook**). The worker receives them at `POST /telegram`, runs the command and replies with `sendMessage`. All commands reuse the same functions as the admin page (`probe`, `addProduct`, `checkProduct`, `updateProduct`, `deleteProduct`), so they behave identically.

### 10.1 Connecting: `setupTelegramBot()`

The admin page button calls `POST /api/telegram-setup`, which makes two Bot API calls:

- **`setWebhook`** with `url = https://<your worker>/telegram`, a `secret_token`, `allowed_updates: ["message", "callback_query"]` (`callback_query` = button taps; without it buttons do nothing, which is why existing installs must click the button once more), and `drop_pending_updates`.
- **`setMyCommands`** with `BOT_COMMANDS`, so Telegram shows the command menu (the "/" button) in your chat.

**The secret token is derived from `ADMIN_TOKEN`** (`SHA-256("telegram-webhook:" + ADMIN_TOKEN)`, first 48 hex characters), so there's no extra secret to manage. If you change `ADMIN_TOKEN`, click the button again.

### 10.2 Receiving: `handleTelegramUpdate()` and `processUpdate()`

1. **Check the secret.** Telegram sends the secret in the header `X-Telegram-Bot-Api-Secret-Token`. It's compared in constant time (`safeEqual`). A wrong secret gets **403**, so nobody else can post fake commands to `/telegram`.
2. **Check the chat.** Only messages and button taps from `TELEGRAM_CHAT_ID` are obeyed. Others are ignored silently (still 200, so Telegram doesn't retry). **Setup helper:** if `TELEGRAM_CHAT_ID` isn't set yet, the bot replies to the sender with their chat id, because `getUpdates` stops working once a webhook exists.
3. **Answer at once, work in the background.** The handler returns `200 ok` immediately and runs `processUpdate()` inside `ctx.waitUntil(...)`. Telegram re-sends updates that aren't answered quickly, so answering first prevents most duplicates.
4. **De-duplicate.** `processUpdate()` runs `INSERT OR IGNORE INTO seen_updates (update_id, …)`. If `meta.changes` is 0, the update was already handled (Telegram re-delivered it after a network problem), and it stops. This makes `/add` or `/remove` safe from running twice. One write per update; rows are cleaned after 2 days.
5. **Dispatch.** A message goes to `runCommand()` and its reply to `sendReply()`. A button tap goes to `handleButton()` (§10.4).

### 10.3 Parsing: `runCommand()` and `parseUrlSelector()`

- **Command format:** `^/(\w+)(@botname)?\s+(args)`. The `@botname` suffix that Telegram adds in groups is accepted. Unknown commands and plain text get "Unknown command, see /help".
- **IDs** (`needId`): `3` or `#3`.
- **URL and selector:** the first word is the URL; the rest is the selector, and for `/add` also the name.
  - If the text contains `|`, everything before it is the selector and everything after it is the name.
  - Otherwise the selector is the first word plus every following word that **looks like CSS** (`CSS_WORD`: it starts with `. # [ > : * ~ +`, or looks like `span.price` / `a[href]`). The first plain word starts the name. So `.box .price Samsung TV` → selector `.box .price`, name `Samsung TV`.
  - A trailing `@attr` on the selector means "read this attribute": `meta[itemprop=price]@content`.
  - Curly quotes from phone keyboards (`“ ” ‘ ’`) are turned into straight quotes (`straightQuotes`, also used for `/edit` values).
- **Replies** are a string, `{ text, buttons }`, or `null` (when the command already sent its own output, like `/export`). `sendReply()` handles all three; `buttons` become `reply_markup.inline_keyboard` on the last message part.

### 10.4 Buttons: `productButtons()` and `handleButton()`

A callback button carries a short string (`callback_data`, max 64 bytes) such as `check:7`. `productButtons(p, kind)` builds the rows:

- **alert:** `[🔗 Open page]` / `[🔄 Check now] [🕘 History] [⏸ Pause or ▶️ Resume]`
- **info** (also under `/add` and `/info`): the same, plus `[🗑 Remove]`

`handleButton()` first calls `answerCallbackQuery` (stops the loading clock on the button), then splits `action:arg`:

| Action | Does |
|---|---|
| `list:<page>` | Re-renders `/list` page N and **edits the same message** (`editMessageText`), so paging doesn't flood the chat |
| `info:<id>`, `check:<id>`, `hist:<id>`, `pause:<id>`, `resume:<id>` | Same as the matching command; the reply is a new message |
| `rm:<id>` | Asks "Remove #id name and its price history?" with **Yes, remove / Cancel** |
| `rmyes:<id>`, `cancel` | Removes or cancels, and edits the question message to show the outcome |

Unknown actions are ignored. Errors become `❌ …` replies, as for commands.

### 10.5 The commands

| Command | Implementation |
|---|---|
| `/start`, `/help` | Returns `HELP_TEXT` |
| `/test <url> <selector>` | `probe()`: one fetch, `analyzePrice`, `priceProblem`. Replies with the found text, price, currency and any warning. **No database access at all.** |
| `/add <url> <selector> [name]` | `addProduct()`: duplicate check ("Already watching this as #3 …"), then `probe(…, withTitle, headers)`. If the selector matched nothing, or the price is invalid, it replies with the reason and **saves nothing**. Otherwise one D1 batch inserts the product with the current price as baseline (`last_price`, `last_checked`) **and** its first history row (`last_insert_rowid()`), then replies with the ID and buttons. Without a name, the page `<title>` is used (captured in the same streaming pass, with the shop suffix after `\|` or a dash removed), falling back to the domain. |
| `/list [page]` | Products by ID, **10 per page**: status icon (✅ ok, ❌ error, ⏸ paused, ⏳ never checked), price, alert, last check ("12 min ago"), and the error text if any. One button per product opens its info card; ‹ Previous / Next › turn pages. |
| `/info <id>` | One D1 batch: the product, MIN/MAX/COUNT of its history, and COUNT/MAX of its alerts. Shows status (including "paused automatically after 24 failed checks"), prices, URL, selector, **header names only** (values can be cookies, so they never appear in the chat), last check and error. With buttons. |
| `/check` | `cmdCheckAll()`: active products, longest-unchecked first, **one after another**. It stops after 10 checks (`BOT_CHECK_MAX`) or 20 s (`BOT_CHECK_BUDGET_MS`), whichever comes first. The reply counts the products still not checked in the last hour, and a second `/check` continues with them. Alerts fire as usual. |
| `/check <id>` | `checkProduct()` for one product; replies with the price and 📉/📈 change |
| `/alert <id> below <price>` | `updateProduct({target_price})`. "below", "under", "at", "<=", "≤" or nothing are accepted, and the price goes through the normal parser (`₾1,200` works). This also resets `alert_price`, so the alert logic of §7 starts fresh. The reply warns if the price is already at or below the target. |
| `/alert <id> off` | Sets `target_price` to NULL (also `none`, `clear`, `remove`, `0`) |
| `/history <id>` | One D1 batch: the product, the last 15 history rows, and MIN/MAX price. Dates use `TIME_ZONE`, with UTC as the default and fallback. |
| `/edit <id> url\|selector\|headers <value>` | Builds the would-be product (current row + the change, through `cleanInput`), **probes it first**, and saves with `updateProduct` only if the selector finds a valid price. Then it runs `checkProduct` so the reply shows the fresh price. `headers off` clears them. |
| `/rename <id> <name>` | `updateProduct({name})`; the reply shows old → new |
| `/currency <id> GEL\|USD\|GBP\|auto` | `normalizeCurrency()` accepts the usual spellings; `auto` stores NULL, so the next check detects it again. Other values are refused here (the admin page still accepts free labels). |
| `/stats` | One D1 batch of 5 queries: product counts; ups and downs in 7 days (`CHANGES_SQL`); the biggest drop in 7 days as a percentage; alerts in 7 and 30 days; history size and start date. |
| `/digest` | `buildDigest()` (§8.3) |
| `/export` | Two CSV files sent with `sendDocument` (multipart `FormData`): `products-<date>.csv` (without the headers column) and `price-history-<date>.csv` (newest 10,000 rows). `toCsv()` quotes cells with `" , CR LF` and starts with a UTF-8 BOM, so Excel shows ₾ and Georgian correctly. |
| `/pause`, `/resume <id>` | `updateProduct({active})` |
| `/remove <id>` | `getProduct` (for the name in the reply), then `deleteProduct` (product and history) |

Errors from the shared functions (404 "Product not found", 400 validation messages) are turned into `❌ <message>` replies.

### 10.6 Long replies

`sendTelegram()` splits text into messages of at most 4,000 characters at line breaks (`splitMessage`); Telegram's limit is 4,096. During testing, `/list` with 62 products came out as 2 messages.

### 10.7 Why `/check` is capped

One Telegram message means one worker invocation. On the free plan that invocation has **10 ms CPU, 50 subrequests and about 30 s** of `waitUntil` time, all shared. Ten checks use at most 10 page fetches, up to 10 alerts and 1 reply, which is 21 subrequests. They're done in sequence and stop early at 20 s. The hourly cron (§4) remains the main mechanism. The same reasoning limits bulk add to 10 lines per request: the page sends longer lists in chunks.

## 11. Admin page

`PAGE_HTML` is a `String.raw` template literal, which keeps backslashes in the page's script as written. The script deliberately uses no backticks and no `${`, so it can't break the template. It's vanilla JS:

- The token is kept in `localStorage`. `api()` adds the header, and a 401 response logs you out.
- `render()` builds the table. **Every** value from the database, including formatted prices with their currency label, goes through `esc()` to prevent HTML injection. Rows at or below target are tinted green.
- **Currency** is a dropdown: *Auto-detect*, GEL, USD, GBP. When you edit an older product with a free-text label such as `€`, that label is added to the dropdown so it isn't lost.
- One click listener on the table handles all row buttons (Check / History / Edit / Pause / Delete) through `data-act` attributes.
- The same form is used for Add and Edit (`editingId`).
- `<link rel="icon" href="data:,">` stops the browser requesting `/favicon.ico` on every visit.
- **Connect Telegram bot** calls `/api/telegram-setup` (§10.1).
- **Search and sort** run in the browser on the already-loaded list (`visibleProducts()`), so they cost no requests. "Closest to target" sorts by `last_price / target_price`; "Problems first" by status, then failure count.
- **Bulk add** sends the textarea's lines 10 at a time to `/api/bulk` and prints each line's result as it comes back.
- **Export** downloads `/api/export` as a JSON file (a Blob link). **Import** reads a chosen file with `File.text()` and posts it to `/api/import`.
- **The history chart** (`drawChart()`) is a hand-built SVG, drawn when the History dialog opens:
  - a **step line**, because a price holds until the next change. Each change is a horizontal run, then a vertical jump; the last price extends to "now". It's 2px in the series blue (separate light/dark shades via `prefers-color-scheme`) over a 10% area wash.
  - **round y-axis ticks** (1, 2, 2.5 or 5 × 10ⁿ apart). The axis spans whole ticks, and the left margin is sized to the widest label.
  - recessive 1px gridlines. The **target** is a 1.5px dashed line in the secondary text colour, labelled "Target …" at its right end. An end dot with a 2px ring marks the current price.
  - **a crosshair and tooltip** that snap to the nearest change. The tooltip text is set with `textContent` and shows price, date and "▼/▲ from previous". The SVG is focusable: ← → step through changes for keyboard users. The table under the chart is its text alternative.
  - There's no legend, because there's only one series.
- Status shows **paused · N errors** for auto-paused products.

## 12. Free-tier limits and how the code stays under them

| Limit | How it's respected |
|---|---|
| 10 ms CPU per invocation | Streaming parser, early cancel, 3 MB and 500-character caps, and usually just 1 product per run. Waiting on the network does **not** count as CPU time. |
| 50 subrequests per invocation | Per product: 1 page fetch, plus at most 1 retry or confirmation fetch and 1 Telegram call. At most 20 products per run (hardcoded cap); with the usual 1-2 per run this is far below 50. `dailyTasks` adds at most 2 Telegram calls. |
| 100k requests/day | The 5-minute cron is 288 runs a day. Runs with nothing due do one cheap D1 query and stop. |
| 5 cron triggers per account | Uses 1. Add more products, not more workers. |
| D1 100k writes/day | 1 row per check (2 when the price changed). There's no index on the frequently updated column. 10 products checked hourly is about 240 writes a day. Each Telegram update adds 1 (`seen_updates`). |
| D1 5M reads/day | One small table scan per run, plus 1 read for `dailyTasks`. The migration check runs once per isolate, not per request. |

## 13. Limitations (by design, to stay lightweight)

- **No JavaScript execution.** Prices rendered client-side can't be seen unless the page also has them in a meta tag or the HTML.
- **Bot protection** (403/503, captchas) can't be bypassed.
- **Only the first matching element** is read. With "was £20, now £15" in one element, both numbers are next to a £ and the first wins, so point the selector at the inner element that holds the current price.
- **Only GEL, USD and GBP are detected** in text. Other currencies still work as plain labels, but without the mismatch guard.
- **The `+` and `~` selectors** aren't supported by HTMLRewriter.
- **Quiet hours and digest time** are constants, not settings, as you asked for hardcoded behaviour.
- **Export JSON** returns all history in one response. With normal use (price changes are rare) that's a few thousand rows. With hundreds of products changing daily for years, the free plan's CPU limit could be reached; then use `/export` (capped at 10,000 rows) or the D1 console.

## 14. Ideas for extending

`IDEAS.md` marks what's done and keeps the rest. A few that fit the current code easily:

- **Notify on any change**, not just the target: send in `checkProduct` when `changed` is true.
- **More currencies**: add an entry to `CURRENCIES`, `CURRENCY_ALIASES` and a group to `CURRENCY_IN_TEXT`, plus the page's `CUR` map and dropdown.
- **Another new column**: add it to `TABLES.products` and to `ADDED_PRODUCT_COLUMNS`; `migrate()` adds it to existing databases.
