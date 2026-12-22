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

export type DemandVerification = 'single' | 'dual';

/** These controls are only valid on an explicitly authorized POST. */
export interface DemandSubmitQuery extends DemandQuery {
  /** Require matching reports from two trace sources. */
  verify_traces?: boolean;
  /** Sample this address at height or to_block. */
  proxy_address?: string;
  idempotency_key?: string;
  max_rpc_calls?: number;
  max_rpc_cu?: number;
}

export interface DemandProxySample {
  address: string;
  block_number: number;
  block_hash: string;
  kind: 'eip1967' | 'beacon' | 'eip1167' | 'unresolved' | 'none';
  implementation: string | null;
  implementation_code_hash?: string | null;
  code_hash?: string | null;
  beacon: string | null;
  recorded_at: number;
  /** Change between samples. No claim about unsampled blocks. */
  changed: boolean | null;
}

export interface DemandStaticEdge {
  from: string;
  to: string;
  kind: string;
  source: string;
  block_number: number | null;
  block_hash?: string;
  end_block?: number | null;
}

export interface DemandContractSource {
  address: string;
  origin: string;
  license: string | null;
  source_hash: string | null;
  artifact_hash?: string;
}

export interface DemandQuality {
  from_block: number;
  to_block: number;
  covered_blocks: number;
  dual_blocks: number;
  last_checked_at: number | null;
  first_checked_at?: number | null;
  missing_ranges: { from_block: number; to_block: number }[];
  proxy_history: DemandProxySample[];
  static_edges: DemandStaticEdge[];
  sources: DemandContractSource[];
  truncated: boolean;
}

export interface DemandRange {
  chain_id: number;
  from_block: number;
  to_block: number;
  direction: DemandDirection;
  limit?: number;
  cursor?: string;
}

export interface DemandCapabilities {
  chain_id: number;
  project: string;
  scopes: string[];
  read_only: boolean;
  graph: {
    demand: boolean;
    complete: false;
    quality?: boolean;
    trace_reference_configured?: boolean;
  };
  demand: {
    submit: boolean;
    cached_read: boolean;
    idempotency: boolean;
    limits: ('max_rpc_calls' | 'max_rpc_cu')[];
    max_range_blocks: number;
    max_page_size: number;
  };
}

export interface DemandGraphQuery extends DemandRange {
  quality?: boolean;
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
  trace_verification?: DemandVerification;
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
  trace_verification?: DemandVerification;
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
  quality?: DemandQuality;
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
export interface DemandWaitOptions extends DemandOptions { maxPolls?: number; requireDual?: boolean }
export interface DemandLookupOptions extends DemandOptions { maxPolls?: number; allowRpc?: boolean }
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

const submitOnly = ['verify_traces', 'proxy_address', 'idempotency_key', 'max_rpc_calls', 'max_rpc_cu'];

function params(query: object): string {
  const values = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    if (submitOnly.includes(key)) throw new TypeError('Use submit() for ' + key);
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

function requireVerified(page: DemandPage): void {
  if (page.trace_verification !== 'dual') {
    throw new DemandError(200, 'invalid_response', 'Dual trace verification missing');
  }
}

function checkQuality(page: DemandGraphPage, address: string, range: DemandRange): void {
  const q = page.quality;
  // Validate JSON entries before reading fields even when the declared type is non-null.
  const missingEntry = (row: unknown) => row === null || typeof row !== 'object';
  const { from_block: first, to_block: last } = range;
  const invalid = () => new DemandError(200, 'invalid_response', 'Malformed graph quality');
  const height = (n: number) => Number.isSafeInteger(n) && first <= n && n <= last;
  const timestamp = (n: number) => Number.isSafeInteger(n) && n >= 0;
  const addr = (s: string) => typeof s === 'string' && /^0x[\da-f]{40}$/i.test(s);
  if (!q || !addr(page.address) || page.address.toLowerCase() !== address.toLowerCase() ||
      page.chain_id !== range.chain_id || page.direction !== range.direction ||
      page.from_block !== first || page.to_block !== last || q.from_block !== first || q.to_block !== last ||
      !Number.isSafeInteger(q.covered_blocks) || q.covered_blocks > last - first + 1 ||
      !Number.isSafeInteger(q.dual_blocks) || q.dual_blocks < 0 || q.dual_blocks > q.covered_blocks ||
      (q.last_checked_at !== null && !timestamp(q.last_checked_at)) || typeof q.truncated !== 'boolean' ||
      !Array.isArray(q.missing_ranges) || !Array.isArray(q.proxy_history) ||
      !Array.isArray(q.static_edges) || !Array.isArray(q.sources) ||
      !page.edges.every(edge => height(edge.block_number) &&
        (edge.trace_verification === 'single' || edge.trace_verification === 'dual'))) throw invalid();
  let end = first - 1;
  let missing = 0;
  for (const gap of q.missing_ranges) {
    if (missingEntry(gap) || !height(gap.from_block) || !height(gap.to_block) ||
        gap.from_block <= end || gap.from_block > gap.to_block) throw invalid();
    missing += gap.to_block - gap.from_block + 1;
    end = gap.to_block;
  }
  const expectedCoverage = q.covered_blocks === 0 ? 'none' : missing === 0 ? 'covered' : 'partial';
  if (page.cache_coverage !== expectedCoverage || missing + q.covered_blocks !== last - first + 1) throw invalid();
  for (const sample of q.proxy_history) {
    if (missingEntry(sample) || !addr(sample.address) || sample.address.toLowerCase() !== address.toLowerCase() ||
        !height(sample.block_number) || !/^0x[\da-f]{64}$/i.test(sample.block_hash) ||
        !timestamp(sample.recorded_at) || !['eip1967', 'beacon', 'eip1167', 'unresolved', 'none'].includes(sample.kind) ||
        (sample.implementation !== null && !addr(sample.implementation)) ||
        (sample.beacon !== null && !addr(sample.beacon)) ||
        (sample.changed !== null && typeof sample.changed !== 'boolean')) throw invalid();
  }
  for (const edge of q.static_edges) {
    if (missingEntry(edge) || !addr(edge.from) || !addr(edge.to) || typeof edge.kind !== 'string' ||
        typeof edge.source !== 'string' ||
        edge[range.direction === 'out' ? 'from' : 'to'].toLowerCase() !== address.toLowerCase() ||
        (edge.block_number !== null && (!timestamp(edge.block_number) || edge.block_number > last)) ||
        (edge.end_block != null && (!timestamp(edge.end_block) || edge.end_block < first))) throw invalid();
  }
  for (const source of q.sources) {
    if (missingEntry(source) || !addr(source.address) || typeof source.origin !== 'string' ||
        (source.license !== null && typeof source.license !== 'string') ||
        (source.source_hash !== null && typeof source.source_hash !== 'string')) throw invalid();
  }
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
    const { baseUrl } = options;
    let end = baseUrl.length;
    while (end > 0 && baseUrl[end - 1] === '/') end--;
    this.base = baseUrl.slice(0, end);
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
    const retry = Math.max(seconds(response.headers.get('Retry-After')) ?? 0,
      seconds(value?.retry_after_seconds) ?? 0) || undefined;
    const handle = response.headers.get('X-DCN-Job-Id');
    if (!response.ok && !jobId && handle && /^[A-Za-z0-9_-]{24}$/.test(handle)) jobId = handle;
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
    if (path === '/capabilities') {
      const flags = value.graph;
      if (response.status !== 200 || !Number.isSafeInteger(value.chain_id) || !Array.isArray(value.scopes) ||
          !flags || typeof flags !== 'object' || !('complete' in flags) || flags.complete !== false ||
          !('demand' in flags) || typeof flags.demand !== 'boolean' ||
          ('quality' in flags && typeof flags.quality !== 'boolean') ||
          ('trace_reference_configured' in flags && typeof flags.trace_reference_configured !== 'boolean') ||
          !value.demand || typeof value.demand !== 'object' || !('submit' in value.demand) ||
          typeof value.demand.submit !== 'boolean') throw invalid();
      return value as T;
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

  /** Local permissions and configuration. This does not probe provider health. */
  capabilities(options: DemandOptions = {}): Promise<DemandCapabilities> {
    return this.request('/capabilities', options);
  }

  /** Local GET only, including subsequent pages. */
  cached(query: DemandQuery, options: DemandOptions = {}): Promise<DemandPage> {
    return this.request('/demand' + params(query), options);
  }

  /** May consume RPC units, even if a cached page already exists. Never retried by this client. */
  async submit(query: DemandSubmitQuery, options: DemandSubmitOptions = {}): Promise<DemandResult> {
    if (options.allowRpc !== true) throw new DemandError(0, 'rpc_not_allowed', 'Submitting requires allowRpc: true');
    if (query.cursor !== undefined) throw new TypeError('Use cached() for subsequent pages');
    if (query.verify_traces !== undefined && typeof query.verify_traces !== 'boolean') {
      throw new TypeError('Expected boolean verify_traces');
    }
    if (query.proxy_address !== undefined) account(query.proxy_address);
    const result = await this.request<DemandResult>('/demand', options, {
      ...query, async: options.async, refresh: options.refresh,
    });
    if (query.verify_traces && !('job_id' in result)) requireVerified(result);
    return result;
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
    if (options.requireDual) requireVerified(result);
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
    if (query.quality !== undefined && typeof query.quality !== 'boolean') {
      throw new TypeError('Expected boolean quality');
    }
    const fields = { ...query, scope: 'demand', depth, quality: query.quality ? 'true' : undefined };
    const path = '/dependencies/' + account(address) + params(fields);
    return this.request<DemandGraphPage>(path, options).then(page => {
      if (query.quality) checkQuality(page, address, query);
      return page;
    });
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
