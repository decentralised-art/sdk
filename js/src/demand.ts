/** DCN Contracts reads. Use a same-origin proxy in a browser and keep service keys on the server. */
export interface DemandClientOptions {
  /** Exact route prefix, e.g. /chain/contracts behind a proxy. */
  baseUrl: string;
  apiKey?: string;
  project?: string;
  fetch?: typeof globalThis.fetch;
}

export type DemandSource = 'trace_block' | 'trace_filter';
export type DemandDirection = 'in' | 'out';
export type DemandCoverage = 'none' | 'partial' | 'covered';

export interface DemandQuery {
  chain_id: number;
  height?: number;
  from_block?: number;
  to_block?: number;
  address?: string;
  direction?: DemandDirection;
  method?: DemandSource;
  tx_hash?: string;
  limit?: number;
  cursor?: string;
}

export interface DemandRange {
  chain_id: number;
  from_block: number;
  to_block: number;
  direction: DemandDirection;
  limit?: number;
  cursor?: string;
}

export interface DemandGraphQuery extends DemandRange {
  depth?: number;
}

export interface DemandEvidence {
  evidence_id: string;
  from: string;
  to: string | null;
  tx_hash: string;
  tx_index: number;
  trace_address: number[];
  op: 'CALL' | 'STATICCALL' | 'DELEGATECALL' | 'CALLCODE' | 'CREATE' | 'CREATE2' | 'SELFDESTRUCT';
  selector: string | null;
  success: boolean;
  reverted: boolean | null;
}

export interface DemandFrame extends DemandEvidence {
  height: number;
  hash: string;
  depth: number;
  source?: DemandSource;
  recorded_at?: number;
}

export interface DemandEdge extends DemandEvidence {
  block_number: number;
  block_hash: string;
  source: DemandSource;
  recorded_at: number;
  parent_evidence_id: string | null;
  /** Distance from the requested address in the graph. */
  depth: number;
  /** Call frame nesting within the original transaction. */
  trace_depth: number;
}

interface EvidencePage {
  chain_id: number;
  from_block: number;
  to_block: number;
  evidence: 'provider_reported';
  complete: false;
  next_cursor: string | null;
}

export interface DemandPage extends EvidencePage {
  source: DemandSource;
  anchor_hash: string;
  cache_hit: boolean;
  checked: boolean;
  recorded_at: number;
  items: DemandFrame[];
}

interface GraphPage extends EvidencePage {
  scope: 'demand';
  address: string;
  direction: DemandDirection;
  cache_coverage: DemandCoverage;
  truncated: boolean;
}

export interface DemandGraphPage extends GraphPage {
  edges: DemandEdge[];
  depth?: number;
}

export interface DemandObservationPage extends GraphPage {
  items: DemandFrame[];
  kind?: 'call';
}

export interface DemandPending {
  job_id: string;
  state: 'queued' | 'running';
  retry_after_seconds: number;
}

export type DemandResult = DemandPage | DemandPending;
export interface DemandOptions { signal?: AbortSignal }
export interface DemandWaitOptions extends DemandOptions { maxPolls?: number }
export interface DemandLookupOptions extends DemandWaitOptions { allowRpc?: boolean }
export interface DemandSubmitOptions extends DemandOptions {
  allowRpc?: boolean;
  /** True requests a job, false waits, omission lets the server detach after 20 seconds. */
  async?: boolean;
  refresh?: boolean;
}

export class DemandError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly retryAfterSeconds?: number,
    public readonly jobId?: string,
  ) {
    super(message);
    this.name = 'DemandError';
  }
}

function requireRange(query: DemandRange, maximum: number): void {
  if (!Number.isSafeInteger(query.chain_id) || query.chain_id < 1 ||
      !Number.isSafeInteger(query.from_block) || query.from_block < 0 ||
      !Number.isSafeInteger(query.to_block) || query.to_block < query.from_block ||
      query.to_block - query.from_block >= 2048 || !['in', 'out'].includes(query.direction)) {
    throw new TypeError('Invalid graph range');
  }
  if (query.limit !== undefined && (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > maximum)) {
    throw new TypeError('Invalid page limit');
  }
}

function account(address: string): string {
  if (!/^0x[\da-f]{40}$/i.test(address)) throw new TypeError('Invalid contract address');
  return address;
}

function params(query: object): string {
  const values = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    if (typeof value !== 'string' && !Number.isSafeInteger(value)) throw new TypeError('Invalid query field ' + key);
    values.set(key, String(value));
  }
  return '?' + values.toString();
}

function seconds(value: unknown): number | undefined {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function waitFor(seconds: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(new DOMException('Polling cancelled', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, seconds * 1000);
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

/** Follow opaque cursors locally. Each callback must perform a GET only. */
async function* pages<T extends EvidencePage>(
  query: { cursor?: string }, read: (query: { cursor?: string }) => Promise<T>,
): AsyncGenerator<T> {
  const seen = new Set<string>();
  let current = query;
  for (;;) {
    if (current.cursor) {
      if (seen.has(current.cursor)) throw new DemandError(0, 'cursor_loop', 'Repeated page cursor');
      seen.add(current.cursor);
    }
    const page = await read(current);
    yield page;
    if (!page.next_cursor) return;
    current = { ...query, cursor: page.next_cursor };
  }
}

export class DemandClient {
  private readonly base: string;
  private readonly headers: Record<string, string> = { Accept: 'application/json' };
  private readonly transport: typeof globalThis.fetch;

  constructor(options: DemandClientOptions) {
    this.base = options.baseUrl.replace(/\/+$/, '');
    if (!this.base || /[?#]/.test(this.base)) throw new TypeError('Expected a contracts API base URL');
    if (options.apiKey) this.headers['X-DCN-Contracts-Key'] = options.apiKey;
    if (options.project) this.headers['X-DCN-Project'] = options.project;
    this.transport = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  private async request<T>(
    path: string, options: DemandOptions, payload?: object, jobId?: string,
  ): Promise<T> {
    const response = await this.transport(this.base + path, {
      method: payload ? 'POST' : 'GET', redirect: 'error', cache: 'no-store',
      headers: payload ? { ...this.headers, 'Content-Type': 'application/json' } : this.headers,
      ...(options.signal && { signal: options.signal }),
      ...(payload && { body: JSON.stringify(payload) }),
    });
    const data: unknown = await response.json().catch(() => null);
    const value = data as Record<string, unknown> | null;
    const retry = seconds(response.headers.get('Retry-After')) ?? seconds(value?.retry_after_seconds);
    const invalid = () => new DemandError(response.status, 'invalid_response', 'Malformed demand response', retry, jobId);
    if (!response.ok) {
      throw new DemandError(response.status, typeof value?.code === 'string' ? value.code : 'http_error',
        typeof value?.message === 'string' ? value.message : response.statusText, retry, jobId);
    }
    if (!value || typeof value !== 'object') throw invalid();
    if (response.status === 202) {
      if ((!payload && !jobId) || typeof value.job_id !== 'string' || !value.job_id ||
          (jobId && jobId !== value.job_id) || (value.state !== 'queued' && value.state !== 'running') ||
          !retry) throw invalid();
      return { ...value, retry_after_seconds: retry } as T;
    }
    const graph = path.startsWith('/dependencies/');
    const scoped = graph || path.startsWith('/observations/');
    const records = graph ? value.edges : value.items;
    if (response.status !== 200 || value.complete !== false || value.evidence !== 'provider_reported' ||
        (scoped && (value.scope !== 'demand' || !['none', 'partial', 'covered'].includes(String(value.cache_coverage)))) ||
        !Array.isArray(records) || !records.every((row: unknown) =>
          !!row && typeof row === 'object' && 'evidence_id' in row &&
          typeof row.evidence_id === 'string' && /^0x[\da-f]{64}$/i.test(row.evidence_id)) ||
        (value.next_cursor !== null && typeof value.next_cursor !== 'string')) throw invalid();
    return value as T;
  }

  /** Local GET only, including subsequent pages. */
  cached(query: DemandQuery, options: DemandOptions = {}): Promise<DemandPage> {
    return this.request('/demand' + params(query), options);
  }

  /** May consume RPC units, even if a cached page already exists. Never retried by this client. */
  async submit(query: DemandQuery, options: DemandSubmitOptions = {}): Promise<DemandResult> {
    if (options.allowRpc !== true) throw new DemandError(0, 'rpc_not_allowed', 'Submitting requires allowRpc: true');
    if (query.cursor !== undefined) throw new TypeError('Use cached() for subsequent pages');
    return this.request('/demand', options, { ...query, async: options.async, refresh: options.refresh });
  }

  poll(jobId: string, options: DemandOptions = {}): Promise<DemandResult> {
    if (!jobId) throw new TypeError('Expected a job ID');
    return this.request('/demand' + params({ job_id: jobId }), options, undefined, jobId);
  }

  async wait(result: DemandResult, options: DemandWaitOptions = {}): Promise<DemandPage> {
    let remaining = options.maxPolls ?? 60;
    if (!Number.isSafeInteger(remaining) || remaining < 0) throw new TypeError('Invalid maxPolls');
    while ('job_id' in result) {
      if (!remaining--) {
        throw new DemandError(202, 'poll_limit', 'Job is still pending', result.retry_after_seconds, result.job_id);
      }
      await waitFor(result.retry_after_seconds, options.signal);
      result = await this.poll(result.job_id, options);
    }
    return result;
  }

  /** Only a first-page not_indexed cache miss can start a job, and only by explicit opt-in. */
  async lookup(query: DemandQuery, options: DemandLookupOptions = {}): Promise<DemandPage> {
    try {
      return await this.cached(query, options);
    } catch (error) {
      if (options.allowRpc !== true || query.cursor !== undefined || !(error instanceof DemandError) ||
          error.status !== 404 || error.code !== 'not_indexed') throw error;
    }
    return this.wait(await this.submit(query, { ...options, allowRpc: true, async: true }), options);
  }

  dependencies(address: string, query: DemandGraphQuery, options: DemandOptions = {}): Promise<DemandGraphPage> {
    requireRange(query, 500);
    const depth = query.depth ?? 1;
    if (!Number.isInteger(depth) || depth < 1 || depth > 8) throw new TypeError('Expected depth 1–8');
    return this.request('/dependencies/' + account(address) + params({ ...query, scope: 'demand', depth }), options);
  }

  observations(address: string, query: DemandRange, options: DemandOptions = {}): Promise<DemandObservationPage> {
    requireRange(query, 200);
    return this.request('/observations/' + account(address) + params({ ...query, scope: 'demand', kind: 'call' }), options);
  }

  cachedPages(query: DemandQuery, options: DemandOptions = {}) {
    return pages(query, cursor => this.cached({ ...query, ...cursor }, options));
  }

  dependencyPages(address: string, query: DemandGraphQuery, options: DemandOptions = {}) {
    return pages(query, cursor => this.dependencies(address, { ...query, ...cursor }, options));
  }

  observationPages(address: string, query: DemandRange, options: DemandOptions = {}) {
    return pages(query, cursor => this.observations(address, { ...query, ...cursor }, options));
  }
}
