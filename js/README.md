# Typescript / Javascript SDK

## Contracts evidence

Build this checkout to use `decentralised-art/demand`. A server can pass `apiKey` and `project` to the constructor. In a browser use a same-origin proxy that attaches the Contracts key on the server and authorizes metered requests independently.

```ts
import { DemandClient } from 'decentralised-art/demand';

const api = new DemandClient({ baseUrl: '/chain/contracts' });
const address = '0x1111111111111111111111111111111111111111';
const range = { chain_id: 1, direction: 'in', from_block: 22000000, to_block: 22000001 } as const;
const query = { ...range, address };
const local = await api.lookup(query);
for await (const page of api.dependencyPages(address, { ...range, depth: 1 })) {
  console.log(page.cache_coverage, page.edges.map(edge => edge.evidence_id));
}
```

`cached(query)`, `dependencies(address, range)` and `observations(address, range)` issue one local GET each. Iterate with `cachedPages`, `dependencyPages` and `observationPages`, or supply the returned `next_cursor` as `cursor`. Use `read` access. A cache miss raises `DemandError` with status 404 and code `not_indexed`.

Only `lookup(query, { allowRpc: true })` can turn that first-page miss into a metered job. For a deliberate chain check use `const result = await api.submit(query, { allowRpc: true, async: true })` followed by `await api.wait(result)`. Set `refresh: true` to request new traces even for a cached scope. Omit `async` for automatic handoff after 20 seconds or set it to false to wait synchronously. Submitting and polling require the same key with `follow` or `admin`. Poll manually with `poll(job_id)` or use `wait` with `{ maxPolls, signal }`. The default limit is 60 polls. HTTP errors expose `status`, `code` and optional `retryAfterSeconds` and `jobId`. The client never retries a POST.

Join the three views by `evidence_id`. Edge `depth` counts address hops, while `trace_depth` counts call nesting. A null `reverted` means the outcome is unknown. All reports have `complete: false`. An incidental match from another scope may appear even with `cache_coverage: "none"`.

### Quality and proxy history

Use the open client and variables above. Only the submission spends RPC units. Use it after authorization. Supply a distinct saved idempotency key per logical job. Keep query fields, key, credential and cost caps unchanged when retrying the same job. Set optional `max_rpc_calls` and `max_rpc_cu` within your budget.

```ts
const caps = await api.capabilities();
if (caps.graph.trace_reference_configured && caps.demand.submit) {
  const request = { ...query, verify_traces: true, proxy_address: address,
    idempotency_key: 'example-22000001-1', max_rpc_calls: 24 };
  const job = await api.submit(request, { allowRpc: true, async: true });
  const result = await api.wait(job, { requireDual: true });
  console.log(result.trace_verification);
}
const graph = await api.dependencies(address, { ...range, quality: true });
console.log(graph.quality, graph.edges);
```

The quality read is local. `covered_blocks`, `dual_blocks`, `missing_ranges` and `last_checked_at` describe the retained root and direction. Each execution edge reports its own trace verification. Compare executions with `quality.static_edges` separately. A configured link or literal address can be unused. `quality.sources` records compiler declarations when available. Missing licenses remain unknown. Check `quality.truncated` separately from trace pagination.

`proxy_address` samples the primary provider at the final block of a job. Read `quality.proxy_history` for the sampled address. Sampling can miss intermediate changes. Dual comparison covers trace reports only. Agreement cannot establish complete history. HTTP 409 `trace_disagreement` and 503 `trace_reference_unavailable` stop the job without a single-source fallback.

## Install

Install a pinned GitHub Release with npm:

```bash
npm install "https://github.com/decentralised-art/sdk/releases/download/v0.2.1/decentralised-art-js-sdk.tgz"
```

Install the latest GitHub Release:

```bash
npm install "https://github.com/decentralised-art/sdk/releases/latest/download/decentralised-art-js-sdk.tgz"
```

Prefer the pinned URL in production so installs are reproducible.

Install a wallet/signing library separately if your app needs wallet authentication. For example:

```bash
npm install ethers
```

## Build

```bash
npm run prepack
```

## Test

```bash
npm test
```

## Quick Start

```typescript
import { DecentralisedArtClient } from 'decentralised-art';
import { Wallet } from 'ethers';

const sdk = new DecentralisedArtClient(); // https://api.decentralised.art/chain

const version = await sdk.version();
console.log(version.version, version.build_timestamp);

const connector = await sdk.connectorGet('pitch');
console.log(connector.format_hash);

const feed = await sdk.feed({ limit: 10, includeUnfinalized: true });
console.log(feed.items.map((item) => item.payload.name));

// Execution needs no login.
const result = await sdk.execute('pitch', 8, {
  '0': { start_point: 12, transformation_shift: 3 },
});
console.log(result.block_number, result.particles);

const wallet = Wallet.createRandom();
await sdk.loginWithWallet(wallet);

// Entities created through *Post are local until published by their owner.
await sdk.transformationPost({ name: 'shift', sol_src: 'return x + 1;' });
console.log(await sdk.simulate('pitch', 8));
```

The SDK defaults to the chain API base URL, `https://api.decentralised.art/chain`.
Set `DECENTRALISED_ART_API_BASE` or pass `new DecentralisedArtClient({ baseUrl })` to target another chain API.

### Publishing on chain

The owner pays for the publication and the server never holds their key. There are
two ways to get the transaction on chain.

**Relayed (no chain RPC needed).** Sign offline and let the server broadcast through
its own node. `publish` prepares, checks the owner, signs with the wallet you logged in
with, sends, and confirms until mined. It signs nothing when the registry already holds
the publication:

```typescript
import { Wallet } from 'ethers';

const wallet = new Wallet(process.env.OWNER_KEY!); // no provider needed
await sdk.loginWithWallet(wallet);

const result = await sdk.publish('transformation', 'shift', {
  maxFeePerGas: 50_000_000_000n, // refuse to sign above 50 gwei
});
console.log(result.status); // 'mined', or 'published' if it already was
```

Any wallet with ethers' `signTransaction` works this way. For anything else, pass
`signer: { address, signTransaction(tx) }`: `tx` holds hex quantities, exactly the params
of `eth_signTransaction`. After `loginWithSignature`, `publish` has no signer. A browser
wallet such as MetaMask cannot sign without sending: `publish` then fails before anything is
sent, and the browser wallet flow below is the way to publish.

The steps are also available one by one: `publishPrepare(kind, name, { relay: true })`,
`publishSend(kind, { name, content_hash, raw_tx })` and `publishConfirm`.

**Browser wallet.** Log in with `sdk.loginWithWallet(signer, { origin: window.location.origin })`
so the EIP-4361 sign-in message names your page (the origin must be one the server is configured
with). A wallet such as MetaMask sends the transaction itself (it cannot sign without sending):

```typescript
const prepared = await sdk.publishPrepare('transformation', 'shift');
if (prepared.status === 'prepared') {
  // prepared.transaction = { from, to, data, chainId, gas } with hex quantities,
  // exactly the params of eth_sendTransaction. With a browser (EIP-1193) wallet:
  const txHash = (await window.ethereum.request({
    method: 'eth_sendTransaction',
    params: [prepared.transaction],
  })) as string;

  // Confirm looks the receipt up once; repeat while it is still pending.
  let confirmed = await sdk.publishConfirm('transformation', {
    name: 'shift',
    content_hash: prepared.content_hash,
    tx_hash: txHash,
  });
  while (confirmed.status === 'pending') {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    confirmed = await sdk.publishConfirm('transformation', {
      name: 'shift',
      content_hash: prepared.content_hash,
      tx_hash: txHash,
    });
  }
  console.log(confirmed.status, confirmed.tx_hash); // 'mined'
}
// prepared.status === 'published': the registry already holds this exact entity.
```

### Errors

Responses outside the 2xx range reject with `DecentralisedArtApiError`, which carries the HTTP
`status` and the decoded response `body`:

```typescript
import { DecentralisedArtApiError } from 'decentralised-art';

try {
  await sdk.connectorGet('missing');
} catch (error) {
  if (error instanceof DecentralisedArtApiError) console.log(error.status, error.body);
  else throw error;
}
```
