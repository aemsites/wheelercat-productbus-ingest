/**
 * Maps a source query-index.json row (used equipment) to a Product Bus entry.
 *
 * Source fields: path, title, date, description, image, model, year, price,
 *   hours, rating, serialNum, usedHotline, location
 */

/**
 * Normalize the trailing segment of a source path into a SKU.
 * The path last segment is unique across the feed (serialNum is NOT).
 * @param {string} sourcePath
 * @returns {string}
 */
export function skuFromPath(sourcePath) {
  const segments = String(sourcePath || '')
    .split('/')
    .filter(Boolean);
  return segments[segments.length - 1] || '';
}

/** Normalize a path fragment to a single leading slash and no trailing slash. */
function normalizeSegment(p) {
  return `/${String(p || '').replace(/^\/+|\/+$/g, '')}`;
}

/**
 * Build the Product Bus storage path by replacing a leading source prefix with
 * a target prefix.
 *
 * e.g. sourcePrefix "/used-equipment", targetPrefix "/used":
 *   "/used-equipment/water-trucks/foo" -> "/used/water-trucks/foo"
 *
 * If the source path does not start with `sourcePrefix`, the target prefix is
 * simply prepended to the full source path.
 *
 * @param {string} sourcePath
 * @param {{ sourcePrefix?: string, targetPrefix?: string }} [opts]
 * @returns {string}
 */
export function buildPath(sourcePath, opts = {}) {
  const { sourcePrefix = '', targetPrefix = '' } = opts;
  const src = normalizeSegment(sourcePath);
  const from = sourcePrefix ? normalizeSegment(sourcePrefix) : '';
  const to = targetPrefix ? normalizeSegment(targetPrefix) : '';

  let rest = src;
  if (from && (src === from || src.startsWith(`${from}/`))) {
    rest = src.slice(from.length); // keep everything after the matched prefix
  }
  return `${to}${rest}`.replace(/\/{2,}/g, '/').toLowerCase();
}

/**
 * Classify a source price string and, when applicable, produce a Product Bus
 * price object.
 *
 * Returns a `type` so the signal is never lost:
 *   - "fixed"       -> a real numeric price; `price` is populated
 *   - "quote"       -> "Request a Quote for Pricing"; no `price`
 *   - "unavailable" -> "N/A", "$0", empty, or unparseable; no `price`
 *
 * @param {string} raw
 * @returns {{ type: 'fixed'|'quote'|'unavailable', price: ({ final: string, currency: string } | null) }}
 */
export function classifyPrice(raw) {
  const text = String(raw ?? '').trim();
  const digits = text.replace(/[^0-9.]/g, '');
  const num = Number(digits);

  if (digits && !Number.isNaN(num) && num > 0) {
    return { type: 'fixed', price: { final: digits, currency: 'USD' } };
  }
  if (/quote/i.test(text)) {
    return { type: 'quote', price: null };
  }
  return { type: 'unavailable', price: null };
}

/**
 * Strip the query string from an image URL so the media bus fetches the
 * full-resolution source asset.
 * @param {string} url
 * @returns {string}
 */
export function cleanImageUrl(url) {
  if (!url) return '';
  const idx = url.indexOf('?');
  return idx === -1 ? url : url.slice(0, idx);
}

/**
 * Extract category segments from a source path: everything between the source
 * prefix and the final product slug.
 *
 * e.g. sourcePrefix "/used-equipment":
 *   "/used-equipment/wt-vibratory-plate-compactors/2021-multiquip-vp-mvc82-6"
 *     -> ["wt-vibratory-plate-compactors"]
 *
 * @param {string} sourcePath
 * @param {string} [sourcePrefix]
 * @returns {string[]}
 */
export function categoriesFromPath(sourcePath, sourcePrefix = '') {
  const src = normalizeSegment(sourcePath);
  const from = sourcePrefix ? normalizeSegment(sourcePrefix) : '';
  let rest = src;
  if (from && (src === from || src.startsWith(`${from}/`))) {
    rest = src.slice(from.length);
  }
  const segments = rest.split('/').filter(Boolean);
  return segments.slice(0, -1); // drop the trailing product slug
}

/**
 * Derive a brand from the model's first token.
 * "K-tec PAN 1237 R" -> "K-tec"
 * @param {string} model
 * @returns {string}
 */
export function brandFromModel(model) {
  if (!model) return '';
  return String(model).trim().split(/\s+/)[0] || '';
}

/**
 * Map a single source row to a Product Bus entry.
 * @param {Record<string, string>} row
 * @param {{ sourcePrefix?: string, targetPrefix?: string }} opts
 * @returns {object}
 */
export function mapRow(row, { sourcePrefix, targetPrefix } = {}) {
  const path = buildPath(row.path, { sourcePrefix, targetPrefix });
  const sku = skuFromPath(row.path);
  const { type: priceType, price } = classifyPrice(row.price);
  const image = cleanImageUrl(row.image);
  const brand = brandFromModel(row.model);
  const categories = categoriesFromPath(row.path, sourcePrefix);

  /** @type {Record<string, string>} */
  const custom = {};
  for (const key of ['model', 'year', 'hours', 'rating', 'serialNum', 'usedHotline', 'location']) {
    const value = row[key];
    if (value !== undefined && value !== null && value !== '') {
      custom[key] = String(value);
    }
  }
  if (categories.length) custom.categories = categories;
  // Preserve the pricing signal so "Request a Quote" / unavailable is never lost.
  custom.priceType = priceType;
  if (row.price !== undefined && row.price !== null && String(row.price).trim() !== '') {
    custom.sourcePrice = String(row.price);
  }

  const entry = {
    sku,
    name: row.title,
    path,
    availability: 'InStock',
    itemCondition: 'UsedCondition',
    metadata: {
      robots: 'noindex, nofollow',
    },
    custom,
  };

  if (brand) entry.brand = brand;
  if (price) entry.price = price;
  if (image) {
    entry.images = [{ url: image }];
  }

  return entry;
}

/**
 * Map an array of source rows to Product Bus entries.
 * @param {Array<Record<string, string>>} rows
 * @param {{ pathPrefix: string }} opts
 * @returns {object[]}
 */
export function mapRows(rows, opts) {
  return rows.map((row) => mapRow(row, opts));
}
