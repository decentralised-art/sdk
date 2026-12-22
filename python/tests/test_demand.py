from __future__ import annotations

import json
from pathlib import Path
import unittest
from unittest.mock import call, patch

import httpx

from decentralised_art import DemandClient, DemandError

SAMPLE = json.loads((Path(__file__).parents[2] / "fixtures" / "demand.json").read_text())
QUERY = SAMPLE["query"]
ADDRESS = QUERY["address"]
RANGE = {key: QUERY[key] for key in ("chain_id", "direction", "from_block", "to_block", "limit")}
PAGE = SAMPLE["page"]
CACHED = dict(PAGE, checked=False, cache_hit=True)
PENDING = SAMPLE["pending"]
MISS = SAMPLE["miss"]


class DemandTests(unittest.TestCase):
    def setUp(self) -> None:
        self.requests: list[httpx.Request] = []
        self.replies: list[httpx.Response] = []

        def send(request: httpx.Request) -> httpx.Response:
            self.requests.append(request)
            return self.replies.pop(0)

        self.api = DemandClient(
            "https://local.invalid/chain/contracts", "fixture", "demo",
            transport=httpx.MockTransport(send),
        )
        self.addCleanup(self.api.close)

    def test_default_local_and_explicit_authorization(self) -> None:
        self.replies.extend([httpx.Response(200, json=CACHED), httpx.Response(404, json=MISS)])
        self.assertEqual(self.api.lookup(QUERY, allow_rpc=True), CACHED)
        with self.assertRaises(DemandError) as miss:
            self.api.lookup(QUERY)
        self.assertEqual((miss.exception.status, miss.exception.code), (404, "not_indexed"))
        with self.assertRaises(DemandError) as denied:
            self.api.submit(QUERY)
        self.assertEqual(denied.exception.code, "rpc_not_allowed")
        with self.assertRaises(ValueError):
            self.api.submit(dict(QUERY, cursor="a"), allow_rpc=True)
        self.assertEqual([r.method for r in self.requests], ["GET", "GET"])
        req = self.requests[0]
        self.assertEqual(req.headers["X-DCN-Contracts-Key"], "fixture")
        self.assertEqual(req.headers["X-DCN-Project"], "demo")
        self.assertEqual(req.url.path, "/chain/contracts/demand")

    def test_cache_miss_submits_once_and_polls_by_handle_only(self) -> None:
        self.replies.extend([
            httpx.Response(404, json=MISS),
            httpx.Response(202, json=PENDING, headers={"Retry-After": "2"}),
            httpx.Response(202, json=dict(PENDING, state="running")),
            httpx.Response(200, json=PAGE),
        ])
        with patch("decentralised_art.demand.time.sleep") as sleep:
            self.assertEqual(self.api.lookup(QUERY, allow_rpc=True), PAGE)
        self.assertEqual(sleep.call_args_list, [call(2), call(1)])
        self.assertEqual([r.method for r in self.requests], ["GET", "POST", "GET", "GET"])
        self.assertEqual(json.loads(self.requests[1].content), {**QUERY, "async": True})
        for request in self.requests[2:]:
            self.assertEqual(dict(request.url.params), {"job_id": PENDING["job_id"]})

    def test_auto_detach_bounded_polling_and_synchronous_submission(self) -> None:
        self.replies.extend([httpx.Response(202, json=PENDING), httpx.Response(200, json=PAGE)])
        result = self.api.submit(QUERY, allow_rpc=True)
        self.assertEqual(json.loads(self.requests[0].content), QUERY)
        with self.assertRaises(DemandError) as limit:
            self.api.wait(result, max_polls=0)
        self.assertEqual(limit.exception.code, "poll_limit")
        self.assertEqual(limit.exception.job_id, PENDING["job_id"])
        checked = self.api.submit(QUERY, allow_rpc=True, async_=False, refresh=True)
        self.assertEqual(self.api.wait(checked), PAGE)
        self.assertEqual(json.loads(self.requests[1].content),
                         {**QUERY, "async": False, "refresh": True})

    def test_no_submission_after_errors_or_missing_subsequent_page(self) -> None:
        self.replies.extend([
            httpx.Response(429, json=dict(code="rpc_rate_limited", retry_after_seconds=55)),
            httpx.Response(404, json=dict(code="job_not_found")),
            httpx.Response(404, json=MISS),
            httpx.Response(409, json=dict(code="reorg")),
            httpx.Response(503, text="gateway failure", headers={"Retry-After": "2"}),
        ])
        with self.assertRaises(DemandError) as limited:
            self.api.poll("abc-xyz")
        self.assertEqual(limited.exception.retry_after_seconds, 55)
        self.assertEqual(limited.exception.job_id, "abc-xyz")
        for query, code in ((QUERY, "job_not_found"), (dict(QUERY, cursor="a"), "not_indexed"),
                            (QUERY, "reorg"), (QUERY, "http_error")):
            with self.assertRaises(DemandError) as exc:
                self.api.lookup(query, allow_rpc=True)
            self.assertEqual(exc.exception.code, code)
        self.assertTrue(all(r.method == "GET" for r in self.requests))

    def test_cursor_graph_and_evidence_ids(self) -> None:
        cursor = "a+b/c=d"
        self.replies.extend([
            httpx.Response(200, json=dict(SAMPLE["graph"], next_cursor=cursor, truncated=True)),
            httpx.Response(200, json=dict(SAMPLE["graph"], edges=[])),
            httpx.Response(200, json=SAMPLE["observations"]),
            httpx.Response(200, json=CACHED),
        ])
        pages = list(self.api.dependency_pages(ADDRESS, dict(RANGE, depth=2)))
        self.assertEqual(len(pages), 2)
        edge = pages[0]["edges"][0]
        self.assertEqual(pages[0]["cache_coverage"], "none")
        self.assertEqual((edge["depth"], edge["trace_depth"], edge["reverted"]), (1, 2, None))
        req = self.requests[1]
        self.assertEqual(req.url.path, "/chain/contracts/dependencies/" + ADDRESS)
        self.assertEqual(req.url.params["cursor"], cursor)
        self.assertEqual(req.url.params["scope"], "demand")
        self.assertEqual(req.url.params["depth"], "2")
        obs = next(self.api.observation_pages(ADDRESS, RANGE))
        self.assertEqual(self.requests[2].url.params["kind"], "call")
        page = next(self.api.cached_pages(QUERY))
        for item in (obs["items"][0], page["items"][0]):
            self.assertEqual(item["evidence_id"], edge["evidence_id"])
        self.assertTrue(all(r.method == "GET" for r in self.requests))

    def test_rejects_bad_evidence_job_or_range(self) -> None:
        self.replies.extend([
            httpx.Response(200, json=dict(SAMPLE["graph"], complete=True)),
            httpx.Response(200, json=dict(CACHED, items=[{}])),
            httpx.Response(202, json=dict(PENDING, job_id="changed")),
        ])
        with self.assertRaises(DemandError):
            self.api.dependencies(ADDRESS, RANGE)
        with self.assertRaises(DemandError):
            self.api.cached(QUERY)
        with self.assertRaises(DemandError):
            self.api.poll("original")
        with self.assertRaises(ValueError):
            self.api.dependencies("../bad", RANGE)
        with self.assertRaises(ValueError):
            self.api.dependencies(ADDRESS, dict(RANGE, depth=9))
        with self.assertRaises(ValueError):
            self.api.observations(ADDRESS, dict(RANGE, limit=201))
        with self.assertRaises(ValueError):
            self.api.observations(ADDRESS, dict(RANGE, to_block=2088))

    def test_stops_on_repeated_cursor(self) -> None:
        self.replies.append(httpx.Response(200, json=dict(CACHED, next_cursor="first")))
        pages = self.api.cached_pages(dict(QUERY, cursor="first"))
        next(pages)
        with self.assertRaises(DemandError) as exc:
            next(pages)
        self.assertEqual(exc.exception.code, "cursor_loop")
