/**
 * Price Watcher: a tiny Cloudflare Worker that watches product prices.
 *
 *  - Schedule (hardcoded): every product is checked once an hour. The cron trigger fires every
 *    5 minutes and each run checks only the products whose hour is up, one after another,
 *    so checks are spread over the hour instead of all at once.
 *  - Each check downloads the page, finds your CSS selector with HTMLRewriter (streaming,
 *    stops as soon as the element is read), parses the price and stores it in D1.
 *  - When the price reaches your target, a Telegram message with buttons is sent.
 *  - Quiet hours 23:00-13:00 hold non-urgent messages; a daily digest comes at 13:00.
 *  - GET / serves a small admin page; /api/* is protected by the ADMIN_TOKEN secret.
 *  - POST /telegram receives bot commands and button presses from your chat only.
 *  - Currencies: GEL (Georgian lari, ₾), USD ($) and GBP (pound sterling, £) are recognised
 *    in page text, formatted in messages, and guarded against silent currency switches.
 *  - The worker creates and upgrades its own database tables (ensureSchema).
 *
 * Bindings / settings (see SETUP.md):
 *   DB                  D1 database (required)
 *   ADMIN_TOKEN         secret, password for the admin page (required)
 *   TELEGRAM_BOT_TOKEN  secret, from @BotFather
 *   TELEGRAM_CHAT_ID    secret or variable, your chat id (the only chat the bot obeys)
 *   TIME_ZONE           variable for quiet hours, digest and dates, e.g. Asia/Tbilisi (default UTC)
 *   Cron trigger        every 5 minutes (the expression is EXPECTED_CRON below)
 *
 * The code is explained in LOGIC.md.
 */

// ---- Schedule (hardcoded) ----
const CHECK_EVERY_MIN = 60; // each product is checked once an hour
const CRON_EVERY_MIN = 5; // the cron trigger must be "*/5 * * * *"
const EXPECTED_CRON = '*/5 * * * *';
const SLOTS_PER_HOUR = CHECK_EVERY_MIN / CRON_EVERY_MIN; // 12 runs share the work of one hour
const MAX_PER_RUN = 20; // 1 page + at most 1 Telegram call each → stays under 50 subrequests
// ---- Quiet hours and daily digest (hardcoded, local time of TIME_ZONE) ----
const QUIET_FROM_HOUR = 23; // non-urgent messages are held from 23:00 ...
const QUIET_TO_HOUR = 13; // ... until 13:00, then delivered together
const DIGEST_HOUR = 13; // daily summary at 13:00 (first cron run at or after it)
// ---- Checks ----
const FAILS_BEFORE_WARNING = 3;
const AUTO_PAUSE_FAILS = 24; // about one day of hourly failures → the product is paused
const SUSPICIOUS_DROP = 0.7; // a drop of 70 % or more must be confirmed by a second fetch
const RETRY_DELAY_MS = 3000; // network errors and 5xx answers are retried once after 3 s
const FETCH_TIMEOUT_MS = 15000;
const TELEGRAM_TIMEOUT_MS = 10000;
const MAX_PAGE_BYTES = 3 * 1024 * 1024; // stop parsing after 3 MB if the selector never matched
const MAX_TEXT_CHARS = 500; // stop capturing if the selector matched a huge container
const STORED_TEXT_CHARS = 300;
const MAX_HEADERS_CHARS = 2000; // per-product extra request headers (JSON)
// ---- Data retention ----
const HISTORY_KEEP_DAYS = 730; // older price changes are deleted (the newest per product is kept)
// ---- Telegram bot ----
const TELEGRAM_MAX_CHARS = 4000; // Telegram's limit is 4096 per message
const BOT_CHECK_MAX = 10; // "/check" checks at most this many products per message (free-plan limits)
const BOT_CHECK_BUDGET_MS = 20000; // ...and starts no new check after 20 s (background time is ~30 s)
const BOT_HISTORY_ROWS = 15;
const LIST_PAGE_SIZE = 10;
const EXPORT_HISTORY_MAX = 10000; // rows in /export's history CSV
// ---- Admin page ----
const BULK_MAX = 10; // lines per bulk-add request (the page sends larger lists in chunks)
const IMPORT_PRODUCTS_MAX = 1000;
const IMPORT_HISTORY_MAX = 5000; // newest rows kept when importing
const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

/* --------------------------------------------------------------- currencies */

// The three supported currencies. `after`: the symbol goes after the number (Georgian style).
const CURRENCIES = {
  GEL: { symbol: '₾', after: true },
  USD: { symbol: '$', after: false },
  GBP: { symbol: '£', after: false },
};

// Accepted spellings for the product's currency field (compared lower-case).
const CURRENCY_ALIASES = {
  gel: 'GEL', '₾': 'GEL', lari: 'GEL', 'ლარი': 'GEL', 'ლ': 'GEL', 'лари': 'GEL',
  usd: 'USD', $: 'USD', 'us$': 'USD', dollar: 'USD', dollars: 'USD',
  gbp: 'GBP', '£': 'GBP', pound: 'GBP', pounds: 'GBP', sterling: 'GBP', 'pound sterling': 'GBP',
};

// Currency markers looked for in the price text: group 1 = GEL, group 2 = USD, group 3 = GBP.
// Letters around the codes are excluded, so "ANGEL" or a Georgian word containing ლ
// doesn't count. A standalone ლ (and "ლარი") is the Georgian abbreviation for lari.
const CURRENCY_IN_TEXT = new RegExp(
  [
    '(₾|(?<![A-Za-z])GEL(?![A-Za-z])|ლარი|(?<![\\u10D0-\\u10FF])ლ(?![\\u10D0-\\u10FF])|(?<![A-Za-z])[Ll]ari(?![A-Za-z])|лари)',
    '((?<![A-Za-z])USD(?![A-Za-z])|\\$)',
    '(£|(?<![A-Za-z])GBP(?![A-Za-z]))',
  ].join('|'),
  'g',
);

// Unknown text (e.g. "€") is kept as a plain label: it is shown, but not checked against the page.
function normalizeCurrency(value) {
  const v = (value == null ? '' : String(value)).trim();
  if (!v) return null;
  const upper = v.toUpperCase();
  if (CURRENCIES[upper]) return upper;
  return CURRENCY_ALIASES[v.toLowerCase()] || v;
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (err) {
      return json({ error: err.message || String(err) }, err.status || 500);
    }
  },

  async scheduled(controller, env, ctx) {
    if (controller.cron && controller.cron !== EXPECTED_CRON) {
      console.warn(`Cron is "${controller.cron}" but the schedule assumes "${EXPECTED_CRON}" (see SETUP.md)`);
    }
    ctx.waitUntil(
      (async () => {
        await ensureSchema(env);
        // Each step is isolated, so a failure in one doesn't skip the other.
        await runBatch(env).catch((err) => console.error('runBatch failed:', errorText(err)));
        await dailyTasks(env).catch((err) => console.error('dailyTasks failed:', errorText(err)));
      })(),
    );
  },
};

/* ------------------------------------------------------------------ routing */

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const { pathname: path } = url;
  const method = request.method;

  if (path === '/' && method === 'GET') {
    return new Response(PAGE_HTML, {
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  if (path === '/telegram' && method === 'POST') return handleTelegramUpdate(request, env, ctx);
  if (!path.startsWith('/api/')) return new Response('Not found', { status: 404 });

  await requireAuth(request, env);
  if (!env.DB) throw httpError(500, 'D1 binding "DB" is missing (see SETUP.md)');
  await ensureSchema(env);

  if (path === '/api/products') {
    if (method === 'GET') return json(await listProducts(env));
    if (method === 'POST') return json(await createProduct(env, await readJson(request)), 201);
  }
  if (path === '/api/test' && method === 'POST') return json(await testSelector(await readJson(request)));
  if (path === '/api/run' && method === 'POST') return json(await runBatch(env));
  if (path === '/api/bulk' && method === 'POST') return json(await bulkAdd(env, await readJson(request)));
  if (path === '/api/export' && method === 'GET') return json(await exportData(env));
  if (path === '/api/import' && method === 'POST') return json(await importData(env, await readJson(request)));
  if (path === '/api/telegram-setup' && method === 'POST') return json(await setupTelegramBot(env, url.origin));
  if (path === '/api/telegram-test' && method === 'POST') {
    await sendTelegram(env, '✅ Price Watcher: Telegram notifications work.');
    return json({ ok: true });
  }

  const m = path.match(/^\/api\/products\/(\d+)(\/history|\/check)?$/);
  if (m) {
    const id = Number(m[1]);
    const sub = m[2];
    if (!sub && method === 'PUT') return json(await updateProduct(env, id, await readJson(request)));
    if (!sub && method === 'DELETE') return json(await deleteProduct(env, id));
    if (sub === '/history' && method === 'GET') {
      return json(await getHistory(env, id, url.searchParams.get('limit')));
    }
    if (sub === '/check' && method === 'POST') {
      return json(await checkProduct(env, await getProduct(env, id)));
    }
  }
  throw httpError(404, 'Not found');
}

async function requireAuth(request, env) {
  if (!env.ADMIN_TOKEN) throw httpError(500, 'ADMIN_TOKEN secret is not set (see SETUP.md)');
  const header = request.headers.get('Authorization') || '';
  const given = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!(await safeEqual(given, env.ADMIN_TOKEN))) throw httpError(401, 'Unauthorized');
}

// Compare SHA-256 hashes in constant time, so the response time doesn't leak the token.
async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all(
    [a, b].map((s) => crypto.subtle.digest('SHA-256', enc.encode(s))),
  );
  return crypto.subtle.timingSafeEqual(ha, hb);
}

/* ------------------------------------------------------------------- schema */
// The worker creates missing tables and adds missing columns itself, so updating the code is
// all an update needs. It runs once per worker instance (cached in `schemaReady`): normally
// one small read, and writes only when something is actually missing.

const TABLES = {
  products: `CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, url TEXT NOT NULL,
    selector TEXT NOT NULL, attr TEXT, currency TEXT, target_price REAL,
    active INTEGER NOT NULL DEFAULT 1, last_price REAL, last_text TEXT, last_checked TEXT,
    last_error TEXT, fail_count INTEGER NOT NULL DEFAULT 0, alert_price REAL, headers TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))`,
  history: `CREATE TABLE IF NOT EXISTS history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    price REAL NOT NULL, raw_text TEXT, checked_at TEXT NOT NULL)`,
  alerts: `CREATE TABLE IF NOT EXISTS alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, product_id INTEGER NOT NULL, price REAL NOT NULL,
    sent_at TEXT NOT NULL)`,
  pending_messages: `CREATE TABLE IF NOT EXISTS pending_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, created_at TEXT NOT NULL)`,
  seen_updates: `CREATE TABLE IF NOT EXISTS seen_updates (
    update_id INTEGER PRIMARY KEY, seen_at TEXT NOT NULL)`,
  state: 'CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT)',
};
const ADDED_PRODUCT_COLUMNS = { headers: 'TEXT' }; // columns newer than the first version

let schemaReady = null;
function ensureSchema(env) {
  schemaReady ??= migrate(env).catch((err) => {
    schemaReady = null; // try again on the next request
    throw err;
  });
  return schemaReady;
}

async function migrate(env) {
  const [objects, columns] = await env.DB.batch([
    env.DB.prepare("SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index')"),
    env.DB.prepare('PRAGMA table_info(products)'),
  ]);
  const have = new Set(objects.results.map((o) => o.name));
  const stmts = Object.entries(TABLES)
    .filter(([name]) => !have.has(name))
    .map(([, sql]) => env.DB.prepare(sql));
  if (!have.has('idx_history_product')) {
    stmts.push(env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_history_product ON history(product_id, checked_at)'));
  }
  // Index of the first version: it doubled the writes of every check (see effort-change.md).
  if (have.has('idx_products_due')) stmts.push(env.DB.prepare('DROP INDEX IF EXISTS idx_products_due'));
  if (have.has('products')) {
    const cols = new Set(columns.results.map((c) => c.name));
    for (const [col, type] of Object.entries(ADDED_PRODUCT_COLUMNS)) {
      if (!cols.has(col)) stmts.push(env.DB.prepare(`ALTER TABLE products ADD COLUMN ${col} ${type}`));
    }
  }
  if (stmts.length) await env.DB.batch(stmts);
}

async function getState(env) {
  const { results } = await env.DB.prepare('SELECT key, value FROM state').all();
  return Object.fromEntries(results.map((r) => [r.key, r.value]));
}

async function setState(env, key, value) {
  await env.DB.prepare(
    'INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  )
    .bind(key, String(value))
    .run();
}

/* ---------------------------------------------------------------- products */

const EDITABLE = ['name', 'url', 'selector', 'attr', 'currency', 'target_price', 'active', 'headers'];

function cleanInput(body, partial) {
  const out = {};
  const has = (k) => !partial || k in body;
  const str = (v) => (v == null ? '' : String(v)).trim();

  if (has('name')) {
    out.name = str(body.name).slice(0, 200);
    if (!out.name) throw httpError(400, 'Name is required');
  }
  if (has('url')) {
    out.url = str(body.url);
    if (!/^https?:\/\/\S+$/i.test(out.url)) throw httpError(400, 'URL must start with http:// or https://');
  }
  if (has('selector')) {
    out.selector = str(body.selector);
    if (!out.selector) throw httpError(400, 'Selector is required');
    validateSelector(out.selector);
  }
  if (has('attr')) out.attr = str(body.attr) || null;
  if (has('currency')) out.currency = normalizeCurrency(body.currency);
  if (has('target_price')) {
    const t = str(body.target_price);
    // Same parser as for page prices, so "1,299.99", "1 299,99" and "₾150" all work.
    out.target_price = t === '' ? null : analyzePrice(t).price;
    if (t !== '' && out.target_price === null) throw httpError(400, 'Target price must be a number');
  }
  if ('active' in body) out.active = body.active ? 1 : 0;
  if (has('headers')) out.headers = cleanHeaders(body.headers);
  return out;
}

function validateSelector(selector) {
  try {
    new HTMLRewriter().on(selector, {});
  } catch (err) {
    throw httpError(400, `Unsupported selector "${selector}": ${err.message}`);
  }
}

// Extra request headers for one shop, e.g. {"Accept-Language": "ka", "Cookie": "currency=GEL"}.
// Accepts a JSON string or an object; returns a JSON string or null.
function cleanHeaders(value) {
  if (value == null || (typeof value === 'string' && !value.trim())) return null;
  let obj = value;
  if (typeof value === 'string') {
    try {
      obj = JSON.parse(value);
    } catch {
      throw httpError(400, 'Extra headers must be JSON, e.g. {"Accept-Language": "ka"}');
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw httpError(400, 'Extra headers must be a JSON object, e.g. {"Accept-Language": "ka"}');
  }
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!/^[A-Za-z0-9-]+$/.test(k)) throw httpError(400, `Invalid header name "${k}"`);
    if (typeof v !== 'string' && typeof v !== 'number') throw httpError(400, `Header "${k}" needs a text value`);
    out[k] = String(v);
  }
  const s = JSON.stringify(out);
  if (s.length > MAX_HEADERS_CHARS) throw httpError(400, `Extra headers are too long (max ${MAX_HEADERS_CHARS} characters)`);
  return Object.keys(out).length ? s : null;
}

function parseHeaders(stored) {
  if (!stored) return null;
  try {
    return JSON.parse(stored);
  } catch {
    return null;
  }
}

async function listProducts(env) {
  const { results } = await env.DB.prepare(
    'SELECT * FROM products ORDER BY name COLLATE NOCASE',
  ).all();
  return results;
}

async function getProduct(env, id) {
  const p = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
  if (!p) throw httpError(404, 'Product not found');
  return p;
}

function findDuplicate(env, url, selector, attr) {
  return env.DB.prepare(
    "SELECT id, name FROM products WHERE url = ? AND selector = ? AND IFNULL(attr, '') = ?",
  )
    .bind(url, selector, attr || '')
    .first();
}

async function createProduct(env, body) {
  const d = cleanInput(body, false);
  const dup = await findDuplicate(env, d.url, d.selector, d.attr);
  if (dup) throw httpError(409, `Already watching this as #${dup.id} ${dup.name}`);
  const p = await env.DB.prepare(
    `INSERT INTO products (name, url, selector, attr, currency, target_price, headers)
     VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
  )
    .bind(d.name, d.url, d.selector, d.attr, d.currency, d.target_price, d.headers)
    .first();
  // Check right away, so you see straight away whether the selector works and get a baseline price.
  const r = await checkProduct(env, p);
  return r.product || p;
}

/**
 * Used by /add and bulk add: validates, fetches once, and saves only when the price was found,
 * with that price as the baseline (and its first history row). Returns { ok, product | error }.
 */
async function addProduct(env, { url, selector, attr, name, headers }) {
  const d = cleanInput({ url, selector, attr, headers, name: name || '-' }, false);
  const dup = await findDuplicate(env, d.url, d.selector, d.attr);
  if (dup) return { ok: false, error: `Already watching this as #${dup.id} ${dup.name}` };
  const r = await probe(d.url, d.selector, d.attr, null, !name, parseHeaders(d.headers));
  if (!r.found) return { ok: false, error: notFoundText(d.selector, r) };
  if (r.warning) return { ok: false, error: `${r.warning}. Found: "${r.text}"` };

  // Default name: the page title without the shop suffix ("Samsung TV | Shop.ge" → "Samsung TV").
  const title = r.title && r.title.split(/\s+[|–—]\s+/)[0].trim();
  const finalName = (name || title || new URL(d.url).hostname).slice(0, 100);
  const now = new Date().toISOString();
  const [inserted] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO products (name, url, selector, attr, currency, headers, last_price, last_text, last_checked)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    ).bind(finalName, d.url, d.selector, d.attr, r.currency, d.headers, r.price, r.text, now),
    env.DB.prepare('INSERT INTO history (product_id, price, raw_text, checked_at) VALUES (last_insert_rowid(), ?, ?, ?)')
      .bind(r.price, r.text, now),
  ]);
  return { ok: true, product: inserted.results[0] };
}

async function updateProduct(env, id, body) {
  const d = cleanInput(body, true);
  const keys = EDITABLE.filter((k) => k in d);
  if (!keys.length) throw httpError(400, 'Nothing to update');
  const sets = keys.map((k) => `${k} = ?`);
  const values = keys.map((k) => d[k]);
  // A new target means "start fresh": allow a new alert.
  if ('target_price' in d) sets.push('alert_price = NULL');
  // A new page, selector, currency or headers means old errors no longer apply.
  if (['url', 'selector', 'attr', 'currency', 'headers'].some((k) => k in d)) {
    sets.push('fail_count = 0', 'last_error = NULL');
  } else if (d.active === 1) {
    sets.push('fail_count = 0'); // resuming restarts the failure count (and the auto-pause counter)
  }
  const p = await env.DB.prepare(`UPDATE products SET ${sets.join(', ')} WHERE id = ? RETURNING *`)
    .bind(...values, id)
    .first();
  if (!p) throw httpError(404, 'Product not found');
  return p;
}

async function deleteProduct(env, id) {
  const [, , del] = await env.DB.batch([
    env.DB.prepare('DELETE FROM history WHERE product_id = ?').bind(id),
    env.DB.prepare('DELETE FROM alerts WHERE product_id = ?').bind(id),
    env.DB.prepare('DELETE FROM products WHERE id = ?').bind(id),
  ]);
  if (!del.meta.changes) throw httpError(404, 'Product not found');
  return { ok: true };
}

async function getHistory(env, id, limitParam) {
  const limit = clampInt(limitParam, 200, 1, 2000);
  const { results } = await env.DB.prepare(
    'SELECT price, raw_text, checked_at FROM history WHERE product_id = ? ORDER BY checked_at DESC LIMIT ?',
  )
    .bind(id, limit)
    .all();
  return results;
}

/* ------------------------------------------------- bulk add, export, import */

// Admin page "Bulk add": lines in /add syntax ("<url> <selector> [name]"), max BULK_MAX per request.
async function bulkAdd(env, body) {
  const lines = (Array.isArray(body.lines) ? body.lines : [])
    .map((l) => String(l).trim())
    .filter((l) => l && !l.startsWith('#'));
  if (!lines.length) throw httpError(400, 'No lines to add');
  if (lines.length > BULK_MAX) throw httpError(400, `At most ${BULK_MAX} lines per request`);
  const results = [];
  for (const line of lines) {
    try {
      const r = await addProduct(env, parseUrlSelector(line, true, '<url> <selector> [name]'));
      results.push(r.ok ? { line, ok: true, product: r.product } : { line, ok: false, error: r.error });
    } catch (err) {
      results.push({ line, ok: false, error: errorText(err) });
    }
  }
  return results;
}

async function exportData(env) {
  const [products, history] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM products ORDER BY id'),
    env.DB.prepare('SELECT product_id, price, raw_text, checked_at FROM history ORDER BY checked_at'),
  ]);
  return {
    app: 'price-watcher',
    version: 1,
    exported_at: new Date().toISOString(),
    products: products.results,
    history: history.results,
  };
}

// Adds the products of an export file (skipping ones already watched) with their history.
async function importData(env, data) {
  if (data.app !== 'price-watcher' || !Array.isArray(data.products)) {
    throw httpError(400, 'This is not a Price Watcher export file');
  }
  const { results: existing } = await env.DB.prepare('SELECT url, selector, attr FROM products').all();
  const key = (p) => `${p.url}\n${p.selector}\n${p.attr || ''}`;
  const seen = new Set(existing.map(key));

  const rows = [];
  let skipped = 0;
  let invalid = 0;
  for (const p of data.products.slice(0, IMPORT_PRODUCTS_MAX)) {
    let d;
    try {
      d = cleanInput({ ...p, active: p.active !== 0 }, false);
    } catch {
      invalid++;
      continue;
    }
    if (seen.has(key(d))) {
      skipped++;
      continue;
    }
    seen.add(key(d));
    rows.push({ oldId: p.id, d, p });
  }

  const idMap = new Map();
  for (let i = 0; i < rows.length; i += 50) {
    const chunk = rows.slice(i, i + 50);
    const res = await env.DB.batch(
      chunk.map(({ d, p }) =>
        env.DB.prepare(
          `INSERT INTO products (name, url, selector, attr, currency, target_price, active, headers,
           last_price, last_text, last_checked) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        ).bind(d.name, d.url, d.selector, d.attr, d.currency, d.target_price, d.active, d.headers,
          num(p.last_price), p.last_text ?? null, p.last_checked ?? null),
      ),
    );
    chunk.forEach((row, j) => idMap.set(row.oldId, res[j].results[0].id));
  }

  let history = (Array.isArray(data.history) ? data.history : [])
    .filter((h) => idMap.has(h.product_id) && num(h.price) != null && h.checked_at);
  const truncated = history.length > IMPORT_HISTORY_MAX;
  if (truncated) {
    history = history.sort((a, b) => String(b.checked_at).localeCompare(String(a.checked_at))).slice(0, IMPORT_HISTORY_MAX);
  }
  for (let i = 0; i < history.length; i += 100) {
    await env.DB.batch(
      history.slice(i, i + 100).map((h) =>
        env.DB.prepare('INSERT INTO history (product_id, price, raw_text, checked_at) VALUES (?, ?, ?, ?)')
          .bind(idMap.get(h.product_id), num(h.price), h.raw_text ?? null, String(h.checked_at)),
      ),
    );
  }
  return { added: rows.length, skipped, invalid, history: history.length, truncated };
}

function num(v) {
  const n = Number(v);
  return v == null || v === '' || !Number.isFinite(n) ? null : n;
}

/* ------------------------------------------------------------------ checks */

/**
 * Cron entry point (every 5 min). Checks only products that are DUE (last check about an hour
 * ago, or never), at most ceil(active products / 12) per run. So the products of one hour are
 * spread over the 12 runs of that hour: with up to 12 products, one product per run, 5 min apart.
 * Products inside a run are checked one after another, not in parallel.
 */
async function runBatch(env) {
  // Due a little early (half a cron interval), so a product checked at 10:00:03 is due again at
  // the 11:00 run instead of slipping to 11:05.
  const dueBefore = new Date(Date.now() - (CHECK_EVERY_MIN - CRON_EVERY_MIN / 2) * 60000).toISOString();
  const [count, due] = await env.DB.batch([
    env.DB.prepare('SELECT COUNT(*) AS n FROM products WHERE active = 1'),
    env.DB.prepare(
      `SELECT * FROM products WHERE active = 1 AND (last_checked IS NULL OR last_checked <= ?)
       ORDER BY last_checked ASC LIMIT ?`,
    ).bind(dueBefore, MAX_PER_RUN),
  ]);
  const perRun = Math.min(MAX_PER_RUN, Math.ceil(count.results[0].n / SLOTS_PER_HOUR));
  const batch = due.results.slice(0, perRun);

  const summary = [];
  for (const p of batch) {
    try {
      const { product, ...rest } = await checkProduct(env, p); // drop the row: keep logs small
      summary.push(rest);
    } catch (err) {
      summary.push({ id: p.id, ok: false, error: String(err) });
    }
  }
  console.log(JSON.stringify({ due: due.results.length, checked: summary.length, summary }));
  return summary;
}

/**
 * Checks one product and saves the result. Returns a summary plus `product`, the row as it
 * is now in the database (read back with RETURNING, so no extra SELECT is needed).
 */
async function checkProduct(env, p) {
  const now = new Date().toISOString();
  const headers = parseHeaders(p.headers);

  // 1. Download, extract and validate
  let price, currency, text;
  try {
    ({ price, currency, text } = await readPrice(p, headers));
    // Sanity check: a huge drop is more often a wrong element or a placeholder than a real
    // deal, so it must show up again in a second, independent fetch before it counts.
    if (p.last_price != null && price <= p.last_price * (1 - SUSPICIOUS_DROP)) {
      const again = await readPrice(p, headers).catch(() => null);
      if (!again || again.price !== price) {
        const c = p.currency || currency;
        throw new Error(
          `Suspicious drop from ${fmt(p.last_price, c)} to ${fmt(price, c)} was not confirmed by a second ` +
          `check (it showed ${again ? fmt(again.price, c) : 'nothing'}); ignored`,
        );
      }
    }
  } catch (err) {
    return recordFailure(env, p, now, err);
  }

  // 2. Decide whether to alert
  const shown = { ...p, currency: p.currency || currency };
  const oldPrice = p.last_price;
  let alertPrice = p.alert_price;
  let alerted = false;
  if (p.target_price != null && price <= p.target_price) {
    // Alert once when the target is reached, then again only if it drops even lower.
    if (alertPrice == null || price < alertPrice) {
      const message = await alertMessage(env, shown, oldPrice, price);
      if (await notify(env, message, productButtons(shown, 'alert'))) {
        alertPrice = price;
        alerted = true;
      }
    }
  } else if (alertPrice != null) {
    alertPrice = null; // price went back above target: re-arm for the next drop
  }

  // 3. Save in one round trip (history row only when the price changed). An empty currency
  //    is filled with the detected one, which then guards against later currency switches.
  const changed = oldPrice == null || price !== oldPrice;
  const stmts = [];
  if (changed) {
    stmts.push(
      env.DB.prepare('INSERT INTO history (product_id, price, raw_text, checked_at) VALUES (?, ?, ?, ?)')
        .bind(p.id, price, text, now),
    );
  }
  if (alerted) {
    stmts.push(env.DB.prepare('INSERT INTO alerts (product_id, price, sent_at) VALUES (?, ?, ?)').bind(p.id, price, now));
  }
  stmts.push(
    env.DB.prepare(
      `UPDATE products SET last_price = ?, last_text = ?, last_checked = ?, last_error = NULL,
       fail_count = 0, alert_price = ?, currency = COALESCE(currency, ?) WHERE id = ? RETURNING *`,
    ).bind(price, text, now, alertPrice, currency, p.id),
  );
  const results = await env.DB.batch(stmts);
  const product = results[results.length - 1].results[0];

  // 4. Recovery message after a failure warning (non-urgent: held during quiet hours)
  if ((p.fail_count || 0) >= FAILS_BEFORE_WARNING) {
    await notifyLater(env, `✅ ${p.name} works again: ${fmt(price, shown.currency)} (after ${p.fail_count} failed checks).`);
  }

  return {
    id: p.id, ok: true, price, old_price: oldPrice, currency: shown.currency, changed, alerted, text, product,
  };
}

// Fetch + extract + parse + validate one product's price; throws with a readable reason.
async function readPrice(p, headers) {
  const r = await extractText(p.url, p.selector, p.attr, false, headers);
  if (!r.found) {
    throw new Error(
      r.truncated
        ? `Selector matched nothing in the first ${MAX_PAGE_BYTES / 1048576} MB of the page`
        : 'Selector matched nothing (layout changed, bot blocked, or price is loaded by JavaScript)',
    );
  }
  const { price, currency } = analyzePrice(r.text, p.currency);
  const problem = priceProblem(r.text, price, currency, p.currency);
  if (problem) throw new Error(problem);
  return { price, currency, text: r.text };
}

async function recordFailure(env, p, now, err) {
  const error = errorText(err);
  // fail_count on the right-hand side is the old value (SQLite evaluates SET with the old row).
  const product = await env.DB.prepare(
    `UPDATE products SET last_checked = ?, last_error = ?, fail_count = fail_count + 1,
     active = CASE WHEN fail_count + 1 >= ? THEN 0 ELSE active END WHERE id = ? RETURNING *`,
  )
    .bind(now, error, AUTO_PAUSE_FAILS, p.id)
    .first();
  if (product?.fail_count === FAILS_BEFORE_WARNING) {
    await notifyLater(
      env,
      `⚠️ ${p.name} (#${p.id}): check failed ${FAILS_BEFORE_WARNING} times in a row.\n${error}\n${p.url}\n` +
        `After ${AUTO_PAUSE_FAILS} failures in a row it is paused automatically.`,
    );
  } else if (product?.fail_count === AUTO_PAUSE_FAILS) {
    await notifyLater(
      env,
      `⏸ ${p.name} (#${p.id}) was paused automatically after ${AUTO_PAUSE_FAILS} failed checks in a row.\n` +
        `Last error: ${error}\nFix it with /edit ${p.id} selector <new selector> (or url), then /resume ${p.id}.`,
    );
  }
  return { id: p.id, ok: false, error, product };
}

// Returns why a parsed price must not be trusted, or null when it is fine.
function priceProblem(text, price, detected, wanted) {
  if (price === null) return `No number found in "${text.slice(0, 80)}"`;
  if (price <= 0) return `Price is ${price} (out of stock or a placeholder?)`;
  if (CURRENCIES[wanted] && detected && detected !== wanted) {
    return `Page shows ${detected}, but this product is set to ${wanted} (did the shop switch currency?)`;
  }
  return null;
}

// "📉 X dropped price from A to B" plus how it compares with the lowest price ever recorded.
async function alertMessage(env, p, oldPrice, price) {
  const c = p.currency;
  const head =
    oldPrice != null && price < oldPrice
      ? `📉 ${p.name} dropped price from ${fmt(oldPrice, c)} to ${fmt(price, c)}`
      : `🎯 ${p.name} is now ${fmt(price, c)}`;
  const since90 = new Date(Date.now() - 90 * 86400000).toISOString();
  const low = await env.DB.prepare(
    'SELECT MIN(price) AS ever, MIN(CASE WHEN checked_at >= ? THEN price END) AS d90 FROM history WHERE product_id = ?',
  )
    .bind(since90, p.id)
    .first()
    .catch(() => null);
  let record = '';
  if (low?.ever != null) {
    if (price < low.ever) record = '🏆 Lowest price ever!';
    else if (price === low.ever) record = `Matches the lowest price ever (${fmt(low.ever, c)})`;
    else if (low.d90 != null && price < low.d90) record = `Lowest in 90 days (lowest ever: ${fmt(low.ever, c)})`;
    else record = `Lowest ever: ${fmt(low.ever, c)}`;
  }
  return [head, record, `Your target: ${fmt(p.target_price, c)}`, p.url].filter(Boolean).join('\n');
}

async function testSelector(body) {
  const d = cleanInput({ name: 'test', ...body }, false);
  return probe(d.url, d.selector, d.attr, d.currency, false, parseHeaders(d.headers));
}

// Fetch once and evaluate, without saving. Used by the Test button, /test, /add and /edit.
async function probe(url, selector, attr, currency, withTitle = false, headers = null) {
  let r;
  try {
    r = await extractText(url, selector, attr, withTitle, headers);
  } catch (err) {
    throw httpError(502, errorText(err));
  }
  if (!r.found) return { ...r, price: null, currency: null, warning: null };
  const a = analyzePrice(r.text, currency);
  return { ...r, price: a.price, currency: a.currency, warning: priceProblem(r.text, a.price, a.currency, currency) };
}

/* ------------------------------------------- quiet hours, digest, clean-up */

function timeZone(env) {
  const zone = env.TIME_ZONE || 'UTC';
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return zone;
  } catch {
    return 'UTC'; // invalid TIME_ZONE
  }
}

// Local date ("2026-12-19") and hour (0-23) in TIME_ZONE.
function localNow(env, date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timeZone(env), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const get = (t) => parts.find((x) => x.type === t).value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) % 24 };
}

function isQuietHour(hour) {
  return QUIET_FROM_HOUR > QUIET_TO_HOUR
    ? hour >= QUIET_FROM_HOUR || hour < QUIET_TO_HOUR // spans midnight, e.g. 23-13
    : hour >= QUIET_FROM_HOUR && hour < QUIET_TO_HOUR;
}

// Non-urgent messages (failure warnings, recovery, auto-pause): held during quiet hours.
// Price alerts and command replies never wait.
async function notifyLater(env, text) {
  if (!isQuietHour(localNow(env).hour)) return notify(env, text);
  await env.DB.prepare('INSERT INTO pending_messages (text, created_at) VALUES (?, ?)')
    .bind(text, new Date().toISOString())
    .run();
  return true;
}

// Runs after every cron batch; cheap when there is nothing to do (one read).
async function dailyTasks(env) {
  const { date, hour } = localNow(env);
  const quiet = isQuietHour(hour);
  const [stateRows, pending] = await env.DB.batch([
    env.DB.prepare('SELECT key, value FROM state'),
    env.DB.prepare('SELECT COUNT(*) AS n FROM pending_messages'),
  ]);
  const state = Object.fromEntries(stateRows.results.map((r) => [r.key, r.value]));

  if (!quiet && pending.results[0].n) await flushPending(env);
  if (!quiet && hour >= DIGEST_HOUR && state.last_digest !== date) {
    if (await notify(env, await buildDigest(env))) await setState(env, 'last_digest', date);
  }
  if (state.last_cleanup !== date) {
    await cleanup(env);
    await setState(env, 'last_cleanup', date);
  }
}

async function flushPending(env) {
  const { results } = await env.DB.prepare(
    'SELECT id, text, created_at FROM pending_messages ORDER BY id LIMIT 50',
  ).all();
  if (!results.length) return;
  const text =
    `🌙 Held during quiet hours (${QUIET_FROM_HOUR}:00-${QUIET_TO_HOUR}:00):\n\n` +
    results.map((r) => `[${fmtDate(r.created_at, env)}] ${r.text}`).join('\n\n');
  if (await notify(env, text)) {
    await env.DB.prepare('DELETE FROM pending_messages WHERE id <= ?').bind(results[results.length - 1].id).run();
  }
}

async function cleanup(env) {
  const keepFrom = new Date(Date.now() - HISTORY_KEEP_DAYS * 86400000).toISOString();
  const twoDaysAgo = new Date(Date.now() - 2 * 86400000).toISOString();
  await env.DB.batch([
    // Old price changes go, but the newest row of every product stays (it's the current price).
    // "Newest" by date, not by id: imported or back-dated rows can have higher ids.
    env.DB.prepare(
      `DELETE FROM history WHERE checked_at < ? AND checked_at <
         (SELECT MAX(h2.checked_at) FROM history h2 WHERE h2.product_id = history.product_id)`,
    ).bind(keepFrom),
    env.DB.prepare('DELETE FROM alerts WHERE sent_at < ?').bind(keepFrom),
    env.DB.prepare('DELETE FROM seen_updates WHERE seen_at < ?').bind(twoDaysAgo),
  ]);
}

// Price changes with the previous price of the same product (window function LAG).
const CHANGES_SQL = `SELECT h.product_id, h.price, h.prev, h.checked_at, p.name, p.currency FROM (
    SELECT product_id, price, checked_at,
           LAG(price) OVER (PARTITION BY product_id ORDER BY checked_at) AS prev
    FROM history) h
  JOIN products p ON p.id = h.product_id
  WHERE h.checked_at >= ? AND h.prev IS NOT NULL AND h.price != h.prev`;

async function buildDigest(env) {
  const dayAgo = new Date(Date.now() - 86400000).toISOString();
  const [prods, changes, alerts] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM products ORDER BY id'),
    env.DB.prepare(`${CHANGES_SQL} ORDER BY h.checked_at DESC`).bind(dayAgo),
    env.DB.prepare('SELECT COUNT(*) AS n FROM alerts WHERE sent_at >= ?').bind(dayAgo),
  ]);
  const all = prods.results;
  const active = all.filter((p) => p.active);
  const lines = [`📰 Daily summary, ${fmtDay(new Date().toISOString(), env)}`];
  lines.push(`${all.length} product(s) watched (${active.length} active, ${all.length - active.length} paused)`);

  const ch = changes.results;
  lines.push('');
  if (ch.length) {
    lines.push('Price changes in the last 24 h:');
    for (const c of ch.slice(0, 15)) {
      const pct = Math.round(((c.price - c.prev) / c.prev) * 100);
      lines.push(`${c.price < c.prev ? '📉' : '📈'} #${c.product_id} ${c.name}: ${fmt(c.prev, c.currency)} → ${fmt(c.price, c.currency)} (${pct > 0 ? '+' : ''}${pct}%)`);
    }
    if (ch.length > 15) lines.push(`... and ${ch.length - 15} more`);
  } else {
    lines.push('No price changes in the last 24 h.');
  }

  const near = active
    .filter((p) => p.target_price != null && p.last_price != null)
    .sort((a, b) => a.last_price / a.target_price - b.last_price / b.target_price)
    .slice(0, 3);
  if (near.length) {
    lines.push('', 'Closest to target:');
    for (const p of near) {
      const over = Math.round((p.last_price / p.target_price - 1) * 100);
      lines.push(p.last_price <= p.target_price
        ? `🎯 #${p.id} ${p.name}: ${fmt(p.last_price, p.currency)}, at or below target ${fmt(p.target_price, p.currency)}`
        : `• #${p.id} ${p.name}: ${fmt(p.last_price, p.currency)}, ${over}% above target ${fmt(p.target_price, p.currency)}`);
    }
  }

  const broken = all.filter((p) => p.last_error && (p.active || p.fail_count >= AUTO_PAUSE_FAILS));
  if (broken.length) {
    lines.push('', '⚠️ Problems:');
    for (const p of broken.slice(0, 10)) {
      const tag = p.active ? `${p.fail_count}× failed` : 'auto-paused';
      lines.push(`#${p.id} ${p.name} (${tag}): ${p.last_error.slice(0, 80)}`);
    }
  }
  lines.push('', `Alerts sent in the last 24 h: ${alerts.results[0].n}`);
  return lines.join('\n');
}

/* -------------------------------------------------------------- extraction */

/**
 * Downloads a page. A network error or a 5xx answer is retried once after RETRY_DELAY_MS,
 * so a short hiccup doesn't count as a failed check. Timeouts are not retried (they already
 * took 15 s, and bot commands have ~30 s in total).
 */
async function fetchPage(url, headers) {
  const init = () => ({
    headers: { ...BROWSER_HEADERS, ...headers },
    redirect: 'follow',
    cache: 'no-store', // always a fresh price, never a cached copy of the page
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  try {
    const res = await fetch(url, init());
    if (res.status < 500) return res;
    res.body?.cancel().catch(() => {});
  } catch (err) {
    if (err?.name === 'TimeoutError') throw err;
  }
  await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
  return fetch(url, init());
}

/**
 * Fetches `url` and returns the text (or attribute `attr`) of the FIRST element matching
 * `selector`. HTMLRewriter parses the page as a stream; once that element is closed we
 * cancel the download, so we use as little CPU time as possible.
 * With `withTitle`, the page's <title> is captured too (it comes before the price, so it's free).
 * `headers` are extra request headers for this shop (merged over the browser-like defaults).
 */
async function extractText(url, selector, attr, withTitle = false, headers = null) {
  const started = Date.now();
  const res = await fetchPage(url, headers);
  if (!res.ok) {
    res.body?.cancel().catch(() => {});
    throw new Error(`Site answered HTTP ${res.status}`);
  }
  let title = '';
  const result = (found, text, truncated = false) => ({
    found,
    text: found ? cleanText(text) : null,
    status: res.status,
    ms: Date.now() - started,
    truncated,
    ...(withTitle && { title: cleanText(title).slice(0, 80) || null }),
  });
  if (!res.body) return result(false, '');

  let found = false; // first match seen
  let capturing = false; // inside the first match
  let done = false; // value complete, stop reading
  let text = '';

  const rewriter = new HTMLRewriter();
  if (withTitle) {
    let inTitle = false;
    let titleSeen = false;
    rewriter.on('head title', {
      element(el) {
        if (titleSeen) return;
        titleSeen = inTitle = true;
        el.onEndTag(() => { inTitle = false; });
      },
      text(chunk) {
        if (inTitle && title.length < 200) title += chunk.text;
      },
    });
  }
  rewriter.on(selector, {
    element(el) {
      if (found) return;
      found = true;
      if (attr) {
        text = el.getAttribute(attr) ?? '';
        done = true;
        return;
      }
      capturing = true;
      try {
        el.onEndTag(() => {
          capturing = false;
          done = true;
        });
      } catch {
        capturing = false; // void element like <meta>: has no text, only attributes
        done = true;
      }
    },
    text(chunk) {
      if (!capturing) return;
      text += chunk.text;
      if (text.length > MAX_TEXT_CHARS) {
        capturing = false; // matched a big container; we already have more than enough
        done = true;
      }
    },
  });

  const reader = rewriter.transform(res).body.getReader();
  let bytes = 0;
  let truncated = false;
  try {
    while (!done) {
      const { done: eof, value } = await reader.read();
      if (eof) break;
      bytes += value.byteLength;
      if (bytes > MAX_PAGE_BYTES) {
        truncated = true;
        break;
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return result(found, text, truncated && !found);
}

function cleanText(text) {
  return decodeEntities(text).replace(/\s+/g, ' ').trim().slice(0, STORED_TEXT_CHARS);
}

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', thinsp: ' ', ensp: ' ', emsp: ' ',
  euro: '€', pound: '£', yen: '¥', cent: '¢', dollar: '$', comma: ',', period: '.', minus: '-',
};

// HTMLRewriter gives raw HTML text, so "&nbsp;", "&pound;" and "&#8382;" (₾) are still encoded.
function decodeEntities(s) {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try {
        return String.fromCodePoint(cp);
      } catch {
        return m;
      }
    }
    return NAMED_ENTITIES[e.toLowerCase()] ?? m;
  });
}

/* ----------------------------------------------------------- price parsing */

// Thousands written with spaces or apostrophes, only between digit groups: "1 299" → "1299".
const THOUSANDS_GAP = /(\d)[\s\u00a0\u2009\u202f'’](?=\d{3}(?!\d))/g;

/**
 * Finds the price and its currency in a text such as "Save 20%  £1,299.99" or "1 299,50 ₾".
 *  - Every number in the text is a candidate.
 *  - When the text has currency markers (₾ GEL ლ lari / $ USD / £ GBP), the number closest
 *    to a marker wins; if `wanted` is one of the 3 currencies, markers of that one are
 *    preferred. Ties go to the earlier number.
 *  - Without markers, the first number wins (currency = null).
 */
function analyzePrice(raw, wanted) {
  const none = { price: null, currency: null };
  if (raw == null) return none;
  const s = String(raw).replace(THOUSANDS_GAP, '$1');
  const numbers = [...s.matchAll(/\d[\d.,]*/g)];
  if (!numbers.length) return none;

  const markers = [...s.matchAll(CURRENCY_IN_TEXT)].map((m) => ({
    start: m.index,
    end: m.index + m[0].length,
    code: m[1] !== undefined ? 'GEL' : m[2] !== undefined ? 'USD' : 'GBP',
  }));
  const preferred = CURRENCIES[wanted] ? markers.filter((k) => k.code === wanted) : [];
  const usable = preferred.length ? preferred : markers;

  let best = numbers[0];
  let currency = null;
  let bestDist = Infinity;
  for (const n of usable.length ? numbers : []) {
    const start = n.index;
    const end = start + n[0].length;
    for (const k of usable) {
      const dist = k.start >= end ? k.start - end : Math.max(0, start - k.end);
      if (dist < bestDist) {
        bestDist = dist;
        best = n;
        currency = k.code;
      }
    }
  }
  return { price: parseNumber(best[0]), currency };
}

/**
 * "1.299,99" → 1299.99. When both "." and "," appear, the last one is the decimal
 * separator. When only one kind appears, it is decimal unless it occurs more than once or
 * is followed by exactly 3 digits (then it separates thousands).
 */
function parseNumber(token) {
  const num = token.replace(/[.,]+$/, '');
  const lastDot = num.lastIndexOf('.');
  const lastComma = num.lastIndexOf(',');
  let decimalSep = null;
  if (lastDot !== -1 && lastComma !== -1) {
    decimalSep = lastDot > lastComma ? '.' : ',';
  } else if (lastDot !== -1 || lastComma !== -1) {
    const sep = lastDot !== -1 ? '.' : ',';
    const parts = num.split(sep);
    if (parts.length === 2 && parts[1].length !== 3) decimalSep = sep;
  }

  let normalized;
  if (decimalSep) {
    const i = num.lastIndexOf(decimalSep);
    normalized = num.slice(0, i).replace(/[.,]/g, '') + '.' + num.slice(i + 1);
  } else {
    normalized = num.replace(/[.,]/g, '');
  }
  const n = Number(normalized);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

/* ---------------------------------------------------------------- telegram */

// Calls a Telegram Bot API method (sendMessage, setWebhook, ...). `payload` is an object (sent
// as JSON) or a FormData (for file uploads).
async function telegramApi(env, method, payload) {
  if (!env.TELEGRAM_BOT_TOKEN) throw httpError(500, 'TELEGRAM_BOT_TOKEN must be set (see SETUP.md)');
  const api = env.TELEGRAM_API || 'https://api.telegram.org'; // overridable for local tests
  const isForm = payload instanceof FormData;
  let res;
  try {
    res = await fetch(`${api}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: isForm ? undefined : { 'content-type': 'application/json' },
      body: isForm ? payload : JSON.stringify(payload),
      signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
    });
  } catch (err) {
    throw httpError(502, `Telegram unreachable: ${errorText(err)}`);
  }
  if (!res.ok) throw httpError(502, `Telegram error ${res.status}: ${await res.text()}`);
  return res.json().catch(() => ({}));
}

// Sends a message to your chat. Long texts are split at line breaks; `buttons` (rows of inline
// keyboard buttons) go under the last part.
async function sendTelegram(env, text, buttons) {
  if (!env.TELEGRAM_CHAT_ID) throw httpError(500, 'TELEGRAM_CHAT_ID must be set (see SETUP.md)');
  const parts = splitMessage(text);
  for (let i = 0; i < parts.length; i++) {
    await telegramApi(env, 'sendMessage', {
      chat_id: env.TELEGRAM_CHAT_ID,
      text: parts[i],
      link_preview_options: { is_disabled: true },
      ...(buttons && i === parts.length - 1 && { reply_markup: { inline_keyboard: buttons } }),
    });
  }
}

// Replaces the text (and buttons) of a message the bot sent earlier, e.g. /list pages.
async function editMessage(env, messageId, text, buttons) {
  await telegramApi(env, 'editMessageText', {
    chat_id: env.TELEGRAM_CHAT_ID,
    message_id: messageId,
    text: splitMessage(text)[0],
    link_preview_options: { is_disabled: true },
    ...(buttons && { reply_markup: { inline_keyboard: buttons } }),
  });
}

async function sendDocument(env, filename, content, caption) {
  const form = new FormData();
  form.append('chat_id', String(env.TELEGRAM_CHAT_ID));
  form.append('caption', caption);
  form.append('document', new Blob([content], { type: 'text/csv' }), filename);
  await telegramApi(env, 'sendDocument', form);
}

function splitMessage(text) {
  const parts = [];
  let cur = '';
  for (const line of String(text).split('\n')) {
    const piece = line.length > TELEGRAM_MAX_CHARS ? line.slice(0, TELEGRAM_MAX_CHARS) : line;
    if (cur && cur.length + 1 + piece.length > TELEGRAM_MAX_CHARS) {
      parts.push(cur);
      cur = piece;
    } else {
      cur = cur ? `${cur}\n${piece}` : piece;
    }
  }
  if (cur) parts.push(cur);
  return parts;
}

// Like sendTelegram, but never throws: returns true when the message was sent.
async function notify(env, text, buttons) {
  try {
    await sendTelegram(env, text, buttons);
    return true;
  } catch (err) {
    console.error('Telegram failed:', err.message);
    if (!buttons) return false;
    return notify(env, text); // e.g. Telegram refused a button URL: the message matters more
  }
}

/* ------------------------------------------------------------ telegram bot */
// Telegram sends every message you write to the bot, and every button you press, to
// POST /telegram (a "webhook"). The admin page's "Connect Telegram bot" button registers it.

const BOT_COMMANDS = [
  { command: 'help', description: 'Commands with examples' },
  { command: 'list', description: 'All products (tap one for actions)' },
  { command: 'info', description: '<id> - details and buttons for a product' },
  { command: 'test', description: '<url> <selector> - try a selector, saves nothing' },
  { command: 'add', description: '<url> <selector> [name] - watch a product' },
  { command: 'check', description: '[id] - check now (all, or one product)' },
  { command: 'alert', description: '<id> below <price> | <id> off' },
  { command: 'history', description: '<id> - recent price changes' },
  { command: 'edit', description: '<id> url|selector|headers <value>' },
  { command: 'rename', description: '<id> <new name>' },
  { command: 'currency', description: '<id> GEL|USD|GBP|auto' },
  { command: 'pause', description: '<id> - stop checking a product' },
  { command: 'resume', description: '<id> - check a product again' },
  { command: 'remove', description: '<id> - delete a product' },
  { command: 'stats', description: 'Numbers about your products and prices' },
  { command: 'digest', description: 'The daily summary, now' },
  { command: 'export', description: 'Products and history as CSV files' },
];

const HELP_TEXT = `🤖 Price Watcher commands

Products
/add <url> <selector> [name] - start watching a product
/test <url> <selector> - try a selector, saves nothing
/list - all products; tap one for its buttons
/info <id> - details, lowest/highest price, buttons
/remove <id> - delete a product and its history

Prices
/check - check products now (up to ${BOT_CHECK_MAX} per message)
/check <id> - check one product now
/alert <id> below <price> - notify at or below a price
/alert <id> off - remove the alert
/history <id> - recent price changes

Changes
/edit <id> selector <new> - fix a product after a shop redesign
/edit <id> url <new>
/edit <id> headers {"Accept-Language":"ka"}   (or: off)
/rename <id> <new name>
/currency <id> GEL | USD | GBP | auto
/pause <id>, /resume <id>

Overview
/stats - numbers about products, changes and alerts
/digest - the daily summary now (it also comes daily at ${DIGEST_HOUR}:00)
/export - products and price history as CSV files

Selectors:  .price   #price   span.amount   .box .price
Read an attribute instead of text: meta[itemprop=price]@content
If the selector contains spaces and a plain word, put | before the name:
/add https://shop.ge/tv div span | Samsung TV

Examples:
/add https://shop.ge/tv .price Samsung TV
/alert 3 below 1200

Each product is checked automatically once an hour. Warnings that aren't urgent wait
until ${QUIET_TO_HOUR}:00 (quiet hours ${QUIET_FROM_HOUR}:00-${QUIET_TO_HOUR}:00); price alerts never wait.`;

// The webhook secret is derived from ADMIN_TOKEN, so no extra secret is needed.
async function webhookSecret(env) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`telegram-webhook:${env.ADMIN_TOKEN}`));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 48);
}

// Admin page button: point the bot at this worker and register the command menu.
async function setupTelegramBot(env, origin) {
  if (!origin.startsWith('https://')) throw httpError(400, 'Telegram needs an https:// address: use the deployed worker');
  const webhook = `${origin}/telegram`;
  await telegramApi(env, 'setWebhook', {
    url: webhook,
    secret_token: await webhookSecret(env),
    allowed_updates: ['message', 'callback_query'], // callback_query = button presses
    drop_pending_updates: true,
  });
  await telegramApi(env, 'setMyCommands', { commands: BOT_COMMANDS });
  return { ok: true, webhook };
}

async function handleTelegramUpdate(request, env, ctx) {
  if (!env.ADMIN_TOKEN || !env.TELEGRAM_BOT_TOKEN) return new Response('Not configured', { status: 503 });
  const given = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
  if (!(await safeEqual(given, await webhookSecret(env)))) return new Response('Forbidden', { status: 403 });

  const update = await request.json().catch(() => null);
  const msg = update?.message;
  const press = update?.callback_query;
  if (!(msg && typeof msg.text === 'string') && !press) return new Response('ok');
  const chatId = String((msg || press.message)?.chat?.id);

  if (!env.TELEGRAM_CHAT_ID) {
    // Setup helper: tell the sender their chat id (getUpdates no longer works once a webhook is set).
    ctx.waitUntil(
      telegramApi(env, 'sendMessage', {
        chat_id: chatId,
        text: `Your chat id is ${chatId}. Save it as the TELEGRAM_CHAT_ID secret and deploy; then the commands work.`,
      }).catch(() => {}),
    );
    return new Response('ok');
  }
  if (chatId !== String(env.TELEGRAM_CHAT_ID).trim()) return new Response('ok'); // private bot: ignore others

  // Answer Telegram at once (so it doesn't resend the update) and do the work in the background.
  ctx.waitUntil(processUpdate(env, update).catch((err) => notify(env, `❌ ${errorText(err)}`)));
  return new Response('ok');
}

async function processUpdate(env, update) {
  if (!env.DB) throw httpError(500, 'D1 binding "DB" is missing (see SETUP.md)');
  await ensureSchema(env);
  // Telegram may deliver an update twice after network trouble: handle each update_id once.
  if (Number.isInteger(update.update_id)) {
    const r = await env.DB.prepare('INSERT OR IGNORE INTO seen_updates (update_id, seen_at) VALUES (?, ?)')
      .bind(update.update_id, new Date().toISOString())
      .run();
    if (!r.meta.changes) return;
  }
  if (update.callback_query) return handleButton(env, update.callback_query);
  await sendReply(env, await runCommand(env, update.message.text));
}

// A reply is a string, { text, buttons }, or null (nothing to send).
async function sendReply(env, reply) {
  if (reply == null) return;
  if (typeof reply === 'string') return sendTelegram(env, reply);
  return sendTelegram(env, reply.text, reply.buttons);
}

async function runCommand(env, text) {
  const m = text.trim().match(/^\/([A-Za-z_]+)(?:@\S+)?(?:\s+([\s\S]*))?$/);
  if (!m) return 'Unknown command, see /help';
  const args = (m[2] || '').trim();
  try {
    switch (m[1].toLowerCase()) {
      case 'start':
      case 'help':
        return HELP_TEXT;
      case 'test':
        return await cmdTest(args);
      case 'add':
        return await cmdAdd(env, args);
      case 'list':
        return await cmdList(env, args ? Number(args) || 1 : 1);
      case 'info':
        return await cmdInfo(env, args);
      case 'remove':
      case 'delete':
        return await cmdRemove(env, args);
      case 'pause':
        return await cmdSetActive(env, args, false);
      case 'resume':
        return await cmdSetActive(env, args, true);
      case 'check':
        return args ? await cmdCheckOne(env, args) : await cmdCheckAll(env);
      case 'alert':
        return await cmdAlert(env, args);
      case 'history':
        return await cmdHistory(env, args);
      case 'edit':
        return await cmdEdit(env, args);
      case 'rename':
        return await cmdRename(env, args);
      case 'currency':
        return await cmdCurrency(env, args);
      case 'stats':
        return await cmdStats(env);
      case 'digest':
        return await buildDigest(env);
      case 'export':
        return await cmdExport(env);
      default:
        return 'Unknown command, see /help';
    }
  } catch (err) {
    return `❌ ${errorText(err)}`;
  }
}

// Inline buttons send "action:id" (callback_data, max 64 bytes).
async function handleButton(env, press) {
  await telegramApi(env, 'answerCallbackQuery', { callback_query_id: press.id }).catch(() => {});
  const [action, arg = ''] = String(press.data || '').split(':');
  const messageId = press.message?.message_id;
  let reply;
  try {
    switch (action) {
      case 'list': {
        const page = await cmdList(env, Number(arg) || 1);
        if (typeof page === 'string') reply = page;
        else return await editMessage(env, messageId, page.text, page.buttons); // turn the page in place
        break;
      }
      case 'info':
        reply = await cmdInfo(env, arg);
        break;
      case 'check':
        reply = await cmdCheckOne(env, arg);
        break;
      case 'hist':
        reply = await cmdHistory(env, arg);
        break;
      case 'pause':
        reply = await cmdSetActive(env, arg, false);
        break;
      case 'resume':
        reply = await cmdSetActive(env, arg, true);
        break;
      case 'rm': {
        const p = await getProduct(env, needId(arg, '/remove 3'));
        reply = {
          text: `Remove #${p.id} ${p.name} and its price history?`,
          buttons: [[{ text: '🗑 Yes, remove', callback_data: `rmyes:${p.id}` }, { text: 'Cancel', callback_data: 'cancel' }]],
        };
        break;
      }
      case 'rmyes':
        return await editMessage(env, messageId, await cmdRemove(env, arg));
      case 'cancel':
        return await editMessage(env, messageId, 'Cancelled.');
      default:
        return;
    }
  } catch (err) {
    reply = `❌ ${errorText(err)}`;
  }
  await sendReply(env, reply);
}

// Button rows for one product. kind 'alert': under price alerts; 'info': under /info.
function productButtons(p, kind) {
  const open = [{ text: '🔗 Open page', url: p.url }];
  const check = { text: '🔄 Check now', callback_data: `check:${p.id}` };
  const hist = { text: '🕘 History', callback_data: `hist:${p.id}` };
  const toggle = p.active
    ? { text: '⏸ Pause', callback_data: `pause:${p.id}` }
    : { text: '▶️ Resume', callback_data: `resume:${p.id}` };
  if (kind === 'alert') return [open, [check, hist, toggle]];
  return [open, [check, hist], [toggle, { text: '🗑 Remove', callback_data: `rm:${p.id}` }]];
}

/* --- argument parsing */

function needId(args, usage) {
  const m = String(args).trim().match(/^#?(\d+)$/);
  if (!m) throw httpError(400, `Give a product ID, e.g. ${usage} (IDs are shown by /list)`);
  return Number(m[1]);
}

// A word that continues a CSS selector: ".price", "#id", "[attr]", ">", ":first-child", "span.price"
const CSS_WORD = /^([.#[>:*~+]|[a-z][\w-]*[.#[:])/i;

// Phone keyboards turn " into “ ” and ' into ‘ ’.
function straightQuotes(s) {
  return s.replace(/[“”„]/g, '"').replace(/[‘’]/g, "'");
}

// "meta[itemprop=price]@content" → { selector: 'meta[itemprop=price]', attr: 'content' }
function splitAttr(selector) {
  const a = selector.match(/^(.+?)@([A-Za-z_][\w:.-]*)$/);
  return a ? { selector: a[1], attr: a[2] } : { selector, attr: null };
}

/**
 * "<url> <selector>" or "<url> <selector> [name]".
 *  - With a name and a "|": everything before "|" is the selector, everything after is the name.
 *  - With a name and no "|": the selector is the first word plus every following word that
 *    looks like CSS (".box .price", "div > .price"); the first plain word starts the name.
 *  - A selector ending in "@attr" reads that attribute: meta[itemprop=price]@content
 */
function parseUrlSelector(args, withName, usage) {
  const m = args.match(/^(\S+)\s+([\s\S]+)$/);
  if (!m) throw httpError(400, `Usage: ${usage}`);
  const rest = straightQuotes(m[2]).trim();
  let selector = rest;
  let name = null;
  if (withName) {
    const bar = rest.indexOf('|');
    if (bar !== -1) {
      selector = rest.slice(0, bar).trim();
      name = rest.slice(bar + 1).trim() || null;
    } else {
      const words = rest.split(/\s+/);
      let n = 1;
      while (n < words.length && (CSS_WORD.test(words[n]) || words[n - 1] === '>')) n++;
      selector = words.slice(0, n).join(' ');
      name = words.slice(n).join(' ') || null;
    }
  }
  return { url: m[1], ...splitAttr(selector), name };
}

/* --- commands */

async function cmdTest(args) {
  const a = parseUrlSelector(args, false, '/test <url> <selector>');
  const d = cleanInput({ ...a, name: 'test' }, false);
  const r = await probe(d.url, d.selector, d.attr, null);
  if (!r.found) return `❌ ${notFoundText(d.selector, r)}\nNothing was saved.`;
  return [
    `🔎 Found: "${r.text}"`,
    r.price == null ? 'Price: no number found' : `Price: ${fmt(r.price, r.currency)}${r.currency ? '' : ' (no currency symbol in the text)'}`,
    r.warning && `⚠️ ${r.warning}`,
    `HTTP ${r.status}, ${r.ms} ms. Nothing was saved.`,
  ].filter(Boolean).join('\n');
}

async function cmdAdd(env, args) {
  const r = await addProduct(env, parseUrlSelector(args, true, '/add <url> <selector> [name]'));
  if (!r.ok) return `❌ ${r.error}\nNot saved. Try /test until it finds the price.`;
  const p = r.product;
  return {
    text: `✅ Added #${p.id} ${p.name}\nCurrent price: ${fmt(p.last_price, p.currency)}\n` +
      `To be notified on a drop: /alert ${p.id} below <price>`,
    buttons: productButtons(p, 'info'),
  };
}

function statusIcon(p) {
  return !p.active ? '⏸' : p.last_error ? '❌' : p.last_checked ? '✅' : '⏳';
}

async function cmdList(env, page) {
  const { results } = await env.DB.prepare('SELECT * FROM products ORDER BY id').all();
  if (!results.length) return 'No products yet. Add one with /add <url> <selector> [name] (see /help).';
  const pages = Math.ceil(results.length / LIST_PAGE_SIZE);
  page = Math.min(Math.max(1, page), pages);
  const slice = results.slice((page - 1) * LIST_PAGE_SIZE, page * LIST_PAGE_SIZE);
  const lines = slice.map((p) => {
    let line = `${statusIcon(p)} #${p.id} ${p.name}\n     ${fmt(p.last_price, p.currency)}`;
    if (p.target_price != null) line += ` · alert ≤ ${fmt(p.target_price, p.currency)}`;
    line += ` · ${p.active ? '' : 'paused · '}checked ${ago(p.last_checked)}`;
    if (p.last_error) line += `\n     ${p.last_error.slice(0, 100)}`;
    return line;
  });
  const buttons = slice.map((p) => [{ text: `${statusIcon(p)} #${p.id} ${p.name}`.slice(0, 60), callback_data: `info:${p.id}` }]);
  const nav = [];
  if (page > 1) nav.push({ text: '‹ Previous', callback_data: `list:${page - 1}` });
  if (page < pages) nav.push({ text: 'Next ›', callback_data: `list:${page + 1}` });
  if (nav.length) buttons.push(nav);
  return {
    text: `📋 ${results.length} product(s)${pages > 1 ? `, page ${page}/${pages}` : ''}  ✅ ok  ❌ error  ⏸ paused  ⏳ new\n\n` +
      `${lines.join('\n\n')}\n\nTap a product for details and actions.`,
    buttons,
  };
}

async function cmdInfo(env, args) {
  const id = needId(args, '/info 3');
  const [prod, hist, alerts] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id),
    env.DB.prepare('SELECT MIN(price) AS low, MAX(price) AS high, COUNT(*) AS n, MIN(checked_at) AS since FROM history WHERE product_id = ?').bind(id),
    env.DB.prepare('SELECT COUNT(*) AS n, MAX(sent_at) AS last FROM alerts WHERE product_id = ?').bind(id),
  ]);
  const p = prod.results[0];
  if (!p) throw httpError(404, 'Product not found');
  const h = hist.results[0];
  const a = alerts.results[0];
  const c = p.currency;
  const status = !p.active
    ? (p.fail_count >= AUTO_PAUSE_FAILS ? `⏸ paused automatically after ${p.fail_count} failed checks` : '⏸ paused')
    : p.last_error ? `❌ failing (${p.fail_count} in a row)` : p.last_checked ? '✅ ok' : '⏳ not checked yet';
  const headerNames = Object.keys(parseHeaders(p.headers) || {});
  const lines = [
    `ℹ️ #${p.id} ${p.name}`,
    `Status: ${status}`,
    `Price: ${fmt(p.last_price, c)} · ${p.target_price != null ? `alert at or below ${fmt(p.target_price, c)}` : 'no alert set'}`,
    h.n ? `Lowest ever ${fmt(h.low, c)} · highest ${fmt(h.high, c)} · ${h.n} price change(s) since ${fmtDay(h.since, env)}` : null,
    `Alerts sent: ${a.n}${a.last ? ` (last ${fmtDate(a.last, env)})` : ''}`,
    `Currency: ${c || 'auto-detect'}`,
    `URL: ${p.url}`,
    `Selector: ${p.selector}${p.attr ? `  (attribute: ${p.attr})` : ''}`,
    headerNames.length ? `Extra headers: ${headerNames.join(', ')}` : null,
    `Last check: ${ago(p.last_checked)}${p.last_checked ? ` (${fmtDate(p.last_checked, env)})` : ''}`,
    p.last_error ? `Last error: ${p.last_error}` : null,
    `Added: ${fmtDay(p.created_at, env)}`,
  ];
  return { text: lines.filter(Boolean).join('\n'), buttons: productButtons(p, 'info') };
}

async function cmdRemove(env, args) {
  const p = await getProduct(env, needId(args, '/remove 3'));
  await deleteProduct(env, p.id);
  return `🗑 Removed #${p.id} ${p.name} and its price history.`;
}

async function cmdSetActive(env, args, active) {
  const p = await updateProduct(env, needId(args, active ? '/resume 3' : '/pause 3'), { active });
  return active
    ? `▶️ Resumed #${p.id} ${p.name}. It's checked again in the next scheduled runs.`
    : `⏸ Paused #${p.id} ${p.name}. Use /resume ${p.id} to start again.`;
}

async function cmdCheckOne(env, args) {
  const p = await getProduct(env, needId(args, '/check 3'));
  return resultLine(p, await checkProduct(env, p));
}

// Checks active products, longest-unchecked first, within the free plan's per-message limits.
async function cmdCheckAll(env) {
  const { results } = await env.DB.prepare(
    'SELECT * FROM products WHERE active = 1 ORDER BY last_checked ASC',
  ).all();
  if (!results.length) return 'No active products. Add one with /add, or /resume a paused one.';
  const started = Date.now();
  const lines = [];
  for (const p of results) {
    if (lines.length >= BOT_CHECK_MAX || Date.now() - started > BOT_CHECK_BUDGET_MS) break;
    lines.push(resultLine(p, await checkProduct(env, p)));
  }
  // Still stale = not checked now and not checked in the last hour (e.g. by an earlier /check).
  const freshSince = new Date(started - CHECK_EVERY_MIN * 60000).toISOString();
  const stale = results
    .slice(lines.length)
    .filter((p) => !p.last_checked || p.last_checked < freshSince).length;
  return `Checked ${lines.length} of ${results.length}:\n${lines.join('\n')}` +
    (stale
      ? `\n\n${stale} product(s) not checked in the last hour (free-plan limit per message). Send /check again to continue with them.`
      : results.length > lines.length ? '\n\nAll other products were checked within the last hour.' : '');
}

async function cmdAlert(env, args) {
  const m = args.match(/^#?(\d+)\s+(?:(?:below|under|at|<=?|≤)\s*)?(.+)$/i);
  if (!m) throw httpError(400, 'Usage: /alert <id> below <price>   or   /alert <id> off');
  const id = Number(m[1]);
  const value = m[2].trim();
  if (/^(off|none|no|clear|remove|0)$/i.test(value)) {
    const p = await updateProduct(env, id, { target_price: '' });
    return `🔕 #${p.id} ${p.name}: alert removed.`;
  }
  const p = await updateProduct(env, id, { target_price: value });
  const c = p.currency;
  let reply = `🔔 #${p.id} ${p.name}: you'll get a message when the price is at or below ${fmt(p.target_price, c)}`;
  if (p.last_price != null) reply += ` (now ${fmt(p.last_price, c)})`;
  if (p.last_price != null && p.last_price <= p.target_price) {
    reply += `.\nIt's already there: the alert comes with the next check, or send /check ${p.id} now.`;
  }
  return reply;
}

async function cmdHistory(env, args) {
  const id = needId(args, '/history 3');
  const [product, rows, range] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id),
    env.DB.prepare('SELECT price, checked_at FROM history WHERE product_id = ? ORDER BY checked_at DESC LIMIT ?')
      .bind(id, BOT_HISTORY_ROWS),
    env.DB.prepare('SELECT MIN(price) AS low, MAX(price) AS high FROM history WHERE product_id = ?').bind(id),
  ]);
  const p = product.results[0];
  if (!p) throw httpError(404, 'Product not found');
  const h = rows.results;
  if (!h.length) return `#${p.id} ${p.name}: no price history yet.`;
  const c = p.currency;
  const lines = h.map((r, i) => {
    const older = h[i + 1];
    const mark = !older ? '•' : r.price < older.price ? '📉' : r.price > older.price ? '📈' : '•';
    return `${mark} ${fmtDate(r.checked_at, env)}   ${fmt(r.price, c)}`;
  });
  const { low, high } = range.results[0];
  return `🕘 #${p.id} ${p.name}: last ${h.length} price change(s), newest first\n${lines.join('\n')}\n\n` +
    `Lowest ever ${fmt(low, c)} · highest ${fmt(high, c)}`;
}

// /edit <id> url|selector|headers <value>: the new setting is tried first and saved only if it works.
async function cmdEdit(env, args) {
  const m = args.match(/^#?(\d+)\s+(url|selector|headers)\s+([\s\S]+)$/i);
  if (!m) {
    throw httpError(400, 'Usage: /edit <id> selector <new selector>\n       /edit <id> url <new url>\n' +
      '       /edit <id> headers {"Accept-Language":"ka"}   (or: off)');
  }
  const p = await getProduct(env, Number(m[1]));
  const field = m[2].toLowerCase();
  const value = straightQuotes(m[3]).trim();
  const patch =
    field === 'url' ? { url: value }
    : field === 'selector' ? splitAttr(value)
    : { headers: /^(off|none|clear|remove)$/i.test(value) ? '' : value };
  const next = { ...p, ...cleanInput(patch, true) };
  let r;
  try {
    r = await probe(next.url, next.selector, next.attr, next.currency, false, parseHeaders(next.headers));
  } catch (err) {
    return `❌ ${errorText(err)}\nNot changed.`;
  }
  if (!r.found) return `❌ ${notFoundText(next.selector, r)}\nNot changed.`;
  if (r.warning) return `❌ ${r.warning}\nFound: "${r.text}"\nNot changed.`;
  const updated = await updateProduct(env, p.id, patch);
  return `✏️ #${p.id} ${p.name}: ${field} updated.\n${resultLine(updated, await checkProduct(env, updated))}`;
}

async function cmdRename(env, args) {
  const m = args.match(/^#?(\d+)\s+([\s\S]+)$/);
  if (!m) throw httpError(400, 'Usage: /rename <id> <new name>');
  const old = await getProduct(env, Number(m[1]));
  const p = await updateProduct(env, old.id, { name: m[2] });
  return `✏️ #${p.id} renamed: ${old.name} → ${p.name}`;
}

async function cmdCurrency(env, args) {
  const m = args.match(/^#?(\d+)\s+(\S+)$/);
  if (!m) throw httpError(400, 'Usage: /currency <id> GEL | USD | GBP | auto');
  const auto = /^auto$/i.test(m[2]);
  const code = auto ? null : normalizeCurrency(m[2]);
  if (!auto && !CURRENCIES[code]) throw httpError(400, 'Use GEL, USD, GBP or auto');
  const p = await updateProduct(env, Number(m[1]), { currency: code || '' });
  return auto
    ? `💱 #${p.id} ${p.name}: currency will be detected from the page on the next check.`
    : `💱 #${p.id} ${p.name}: currency set to ${code}. Price now shown as ${fmt(p.last_price, code)}.`;
}

async function cmdStats(env) {
  const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString();
  const monthAgo = new Date(Date.now() - 30 * 86400000).toISOString();
  const [counts, moves, drop, alerts, hist] = await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(*) AS total, IFNULL(SUM(active), 0) AS active,
      IFNULL(SUM(active = 1 AND last_error IS NOT NULL), 0) AS errors,
      IFNULL(SUM(target_price IS NOT NULL), 0) AS alerting FROM products`),
    env.DB.prepare(`SELECT IFNULL(SUM(price < prev), 0) AS down, IFNULL(SUM(price > prev), 0) AS up FROM (${CHANGES_SQL})`).bind(weekAgo),
    env.DB.prepare(`${CHANGES_SQL} AND h.price < h.prev ORDER BY (h.prev - h.price) / h.prev DESC LIMIT 1`).bind(weekAgo),
    env.DB.prepare('SELECT IFNULL(SUM(sent_at >= ?), 0) AS week, COUNT(*) AS month FROM alerts WHERE sent_at >= ?').bind(weekAgo, monthAgo),
    env.DB.prepare('SELECT COUNT(*) AS n, MIN(checked_at) AS since FROM history'),
  ]);
  const k = counts.results[0];
  const mv = moves.results[0];
  const d = drop.results[0];
  const al = alerts.results[0];
  const hs = hist.results[0];
  const lines = [
    '📊 Stats',
    `Products: ${k.total} (${k.active} active, ${k.total - k.active} paused) · ${k.errors} with errors · ${k.alerting} with an alert`,
    `Price changes, last 7 days: ${mv.down + mv.up} (📉 ${mv.down}, 📈 ${mv.up})`,
    d
      ? `Biggest drop, last 7 days: #${d.product_id} ${d.name} ${fmt(d.prev, d.currency)} → ${fmt(d.price, d.currency)} (−${Math.round(((d.prev - d.price) / d.prev) * 100)}%)`
      : 'Biggest drop, last 7 days: none',
    `Alerts sent: ${al.week} in the last 7 days, ${al.month} in the last 30 days`,
    `History: ${hs.n} price change(s) recorded${hs.since ? ` since ${fmtDay(hs.since, env)}` : ''}`,
    `Automatic checks: about ${k.active * 24} a day (each active product hourly)`,
  ];
  return lines.join('\n');
}

async function cmdExport(env) {
  const [prods, hist] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM products ORDER BY id'),
    env.DB.prepare(`SELECT h.product_id, p.name, h.price, p.currency, h.checked_at, h.raw_text
      FROM history h JOIN products p ON p.id = h.product_id ORDER BY h.checked_at DESC LIMIT ?`).bind(EXPORT_HISTORY_MAX),
  ]);
  const day = localNow(env).date;
  const productCols = ['id', 'name', 'url', 'selector', 'attr', 'currency', 'target_price', 'active',
    'last_price', 'last_checked', 'last_error', 'created_at'];
  const historyCols = ['product_id', 'name', 'price', 'currency', 'checked_at', 'raw_text'];
  await sendDocument(env, `products-${day}.csv`, toCsv(productCols, prods.results), `📦 ${prods.results.length} product(s)`);
  await sendDocument(env, `price-history-${day}.csv`, toCsv(historyCols, hist.results),
    `🕘 ${hist.results.length} price change(s)${hist.results.length >= EXPORT_HISTORY_MAX ? ` (newest ${EXPORT_HISTORY_MAX})` : ''}`);
  return null; // the files are the reply
}

// CSV that Excel opens correctly with Georgian/₾ text (UTF-8 byte-order mark, CRLF lines).
function toCsv(cols, rows) {
  const cell = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return '\uFEFF' + [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n');
}

/* --- reply helpers */

function resultLine(p, r) {
  if (!r.ok) return `❌ #${p.id} ${p.name}: ${r.error}`;
  const c = r.currency;
  const change =
    r.old_price == null ? '' :
    r.price < r.old_price ? ` 📉 was ${fmt(r.old_price, c)}` :
    r.price > r.old_price ? ` 📈 was ${fmt(r.old_price, c)}` : ' (unchanged)';
  return `✅ #${p.id} ${p.name}: ${fmt(r.price, c)}${change}${r.alerted ? ' 🔔 alert sent' : ''}`;
}

function notFoundText(selector, r) {
  return `"${selector}" matched nothing${r.truncated ? ' in the first 3 MB' : ''} (HTTP ${r.status}).\n` +
    `If the price isn't in the page source (Ctrl+U), the site loads it with JavaScript; ` +
    `try: meta[itemprop=price]@content`;
}

function ago(iso) {
  if (!iso) return 'never';
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

// "19 Dec, 13:05" in TIME_ZONE
function fmtDate(iso, env) {
  return new Date(iso).toLocaleString('en-GB', {
    day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: timeZone(env),
  });
}

// "19 Dec 2026" in TIME_ZONE
function fmtDay(iso, env) {
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: timeZone(env) });
}

/* ----------------------------------------------------------------- helpers */

// 1299.5 → "1,299.50 ₾" | "$1,299.50" | "£1,299.50" | "1,299.50 €" (unknown label)
function fmt(value, currency) {
  if (value == null) return '-';
  const n = value.toLocaleString('en-US', {
    minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  const c = CURRENCIES[currency];
  if (c) return c.after ? `${n} ${c.symbol}` : `${c.symbol}${n}`;
  return currency ? `${n} ${currency}` : n;
}

function errorText(err) {
  return err?.name === 'TimeoutError' ? 'Site did not answer in time' : err?.message || String(err);
}

function clampInt(v, fallback, min, max) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

async function readJson(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    throw httpError(400, 'Body must be JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'Body must be a JSON object');
  }
  return body;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/* ------------------------------------------------------------ admin page */
// Plain HTML + vanilla JS, no external files. (String.raw keeps backslashes as written;
// the page script avoids backticks and "${" so it can live inside this template.)

const PAGE_HTML = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<link rel="icon" href="data:,">
<title>Price Watcher</title>
<style>
:root{--bg:#f6f7f9;--card:#fff;--text:#1b1f24;--muted:#667085;--line:#e4e7ec;--accent:#2563eb;--ok:#15803d;--bad:#b42318;--series:#257de0}
@media (prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#181b21;--text:#e6e8eb;--muted:#9aa3af;--line:#2a2f37;--accent:#60a5fa;--ok:#4ade80;--bad:#f87171;--series:#338ced}}
*{box-sizing:border-box}
body{margin:0;font:14px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--text)}
main{max-width:1100px;margin:0 auto;padding:20px}
header{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:16px}
header h1{font-size:20px;margin:0 auto 0 0}
h2{font-size:16px;margin:0 0 12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px;margin-bottom:16px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px}
.wide{grid-column:1/-1}
label{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--muted)}
input,select,textarea{font:inherit;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--text)}
textarea{font-family:ui-monospace,Menlo,monospace;font-size:12px;width:100%;min-height:110px}
button{font:inherit;padding:7px 12px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--text);cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}
button.small{padding:3px 8px;font-size:12px}
button:disabled{opacity:.5;cursor:wait}
.row{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;align-items:center}
.actions{display:flex;gap:4px;flex-wrap:wrap}
.toolbar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px}
.toolbar input{flex:1;min-width:180px}
.wrap{overflow-x:auto}
table{width:100%;border-collapse:collapse}
th,td{text-align:left;padding:8px 6px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:12px;color:var(--muted);font-weight:600}
td.num{font-variant-numeric:tabular-nums;white-space:nowrap}
.muted{color:var(--muted);font-size:12px}
.ok{color:var(--ok)}.bad{color:var(--bad)}
tr.hit td{background:color-mix(in srgb,var(--ok) 10%,transparent)}
.out{margin-top:10px;padding:10px;border-radius:8px;background:var(--bg);white-space:pre-wrap;font-family:ui-monospace,Menlo,monospace;font-size:12px}
a{color:var(--accent);text-decoration:none}
details summary{cursor:pointer;font-weight:600}
dialog{border:1px solid var(--line);border-radius:10px;background:var(--card);color:var(--text);max-width:720px;width:95%}
#toast{position:fixed;bottom:16px;left:50%;transform:translateX(-50%);background:var(--text);color:var(--bg);padding:8px 14px;border-radius:8px;max-width:90%}
/* history chart: one series (no legend), recessive grid, dashed target, crosshair + tooltip */
.chart{position:relative;margin:4px 0 12px}
.chart svg{display:block;width:100%;height:auto;overflow:visible;outline:none}
.chart svg:focus-visible{outline:2px solid var(--accent);outline-offset:4px;border-radius:4px}
.chart .grid-line{stroke:var(--line);stroke-width:1}
.chart .axis-label{fill:var(--muted);font-size:11px}
.chart .series-line{fill:none;stroke:var(--series);stroke-width:2;stroke-linejoin:round;stroke-linecap:round}
.chart .series-area{fill:var(--series);opacity:.1}
.chart .target-line{stroke:var(--muted);stroke-width:1.5;stroke-dasharray:6 4}
.chart .target-label{fill:var(--muted);font-size:11px}
.chart .end-dot{fill:var(--series);stroke:var(--card);stroke-width:2}
.chart .crosshair{stroke:var(--muted);stroke-width:1}
.chart .hover-dot{fill:var(--series);stroke:var(--card);stroke-width:2}
.tip{position:absolute;top:0;pointer-events:none;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:6px 10px;box-shadow:0 2px 8px rgba(0,0,0,.12);font-size:12px;white-space:nowrap;transform:translateX(-50%)}
.tip strong{display:block;font-size:14px;font-variant-numeric:tabular-nums}
.tip span{color:var(--muted)}
</style>
</head>
<body>
<main>
<header>
  <h1>Price Watcher</h1>
  <span id="tools" class="actions" hidden>
    <button id="runBatch" title="Runs what the 5-minute cron runs: only products whose hourly check is due">Run due checks</button>
    <button id="tgSetup" title="Registers this worker as the bot's webhook and sets the command menu">Connect Telegram bot</button>
    <button id="tgTest">Test Telegram</button>
    <button id="logout">Log out</button>
  </span>
</header>

<section id="login" class="card" hidden>
  <form id="loginForm" class="row" style="margin:0;align-items:flex-end">
    <label style="flex:1">Admin token<input id="tokenInput" type="password" required autocomplete="current-password"></label>
    <button class="primary">Unlock</button>
  </form>
</section>

<div id="app" hidden>
  <section class="card">
    <h2 id="formTitle">Add product</h2>
    <form id="pForm">
      <div class="grid">
        <label>Name<input name="name" required placeholder="Headphones XYZ"></label>
        <label>Target price<input name="target_price" inputmode="decimal" placeholder="alert at or below"></label>
        <label>Currency<select name="currency">
          <option value="">Auto-detect from page</option>
          <option value="GEL">GEL - Georgian lari (₾)</option>
          <option value="USD">USD - US dollar ($)</option>
          <option value="GBP">GBP - Pound sterling (£)</option>
        </select></label>
        <label class="wide">Page URL<input name="url" type="url" required placeholder="https://shop.example/product/123"></label>
        <label>CSS selector<input name="selector" required placeholder=".price  #price  span.amount"></label>
        <label>Attribute (optional)<input name="attr" placeholder="empty = read text; e.g. content"></label>
        <label class="wide">Extra request headers (optional JSON, for shops that need a language or cookie)<input name="headers" placeholder='{"Accept-Language": "ka", "Cookie": "currency=GEL"}'></label>
      </div>
      <div class="row">
        <button type="button" id="testBtn">Test selector</button>
        <button class="primary" id="saveBtn">Add product</button>
        <button type="button" id="cancelEdit" hidden>Cancel edit</button>
      </div>
      <div id="testOut" class="out" hidden></div>
    </form>
  </section>

  <section class="card">
    <details id="bulkBox">
      <summary>Bulk add</summary>
      <p class="muted">One product per line, like the Telegram /add command: <code>url selector name</code>. Use <code>|</code> before the name if the selector has plain words (<code>div span | Lamp</code>), and <code>@content</code> to read an attribute. Every line is tested first; only working ones are saved. Lines starting with # are ignored.</p>
      <textarea id="bulkText" placeholder="https://shop.ge/tv .price Samsung TV&#10;https://shop.co.uk/book span.amount | Some Book&#10;https://shop.com/x meta[itemprop=price]@content Phone"></textarea>
      <div class="row"><button class="primary" id="bulkBtn">Test and add all</button></div>
      <div id="bulkOut" class="out" hidden></div>
    </details>
  </section>

  <section class="card">
    <div class="toolbar">
      <input id="search" type="search" placeholder="Search name or URL" aria-label="Search products">
      <select id="sort" aria-label="Sort products">
        <option value="name">Sort: name</option>
        <option value="price-asc">Price: low to high</option>
        <option value="price-desc">Price: high to low</option>
        <option value="target">Closest to target</option>
        <option value="status">Problems first</option>
        <option value="checked">Least recently checked</option>
      </select>
      <button id="exportBtn" title="Download all products and their history as JSON">Export JSON</button>
      <button id="importBtn" title="Add products (and history) from an export file">Import JSON</button>
      <input id="importFile" type="file" accept="application/json,.json" hidden>
    </div>
    <div class="wrap"><table>
      <thead><tr><th>Product</th><th>Current</th><th>Target</th><th>Last check</th><th>Status</th><th></th></tr></thead>
      <tbody id="rows"></tbody>
    </table></div>
    <p id="empty" class="muted" hidden></p>
  </section>
</div>

<dialog id="histDlg">
  <h2 id="histTitle"></h2>
  <div id="chart" class="chart" hidden></div>
  <div class="wrap" style="max-height:40vh;overflow:auto"><table>
    <thead><tr><th>When</th><th>Price</th><th>Raw text</th></tr></thead>
    <tbody id="histRows"></tbody>
  </table></div>
  <div class="row"><button id="histClose">Close</button></div>
</dialog>
<div id="toast" hidden></div>
</main>

<script>
var token = localStorage.getItem('pw_token') || '';
var editingId = null;
var products = [];
var form = document.getElementById('pForm');
var SVGNS = 'http://www.w3.org/2000/svg';
function $(id) { return document.getElementById(id); }

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
// Same format as the worker's fmt(): "1,299.50 ₾", "$1,299.50", "£1,299.50"
var CUR = { GEL: ['₾', true], USD: ['$', false], GBP: ['£', false] };
function money(v, c) {
  if (v == null) return '-';
  var n = v.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(v) ? 0 : 2, maximumFractionDigits: 2 });
  var k = CUR[c];
  if (k) return k[1] ? n + ' ' + k[0] : k[0] + n;
  return c ? n + ' ' + c : n;
}
function ago(iso) {
  if (!iso) return 'never';
  var s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + ' min ago';
  if (s < 86400) return Math.floor(s / 3600) + ' h ago';
  return Math.floor(s / 86400) + ' d ago';
}
function toast(msg) {
  var t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(function () { t.hidden = true; }, 5000);
}

async function api(path, method, body) {
  var res = await fetch(path, {
    method: method || 'GET',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: body ? JSON.stringify(body) : undefined
  });
  var data = await res.json().catch(function () { return {}; });
  if (res.status === 401) { logout(); throw new Error('Wrong token'); }
  if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
  return data;
}

function showApp(on) { $('login').hidden = on; $('app').hidden = !on; $('tools').hidden = !on; }
function logout() { token = ''; localStorage.removeItem('pw_token'); showApp(false); }

async function load() { products = await api('/api/products'); render(); }

/* --- search and sort (client-side, no extra requests) */
function statusRank(p) { return !p.active ? 3 : p.last_error ? 0 : !p.last_checked ? 1 : 2; }
function visibleProducts() {
  var q = $('search').value.trim().toLowerCase();
  var list = products.filter(function (p) {
    return !q || p.name.toLowerCase().indexOf(q) !== -1 || p.url.toLowerCase().indexOf(q) !== -1;
  });
  var big = Number.POSITIVE_INFINITY;
  var by = {
    'name': function (a, b) { return a.name.localeCompare(b.name); },
    'price-asc': function (a, b) { return (a.last_price == null ? big : a.last_price) - (b.last_price == null ? big : b.last_price); },
    'price-desc': function (a, b) { return (b.last_price == null ? -1 : b.last_price) - (a.last_price == null ? -1 : a.last_price); },
    'target': function (a, b) {
      var ra = a.target_price && a.last_price != null ? a.last_price / a.target_price : big;
      var rb = b.target_price && b.last_price != null ? b.last_price / b.target_price : big;
      return ra - rb;
    },
    'status': function (a, b) { return statusRank(a) - statusRank(b) || (b.fail_count - a.fail_count); },
    'checked': function (a, b) { return String(a.last_checked || '').localeCompare(String(b.last_checked || '')); }
  }[$('sort').value];
  return list.sort(function (a, b) { return by(a, b) || a.name.localeCompare(b.name); });
}
$('search').addEventListener('input', render);
$('sort').addEventListener('change', render);

function btn(act, label, id) {
  return '<button class="small" data-act="' + act + '" data-id="' + id + '">' + label + '</button>';
}
function render() {
  var list = visibleProducts();
  $('empty').hidden = list.length > 0;
  $('empty').textContent = products.length ? 'No products match the search.' : 'No products yet. Add one above.';
  $('rows').innerHTML = list.map(function (p) {
    var hit = p.target_price != null && p.last_price != null && p.last_price <= p.target_price;
    var status = !p.active ? '<span class="muted">paused' + (p.fail_count ? ' · ' + p.fail_count + ' errors' : '') + '</span>'
      : p.last_error ? '<span class="bad">error x' + p.fail_count + '</span>'
      : p.last_checked ? '<span class="ok">ok</span>' : '<span class="muted">pending</span>';
    return '<tr class="' + (hit ? 'hit' : '') + '">'
      + '<td><a href="' + esc(p.url) + '" target="_blank" rel="noopener noreferrer">' + esc(p.name) + '</a> <span class="muted">#' + p.id + '</span>'
      + '<div class="muted">' + esc(p.selector) + (p.attr ? ' [' + esc(p.attr) + ']' : '') + (p.headers ? ' · extra headers' : '') + '</div>'
      + (p.last_error ? '<div class="muted bad">' + esc(p.last_error) + '</div>' : '') + '</td>'
      + '<td class="num">' + esc(money(p.last_price, p.currency)) + '</td>'
      + '<td class="num">' + esc(money(p.target_price, p.currency)) + '</td>'
      + '<td class="muted" title="' + esc(p.last_checked || '') + '">' + ago(p.last_checked) + '</td>'
      + '<td>' + status + '</td>'
      + '<td><div class="actions">' + btn('check', 'Check', p.id) + btn('hist', 'History', p.id)
      + btn('edit', 'Edit', p.id) + btn('toggle', p.active ? 'Pause' : 'Resume', p.id)
      + btn('del', 'Delete', p.id) + '</div></td></tr>';
  }).join('');
}

$('rows').addEventListener('click', async function (e) {
  var b = e.target.closest('button[data-act]');
  if (!b) return;
  var id = Number(b.dataset.id);
  var p = products.find(function (x) { return x.id === id; });
  b.disabled = true;
  try {
    switch (b.dataset.act) {
      case 'check':
        var r = await api('/api/products/' + id + '/check', 'POST');
        toast(r.ok ? p.name + ': ' + money(r.price, r.currency) + (r.alerted ? ' (alert sent)' : '') : p.name + ': ' + r.error);
        await load();
        break;
      case 'hist': await showHistory(p); break;
      case 'edit': startEdit(p); break;
      case 'toggle': await api('/api/products/' + id, 'PUT', { active: !p.active }); await load(); break;
      case 'del':
        if (confirm('Delete "' + p.name + '" and its history?')) { await api('/api/products/' + id, 'DELETE'); await load(); }
        break;
    }
  } catch (err) { toast(err.message); }
  finally { b.disabled = false; }
});

function formValues() {
  var o = {};
  new FormData(form).forEach(function (v, k) { o[k] = String(v).trim(); });
  return o;
}
function startEdit(p) {
  editingId = p.id;
  var sel = form.elements.currency;
  if (p.currency && !Array.prototype.some.call(sel.options, function (o) { return o.value === p.currency; })) {
    sel.add(new Option(p.currency, p.currency)); // older free-text label, e.g. "€"
  }
  ['name', 'url', 'selector', 'attr', 'target_price', 'currency', 'headers'].forEach(function (k) {
    form.elements[k].value = p[k] == null ? '' : p[k];
  });
  $('formTitle').textContent = 'Edit: ' + p.name;
  $('saveBtn').textContent = 'Save changes';
  $('cancelEdit').hidden = false;
  form.scrollIntoView({ behavior: 'smooth' });
}
function resetForm() {
  editingId = null;
  form.reset();
  $('formTitle').textContent = 'Add product';
  $('saveBtn').textContent = 'Add product';
  $('cancelEdit').hidden = true;
  $('testOut').hidden = true;
}
$('cancelEdit').addEventListener('click', resetForm);

form.addEventListener('submit', async function (e) {
  e.preventDefault();
  var b = $('saveBtn');
  b.disabled = true;
  try {
    if (editingId) {
      await api('/api/products/' + editingId, 'PUT', formValues());
      toast('Saved');
    } else {
      var p = await api('/api/products', 'POST', formValues());
      toast(p.last_error ? 'Added, but the first check failed: ' + p.last_error : 'Added. Current price: ' + money(p.last_price, p.currency));
    }
    resetForm();
    await load();
  } catch (err) { toast(err.message); }
  finally { b.disabled = false; }
});

$('testBtn').addEventListener('click', async function () {
  var v = formValues();
  var out = $('testOut');
  var b = this;
  out.hidden = false;
  out.textContent = 'Fetching...';
  b.disabled = true;
  try {
    var r = await api('/api/test', 'POST', { url: v.url, selector: v.selector, attr: v.attr, currency: v.currency, headers: v.headers });
    out.textContent = r.found
      ? 'Found text:   "' + r.text + '"\nParsed price: ' + (r.price == null ? '(no number found)' : money(r.price, r.currency || v.currency))
        + '\nCurrency:     ' + (r.currency || 'no symbol in text' + (v.currency ? ' (will use ' + v.currency + ')' : ''))
        + (r.warning ? '\nWARNING:      ' + r.warning : '') + '\nHTTP ' + r.status + ', ' + r.ms + ' ms'
      : 'The selector matched nothing (HTTP ' + r.status + (r.truncated ? ', gave up after 3 MB' : '') + ').\nTip: open the page, press Ctrl+U and search for the price. If it is not in the source,\nthe site loads it with JavaScript. Try a meta tag instead, e.g. selector meta[itemprop="price"], attribute content.';
  } catch (err) { out.textContent = 'Error: ' + err.message; }
  finally { b.disabled = false; }
});

/* --- bulk add: sent in chunks of 10 lines, one request each (free-plan limits per request) */
$('bulkBtn').addEventListener('click', async function () {
  var lines = $('bulkText').value.split('\n').map(function (l) { return l.trim(); })
    .filter(function (l) { return l && l.charAt(0) !== '#'; });
  var out = $('bulkOut');
  if (!lines.length) { toast('Paste at least one line'); return; }
  var b = this; b.disabled = true;
  out.hidden = false; out.textContent = '';
  var added = 0;
  try {
    for (var i = 0; i < lines.length; i += 10) {
      out.textContent += 'Testing ' + (i + 1) + '-' + Math.min(i + 10, lines.length) + ' of ' + lines.length + '...\n';
      var res = await api('/api/bulk', 'POST', { lines: lines.slice(i, i + 10) });
      res.forEach(function (r) {
        if (r.ok) added++;
        out.textContent += (r.ok
          ? 'OK   #' + r.product.id + ' ' + r.product.name + ': ' + money(r.product.last_price, r.product.currency)
          : 'FAIL ' + r.line + '\n     ' + r.error.replace(/\n/g, ' ')) + '\n';
      });
    }
    out.textContent += 'Done: ' + added + ' of ' + lines.length + ' added.';
    await load();
  } catch (err) { out.textContent += 'Error: ' + err.message; }
  finally { b.disabled = false; }
});

/* --- export / import JSON */
$('exportBtn').addEventListener('click', async function () {
  try {
    var data = await api('/api/export');
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    a.download = 'price-watcher-' + new Date().toISOString().slice(0, 10) + '.json';
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
    toast('Exported ' + data.products.length + ' product(s) and ' + data.history.length + ' history row(s)');
  } catch (err) { toast(err.message); }
});
$('importBtn').addEventListener('click', function () { $('importFile').click(); });
$('importFile').addEventListener('change', async function () {
  var f = this.files[0];
  this.value = '';
  if (!f) return;
  try {
    var data = JSON.parse(await f.text());
    var r = await api('/api/import', 'POST', data);
    toast('Imported ' + r.added + ' product(s), ' + r.history + ' history row(s)' + (r.skipped ? '; ' + r.skipped + ' already watched' : '')
      + (r.invalid ? '; ' + r.invalid + ' invalid' : '') + (r.truncated ? '; only the newest history rows were kept' : ''));
    await load();
  } catch (err) { toast('Import failed: ' + err.message); }
});

/* --- history dialog with chart */
async function showHistory(p) {
  var h = await api('/api/products/' + p.id + '/history?limit=500');
  $('histTitle').textContent = p.name + ': price history';
  $('histRows').innerHTML = h.length ? h.map(function (r) {
    return '<tr><td class="muted">' + esc(new Date(r.checked_at).toLocaleString()) + '</td><td class="num">'
      + esc(money(r.price, p.currency)) + '</td><td class="muted">' + esc(r.raw_text) + '</td></tr>';
  }).join('') : '<tr><td colspan="3" class="muted">No history yet.</td></tr>';
  $('histDlg').showModal();
  drawChart(p, h);
}
$('histClose').addEventListener('click', function () { $('histDlg').close(); });

function el(name, attrs, parent) {
  var n = document.createElementNS(SVGNS, name);
  Object.keys(attrs).forEach(function (k) { n.setAttribute(k, attrs[k]); });
  if (parent) parent.appendChild(n);
  return n;
}
function shortDate(t) { return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }); }

// Step line: a price holds until the next change. The table below is the chart's table view.
function drawChart(p, h) {
  var box = $('chart');
  box.innerHTML = '';
  box.hidden = h.length === 0;
  if (!h.length) return;
  var pts = h.slice().reverse().map(function (r) { return { t: Date.parse(r.checked_at), v: r.price }; });
  var W = 640, H = 220, R = 110, T = 14, B = 26;
  var t0 = pts[0].t, t1 = Math.max(Date.now(), pts[pts.length - 1].t);
  if (t1 - t0 < 3600000) t1 = t0 + 3600000;
  var vals = pts.map(function (q) { return q.v; });
  if (p.target_price != null) vals.push(p.target_price);
  var lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
  var pad = (hi - lo) * 0.12 || Math.abs(hi) * 0.05 || 1;
  // Round tick values (1, 2, 2.5 or 5 x 10^n apart); the axis spans whole ticks.
  var raw = (hi - lo + 2 * pad) / 3, mag = Math.pow(10, Math.floor(Math.log10(raw)));
  var step = [1, 2, 2.5, 5, 10].map(function (k) { return k * mag; }).find(function (k) { return k >= raw; });
  lo = Math.max(0, Math.floor((lo - pad) / step) * step); hi = Math.ceil((hi + pad) / step) * step;
  var ticks = [];
  for (var tv = lo; tv <= hi + step / 2; tv += step) ticks.push(Math.round(tv * 100) / 100);
  var labels = ticks.map(function (v) { return money(v, p.currency); });
  var L = 12 + 7 * Math.max.apply(null, labels.map(function (s) { return s.length; })); // fits the widest label
  function x(t) { return L + (t - t0) / (t1 - t0) * (W - L - R); }
  function y(v) { return T + (hi - v) / (hi - lo) * (H - T - B); }

  var svg = el('svg', { viewBox: '0 0 ' + W + ' ' + H, role: 'img', tabindex: '0',
    'aria-label': p.name + ' price history, ' + pts.length + ' change(s). Use the left and right arrow keys to read values.' }, box);
  ticks.forEach(function (v, i) { // recessive gridlines with round value labels
    el('line', { 'class': 'grid-line', x1: L, x2: W - R, y1: y(v), y2: y(v) }, svg);
    el('text', { 'class': 'axis-label', x: L - 8, y: y(v) + 4, 'text-anchor': 'end' }, svg).textContent = labels[i];
  });
  el('text', { 'class': 'axis-label', x: L, y: H - 6 }, svg).textContent = shortDate(t0);
  el('text', { 'class': 'axis-label', x: W - R, y: H - 6, 'text-anchor': 'end' }, svg).textContent = 'now';

  var d = 'M' + x(pts[0].t) + ',' + y(pts[0].v);
  for (var j = 1; j < pts.length; j++) d += 'H' + x(pts[j].t) + 'V' + y(pts[j].v);
  d += 'H' + x(t1);
  el('path', { 'class': 'series-area', d: d + 'V' + y(lo) + 'H' + x(t0) + 'Z' }, svg);
  if (p.target_price != null) { // reference line under the data line, named at its end
    el('line', { 'class': 'target-line', x1: L, x2: W - R, y1: y(p.target_price), y2: y(p.target_price) }, svg);
    el('text', { 'class': 'target-label', x: W - R + 6, y: y(p.target_price) + 4 }, svg).textContent = 'Target ' + money(p.target_price, p.currency);
  }
  el('path', { 'class': 'series-line', d: d }, svg);
  el('circle', { 'class': 'end-dot', cx: x(t1), cy: y(pts[pts.length - 1].v), r: 4 }, svg);

  // Hover / keyboard layer: the crosshair snaps to the nearest price change.
  var cross = el('line', { 'class': 'crosshair', y1: T, y2: H - B, visibility: 'hidden' }, svg);
  var dot = el('circle', { 'class': 'hover-dot', r: 4, visibility: 'hidden' }, svg);
  var tip = document.createElement('div');
  tip.className = 'tip'; tip.hidden = true;
  var tipValue = document.createElement('strong'), tipDate = document.createElement('span');
  tip.appendChild(tipValue); tip.appendChild(tipDate); box.appendChild(tip);
  var current = pts.length - 1;
  function show(k) {
    current = k;
    var q = pts[k], px = x(q.t), py = y(q.v);
    cross.setAttribute('x1', px); cross.setAttribute('x2', px); cross.setAttribute('visibility', 'visible');
    dot.setAttribute('cx', px); dot.setAttribute('cy', py); dot.setAttribute('visibility', 'visible');
    tipValue.textContent = money(q.v, p.currency);
    var prev = k > 0 ? pts[k - 1].v : null;
    tipDate.textContent = new Date(q.t).toLocaleString() + (prev != null ? (q.v < prev ? '  ▼ from ' : '  ▲ from ') + money(prev, p.currency) : '  first price');
    tip.hidden = false;
    tip.style.left = Math.min(Math.max(px / W * 100, 15), 85) + '%';
    tip.style.top = Math.max(0, py / H * box.clientHeight - 58) + 'px';
  }
  function hide() { cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); tip.hidden = true; }
  svg.addEventListener('pointermove', function (e) {
    var r = svg.getBoundingClientRect(), px = (e.clientX - r.left) * W / r.width, best = 0;
    pts.forEach(function (q, k) { if (Math.abs(x(q.t) - px) < Math.abs(x(pts[best].t) - px)) best = k; });
    show(best);
  });
  svg.addEventListener('pointerleave', hide);
  svg.addEventListener('focus', function () { show(current); });
  svg.addEventListener('blur', hide);
  svg.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowLeft') { show(Math.max(0, current - 1)); e.preventDefault(); }
    if (e.key === 'ArrowRight') { show(Math.min(pts.length - 1, current + 1)); e.preventDefault(); }
  });
}

$('runBatch').addEventListener('click', async function () {
  var b = this; b.disabled = true;
  try {
    var r = await api('/api/run', 'POST');
    var bad = r.filter(function (x) { return !x.ok; }).length;
    toast(r.length ? 'Checked ' + r.length + ' product(s)' + (bad ? ', ' + bad + ' failed' : '') : 'Nothing due: every product was checked within the last hour');
    await load();
  } catch (err) { toast(err.message); }
  finally { b.disabled = false; }
});
$('tgTest').addEventListener('click', async function () {
  try { await api('/api/telegram-test', 'POST'); toast('Message sent. Check Telegram.'); }
  catch (err) { toast(err.message); }
});
$('tgSetup').addEventListener('click', async function () {
  var b = this; b.disabled = true;
  try { var r = await api('/api/telegram-setup', 'POST'); toast('Bot connected. Send /help to your bot. (' + r.webhook + ')'); }
  catch (err) { toast(err.message); }
  finally { b.disabled = false; }
});
$('logout').addEventListener('click', logout);
$('loginForm').addEventListener('submit', async function (e) {
  e.preventDefault();
  token = $('tokenInput').value.trim();
  try {
    await load();
    localStorage.setItem('pw_token', token);
    $('tokenInput').value = '';
    showApp(true);
  } catch (err) { toast(err.message); }
});

if (token) { showApp(true); load().catch(function (err) { toast(err.message); }); }
else showApp(false);
</script>
</body>
</html>`;
