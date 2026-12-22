import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemandClient, DemandError } from '../src';
import type { DemandQuery, DemandPending, DemandRange } from '../src/demand';
import { json } from './fixtures';

const sample = JSON.parse(readFileSync(new URL('../../fixtures/demand.json', import.meta.url), 'utf8'));
const query: DemandQuery = sample.query;
const pending: DemandPending = sample.pending;
const addr: string = sample.query.address;
const range: DemandRange = { chain_id: 1, direction: 'in', from_block: 40, to_block: 42, limit: 10 };
const baseUrl = 'https://local.invalid/chain/contracts/';
const cached = { ...sample.page, checked: false, cache_hit: true };

function setup(...responses: Response[]) {
  const mock = vi.fn<typeof fetch>();
  for (const response of responses) mock.mockResolvedValueOnce(response);
  const api = new DemandClient({ baseUrl, fetch: mock, apiKey: 'fixture', project: 'demo' });
  return { api, mock };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('demand client', () => {
  it('removes only trailing slashes from the base URL', async () => {
    const mock = vi.fn<typeof fetch>().mockResolvedValueOnce(json(sample.capabilities));
    const api = new DemandClient({ baseUrl: '/chain//contracts///', fetch: mock });
    await api.capabilities();
    expect(mock.mock.calls[0]?.[0]).toBe('/chain//contracts/capabilities');
    for (const invalid of ['///', '/chain/contracts?x=1/', '/chain/contracts#fragment']) {
      expect(() => new DemandClient({ baseUrl: invalid, fetch: mock })).toThrow(TypeError);
    }
  });

  it('uses local GET by default and requires explicit RPC authorization', async () => {
    const { api, mock } = setup(json(cached), json(sample.miss, 404));
    expect(await api.lookup(query, { allowRpc: true })).toEqual(cached);
    await expect(api.lookup(query)).rejects.toMatchObject({ status: 404, code: 'not_indexed' });
    await expect(api.submit(query)).rejects.toMatchObject({ code: 'rpc_not_allowed' });
    await expect(api.submit({ ...query, cursor: 'a' }, { allowRpc: true })).rejects.toThrow(TypeError);
    expect(mock.mock.calls.map(call => call[1]?.method)).toEqual(['GET', 'GET']);
    expect(mock.mock.calls[0]?.[1]).toMatchObject({
      headers: { 'X-DCN-Contracts-Key': 'fixture', 'X-DCN-Project': 'demo' }, redirect: 'error',
    });
  });

  it('submits once after a miss and polls only with the opaque handle', async () => {
    vi.useFakeTimers();
    const response = json(pending, 202);
    response.headers.set('Retry-After', '2');
    const { api, mock } = setup(json(sample.miss, 404), response,
      json({ ...pending, state: 'running' }, 202), json(sample.page));
    const page = api.lookup(query, { allowRpc: true });
    await vi.advanceTimersByTimeAsync(1999);
    expect(mock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1001);
    expect(await page).toEqual(sample.page);
    const calls = mock.mock.calls;
    expect(calls.map(call => call[1]?.method)).toEqual(['GET', 'POST', 'GET', 'GET']);
    expect(JSON.parse(String(calls[1]?.[1]?.body))).toEqual({ ...query, async: true });
    expect(calls[2]?.[0]).toBe(baseUrl + 'demand?job_id=abc-xyz');
  });

  it('supports auto-detach, bounded polling, cancellation and synchronous requests', async () => {
    const { api, mock } = setup(json(pending, 202), json(sample.page));
    const result = await api.submit(query, { allowRpc: true });
    expect(JSON.parse(String(mock.mock.calls[0]?.[1]?.body))).toEqual(query);
    await expect(api.wait(result, { maxPolls: 0 })).rejects.toMatchObject({
      code: 'poll_limit', jobId: pending.job_id,
    });
    const ctrl = new AbortController();
    const wait = api.wait(result, { signal: ctrl.signal });
    ctrl.abort();
    await expect(wait).rejects.toMatchObject({ name: 'AbortError' });
    const sync = await api.submit(query, { allowRpc: true, async: false, refresh: true });
    expect(await api.wait(sync)).toEqual(sample.page);
    expect(JSON.parse(String(mock.mock.calls[1]?.[1]?.body))).toEqual({
      ...query, async: false, refresh: true,
    });
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it('does not resubmit on throttling, unrelated errors or a missing subsequent page', async () => {
    const { api, mock } = setup(json({ code: 'rpc_rate_limited', retry_after_seconds: 55 }, 429),
      json({ code: 'job_not_found' }, 404), json(sample.miss, 404), json({ code: 'reorg' }, 409));
    await expect(api.poll('abc-xyz')).rejects.toMatchObject({
      status: 429, code: 'rpc_rate_limited', retryAfterSeconds: 55, jobId: 'abc-xyz',
    });
    await expect(api.lookup(query, { allowRpc: true })).rejects.toMatchObject({ code: 'job_not_found' });
    await expect(api.lookup({ ...query, cursor: 'a' }, { allowRpc: true })).rejects.toBeInstanceOf(DemandError);
    await expect(api.lookup(query, { allowRpc: true })).rejects.toMatchObject({ code: 'reorg' });
    expect(mock.mock.calls.every(call => call[1]?.method === 'GET')).toBe(true);
  });

  it('follows opaque cursors and preserves evidence identity and both depths', async () => {
    const cursor = 'a+b/c=d';
    const { api, mock } = setup(json({ ...sample.graph, next_cursor: cursor, truncated: true }),
      json({ ...sample.graph, edges: [] }), json(sample.observations), json(cached));
    const pages = [];
    for await (const page of api.dependencyPages(addr, { ...range, depth: 2 })) pages.push(page);
    expect(pages).toHaveLength(2);
    const edge = pages[0]!.edges[0]!;
    expect(pages[0]?.cache_coverage).toBe('none');
    expect(edge).toMatchObject({ depth: 1, trace_depth: 2, reverted: null, parent_evidence_id: null });
    const second = new URL(String(mock.mock.calls[1]?.[0]));
    expect(second.pathname).toBe('/chain/contracts/dependencies/' + addr);
    expect(second.searchParams.get('cursor')).toBe(cursor);
    expect(second.searchParams.get('depth')).toBe('2');
    expect(second.searchParams.get('scope')).toBe('demand');
    for await (const page of api.observationPages(addr, range)) {
      expect(page.items[0]?.evidence_id).toBe(edge.evidence_id);
    }
    expect(String(mock.mock.calls[2]?.[0])).toContain('kind=call');
    for await (const page of api.cachedPages(query)) {
      expect(page.items[0]?.evidence_id).toBe(edge.evidence_id);
    }
    expect(mock.mock.calls.every(call => call[1]?.method === 'GET')).toBe(true);
  });

  it('keeps secrets off a browser proxy and rejects incompatible evidence', async () => {
    const mock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ ...sample.graph, complete: true }))
      .mockResolvedValueOnce(json({ ...cached, items: [{}] }))
      .mockResolvedValueOnce(json({ ...pending, job_id: 'changed' }, 202));
    const api = new DemandClient({ baseUrl: '/chain/contracts', fetch: mock });
    await expect(api.dependencies(addr, range)).rejects.toMatchObject({ code: 'invalid_response' });
    await expect(api.cached(query)).rejects.toMatchObject({ code: 'invalid_response' });
    await expect(api.poll(pending.job_id)).rejects.toMatchObject({ code: 'invalid_response' });
    expect(mock.mock.calls[0]?.[1]?.headers).toEqual({ Accept: 'application/json' });
    expect(() => api.dependencies('../unsafe', range)).toThrow(TypeError);
    expect(() => api.dependencies(addr, { ...range, depth: 9 })).toThrow(TypeError);
    expect(() => api.observations(addr, { ...range, limit: 201 })).toThrow(TypeError);
    expect(() => api.observations(addr, { ...range, to_block: 2088 })).toThrow(TypeError);
  });

  it('reads configured quality flags without probing providers', async () => {
    const { api, mock } = setup(json(sample.capabilities),
      json({ ...sample.capabilities, graph: { demand: true, complete: false, quality: 'yes' } }));
    expect((await api.capabilities()).graph).toMatchObject({ quality: true, trace_reference_configured: true });
    await expect(api.capabilities()).rejects.toMatchObject({ code: 'invalid_response' });
    expect(mock.mock.calls.every(([url, opts]) => opts?.method === 'GET' && url === baseUrl + 'capabilities')).toBe(true);
  });

  it('keeps verification and sample controls on authorized jobs and validates the checked result', async () => {
    const job = { ...query, verify_traces: true, proxy_address: addr, max_rpc_calls: 30, idempotency_key: 'job-1' };
    const checked = { ...sample.page, trace_verification: 'dual' };
    const { api, mock } = setup(json(checked), json(sample.page), json(pending, 202), json(sample.page));
    expect(() => api.cached(job)).toThrow(TypeError);
    await expect(api.submit(job)).rejects.toMatchObject({ code: 'rpc_not_allowed' });
    await expect(api.submit({ ...job, proxy_address: 'invalid' }, { allowRpc: true })).rejects.toThrow(TypeError);
    expect(await api.submit(job, { allowRpc: true })).toEqual(checked);
    expect(JSON.parse(String(mock.mock.calls[0]?.[1]?.body))).toEqual(job);
    await expect(api.submit(job, { allowRpc: true })).rejects.toMatchObject({ code: 'invalid_response' });
    const queued = await api.submit(job, { allowRpc: true, async: true });
    vi.useFakeTimers();
    const check = expect(api.wait(queued, { requireDual: true })).rejects.toMatchObject({ code: 'invalid_response' });
    await vi.advanceTimersByTimeAsync(1000);
    await check;
    expect(mock.mock.calls.map(call => call[1]?.method)).toEqual(['POST', 'POST', 'POST', 'GET']);
  });

  it('reads quality locally on every page, rejects inconsistent coverage, samples and missing provenance', async () => {
    const quality = sample.quality;
    const graph = { ...sample.graph, cache_coverage: 'partial', quality,
      edges: [{ ...sample.graph.edges[0], trace_verification: 'dual' }] };
    const wrong = [
      { quality: undefined }, { quality: { ...quality, dual_blocks: 3 } },
      { quality: { ...quality, missing_ranges: [] } }, { edges: sample.graph.edges },
      { quality: { ...quality, proxy_history: [{ ...quality.proxy_history[0], block_number: 50 }] } },
      { quality: { ...quality, static_edges: [null] } },
    ];
    const { api, mock } = setup(json({ ...graph, next_cursor: 'n' }), json(graph),
      ...wrong.map(change => json({ ...graph, ...change })));
    const input = { ...range, quality: true };
    for await (const page of api.dependencyPages(addr, input)) {
      expect(page.quality).toEqual(quality);
      expect(page.quality?.static_edges[1]).toMatchObject({ block_number: 30, source: 'catalogue:getter' });
      expect(page.quality?.sources[1]).toMatchObject({ origin: 'unknown', license: null, source_hash: null });
      expect(page.quality?.last_checked_at).toBe(1770000123);
      expect(page.edges[0]?.trace_verification).toBe('dual');
    }
    for (const change of wrong) {
      await expect(api.dependencies(addr, input), JSON.stringify(change)).rejects.toMatchObject({ code: 'invalid_response' });
    }
    expect(mock.mock.calls.every(([url, opts]) => opts?.method === 'GET' && String(url).includes('quality=true'))).toBe(true);
  });

  it('preserves conflicts, unavailable references and retry hints without replay', async () => {
    const unavailable = json({ code: 'trace_reference_unavailable', retry_after_seconds: 45 }, 503);
    unavailable.headers.set('Retry-After', '5');
    unavailable.headers.set('X-DCN-Job-Id', '123456789012345678901234');
    const { api, mock } = setup(json({ code: 'trace_disagreement' }, 409), unavailable);
    await expect(api.poll('abc-xyz')).rejects.toMatchObject({ code: 'trace_disagreement', status: 409, jobId: 'abc-xyz' });
    await expect(api.submit({ ...query, verify_traces: true }, { allowRpc: true })).rejects.toMatchObject({
      code: 'trace_reference_unavailable', status: 503, retryAfterSeconds: 45, jobId: '123456789012345678901234',
    });
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it('stops pagination on a repeated cursor', async () => {
    const { api } = setup(json({ ...cached, next_cursor: 'first' }));
    const pages = api.cachedPages({ ...query, cursor: 'first' });
    await pages.next();
    await expect(pages.next()).rejects.toMatchObject({ code: 'cursor_loop' });
  });
});
