/**
 * Product Bus API client with bulk ingestion, throttling and retry/backoff.
 *
 * Bulk endpoint: POST /{org}/sites/{site}/catalog/*
 * - Max 50 products per request (hard API limit).
 * - Retries on 429 and 5xx with exponential backoff.
 * - Limits concurrency and spaces out requests to stay within quotas.
 */

const MAX_BATCH_SIZE = 50;

/**
 * Split an array into chunks of at most `size`.
 * @template T
 * @param {T[]} arr
 * @param {number} size
 * @returns {T[][]}
 */
export function chunk(arr, size) {
  const capped = Math.min(size, MAX_BATCH_SIZE);
  const out = [];
  for (let i = 0; i < arr.length; i += capped) {
    out.push(arr.slice(i, i + capped));
  }
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @typedef {Object} ClientConfig
 * @property {string} baseUrl
 * @property {string} org
 * @property {string} site
 * @property {string} apiKey
 * @property {number} [batchSize]
 * @property {number} [concurrency]   requests allowed in flight at once
 * @property {number} [delayMs]       min delay between dispatching requests
 * @property {number} [maxRetries]
 */

export class ProductBusClient {
  /** @param {ClientConfig} cfg */
  constructor(cfg) {
    if (!cfg.baseUrl) throw new Error('baseUrl is required');
    if (!cfg.org) throw new Error('org is required');
    if (!cfg.site) throw new Error('site is required');
    if (!cfg.apiKey) throw new Error('apiKey is required');
    this.cfg = {
      batchSize: MAX_BATCH_SIZE,
      concurrency: 2,
      delayMs: 250,
      maxRetries: 5,
      ...cfg,
    };
  }

  get bulkUrl() {
    const { baseUrl, org, site } = this.cfg;
    return `${baseUrl.replace(/\/+$/, '')}/${org}/sites/${site}/catalog/*`;
  }

  /**
   * POST a single batch (<=50 products) with retry/backoff.
   * @param {object[]} batch
   * @returns {Promise<{ status: number, body: any }>}
   */
  async sendBatch(batch) {
    const { maxRetries } = this.cfg;
    let attempt = 0;

    for (;;) {
      let res;
      try {
        res = await fetch(this.bulkUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.cfg.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(batch),
        });
      } catch (err) {
        // Network error — retry if attempts remain.
        if (attempt >= maxRetries) throw err;
        await sleep(this.backoff(attempt));
        attempt += 1;
        continue;
      }

      if (res.status === 429 || res.status >= 500) {
        if (attempt >= maxRetries) {
          const body = await this.safeJson(res);
          return { status: res.status, body };
        }
        const retryAfter = Number(res.headers.get('retry-after'));
        const wait = Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : this.backoff(attempt);
        await sleep(wait);
        attempt += 1;
        continue;
      }

      const body = await this.safeJson(res);
      return { status: res.status, body };
    }
  }

  /** @param {number} attempt */
  backoff(attempt) {
    const base = 500 * 2 ** attempt;
    const jitter = Math.floor(Math.random() * 250);
    return Math.min(base + jitter, 30_000);
  }

  /** @param {Response} res */
  async safeJson(res) {
    const text = await res.text();
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      return text;
    }
  }

  /**
   * Ingest all entries in throttled, concurrency-limited batches.
   * @param {object[]} entries
   * @param {(evt: object) => void} [onProgress]
   * @returns {Promise<{ ok: number, failed: number, results: object[] }>}
   */
  async ingest(entries, onProgress = () => {}) {
    const batches = chunk(entries, this.cfg.batchSize);
    const results = [];
    let ok = 0;
    let failed = 0;
    let nextIndex = 0;

    const worker = async () => {
      for (;;) {
        const i = nextIndex;
        nextIndex += 1;
        if (i >= batches.length) return;

        // Space out dispatch to respect rate guidance.
        if (this.cfg.delayMs > 0 && i > 0) {
          await sleep(this.cfg.delayMs);
        }

        const batch = batches[i];
        const result = await this.sendBatch(batch);
        const success = result.status >= 200 && result.status < 300;
        if (success) ok += batch.length;
        else failed += batch.length;

        const record = {
          batch: i + 1,
          size: batch.length,
          status: result.status,
          success,
          body: result.body,
        };
        results.push(record);
        onProgress(record);
      }
    };

    const workers = Array.from(
      { length: Math.max(1, this.cfg.concurrency) },
      () => worker(),
    );
    await Promise.all(workers);

    return { ok, failed, results };
  }
}
