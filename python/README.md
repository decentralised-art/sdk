# Python decentralised.art SDK

## Contracts evidence

Use this checkout with a compatible Contracts server. Supply the full local route prefix and a server-side Contracts key. PT authentication stays separate.

```python
import os
from decentralised_art import DemandClient

address = "0x1111111111111111111111111111111111111111"
interval = dict(chain_id=1, direction="in", from_block=22000000, to_block=22000001)
query = dict(interval, address=address)
with DemandClient("http://127.0.0.1:18745/chain/contracts", os.environ["DCN_CONTRACTS_API_KEY"]) as api:
    local = api.lookup(query)
    for page in api.dependency_pages(address, dict(interval, depth=1)):
        print(page["cache_coverage"], [edge["evidence_id"] for edge in page["edges"]])
```

`cached(query)`, `dependencies(address, interval)` and `observations(address, interval)` issue one local GET each. Use `read` access. Supply `next_cursor` as `cursor` on the next page or iterate with `cached_pages`, `dependency_pages` and `observation_pages`. A cache miss raises `DemandError` with status 404 and code `not_indexed`.

`lookup(query, allow_rpc=True)` starts a metered job only after that first-page miss. Use `result = api.submit(query, allow_rpc=True, async_=True)` and `page = api.wait(result)` for a deliberate chain check. Set `refresh=True` to request fresh traces for a cached scope. Omitting `async_` allows automatic handoff after 20 seconds. False waits synchronously within the configured HTTP timeout. Submit and poll with the same key and `follow` or `admin` access. `poll(job_id)` checks once. `wait(result, max_polls=60)` honors the retry delay. Errors carry `status`, `code`, `retry_after_seconds` and `job_id`. The client never retries a POST.

Join the three views by `evidence_id`. Edge `depth` counts address hops and `trace_depth` counts call nesting. Null `reverted` means the outcome is unknown. Provider reports always have `complete=false`. A match from another cached scope can appear even with `cache_coverage=none`.

### Quality and proxy history

Use the open client and variables above. Only the submission spends RPC units. Use it after authorization. Supply a distinct saved idempotency key per logical job. Keep query fields, key, credential and cost caps unchanged when retrying the same job. Set optional `max_rpc_calls` and `max_rpc_cu` within your budget.

```python
caps = api.capabilities()
if caps["graph"].get("trace_reference_configured") and caps["demand"]["submit"]:
    request = dict(query, verify_traces=True, proxy_address=address,
                   idempotency_key="example-22000001-1", max_rpc_calls=24)
    job = api.submit(request, allow_rpc=True, async_=True)
    result = api.wait(job, require_dual=True)
    print(result["trace_verification"])
graph = api.dependencies(address, dict(interval, quality=True))
print(graph["quality"], graph["edges"])
```

The quality read is local. `covered_blocks`, `dual_blocks`, `missing_ranges` and `last_checked_at` describe the retained root and direction. Each execution edge reports its own trace verification. Compare executions with `quality.static_edges` separately. A configured link or literal address can be unused. `quality.sources` records compiler declarations when available. Missing licenses remain unknown. Check `quality.truncated` separately from trace pagination.

`proxy_address` samples the primary provider at the final block of a job. Read `quality.proxy_history` for the sampled address. Sampling can miss intermediate changes. Dual comparison covers trace reports only. Agreement cannot establish complete history. HTTP 409 `trace_disagreement` and 503 `trace_reference_unavailable` stop the job without a single-source fallback.

## Install

Install a pinned GitHub Release:

```bash
pip install "decentralised-art @ https://github.com/decentralised-art/sdk/releases/download/v0.2.1/decentralised-art-python-sdk.tar.gz"
```

Install the latest GitHub Release:

```bash
pip install "decentralised-art @ https://github.com/decentralised-art/sdk/releases/latest/download/decentralised-art-python-sdk.tar.gz"
```

Prefer the pinned URL in production so installs are reproducible.

## Quick Start

```python
from eth_account import Account
import decentralised_art

sdk = decentralised_art.Client()  # https://api.decentralised.art/chain

version = sdk.version()
print(version.version, version.build_timestamp)

connector = sdk.connector_get("pitch")
print(connector.format_hash)

feed = sdk.feed(limit=10, include_unfinalized=True)
print([item.payload.name for item in feed.items])

# Execution needs no login.
result = sdk.execute(
    "pitch",
    8,
    {"0": {"start_point": 12, "transformation_shift": 3}},
)
print(result.block_number, result.particles[0].path)

account = Account.create()
sdk.login_with_account(account)

# Entities created through *_post are local until published by their owner.
sdk.transformation_post({"name": "shift", "sol_src": "return x + 1;"})
print(sdk.simulate("pitch", 8)[0].path)
```

The SDK defaults to the chain API base URL, `https://api.decentralised.art/chain`.
Set `DECENTRALISED_ART_API_BASE` or pass `Client(base_url=...)` to target another chain API.

### Publishing on chain

The owner pays for the publication and the server never holds their key. `publish`
needs no chain RPC endpoint. It prepares the publication, signs it locally with the
account passed to `login_with_account` (or one you pass explicitly), lets the server
broadcast it through its own node, and confirms it until mined:

```python
result = sdk.publish(
    "transformation",
    "shift",
    max_fee_per_gas=50_000_000_000,  # refuse to sign above 50 gwei
)
print(type(result).__name__)  # ConfirmResponse, or AlreadyPublished if it already was
```

The steps are also available one by one: `publish_prepare(kind, name, relay=True)`,
`publish_send(kind, name, content_hash, raw_tx)` and `publish_confirm`.

To send the transaction yourself instead, for example through your own node with
[web3.py](https://web3py.readthedocs.io/) v7 (not an SDK dependency):

```python
import time

from web3 import Web3
from web3.middleware import SignAndSendRawMiddlewareBuilder

from decentralised_art.client import PreparedPublication

w3 = Web3(Web3.HTTPProvider("https://<chain-rpc-url>"))
w3.middleware_onion.inject(SignAndSendRawMiddlewareBuilder.build(account), layer=0)

prepared = sdk.publish_prepare("transformation", "shift")
if isinstance(prepared, PreparedPublication):
    tx = prepared.transaction  # hex quantities, as eth_sendTransaction expects
    tx_hash = w3.eth.send_transaction({
        "from": tx.from_,
        "to": tx.to,
        "data": tx.data,
        "chainId": int(tx.chain_id, 16),
        "gas": int(tx.gas, 16),
    }).to_0x_hex()

    # Confirm looks the receipt up once; repeat while it is still pending.
    confirmed = sdk.publish_confirm("transformation", "shift", prepared.content_hash, tx_hash)
    while confirmed.status == "pending":
        time.sleep(3)
        confirmed = sdk.publish_confirm("transformation", "shift", prepared.content_hash, tx_hash)
    print(confirmed.status, confirmed.tx_hash)  # "mined"
# Otherwise AlreadyPublished: the registry already holds this exact entity.
```

## Code Generation

The package generates its client from the OpenAPI source files in
`../submodules/api-spec/apis/chain`. The SDK-owned
`scripts/bundle-openapi.py` first bundles those endpoint group specs into one SDK
OpenAPI document under `../build/openapi/`, then `openapi-python-client`
generates `decentralised_art/decentralised_art_api_client`.

Generated clients can be regenerated manually:

```bash
cd python
python scripts/codegen.py
```

## Testing

```bash
pip install -e '.[test]'
python -m unittest discover -s tests -p 'test_*.py' -v
```
