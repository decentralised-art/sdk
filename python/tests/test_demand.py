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

    def test_generated_capabilities_and_quality_preserve_nullable_fields(self) -> None:
        from decentralised_art.decentralised_art_api_client.models import (
            EvmCapabilities, EvmDemandQuality,
        )
        self.assertEqual(EvmCapabilities.from_dict(SAMPLE["capabilities"]).to_dict(),
                         SAMPLE["capabilities"])
        self.assertEqual(EvmDemandQuality.from_dict(SAMPLE["quality"]).to_dict(),
                         SAMPLE["quality"])

    def test_generated_metrics_preserve_nullable_rpc_budget(self) -> None:
        from decentralised_art.decentralised_art_api_client.models import EvmMetrics

        method = dict(cost_cu=20, calls_day=1, calls_month=2, used_day_cu=20, used_month_cu=40)
        budget = dict(day="2026-12-21", month="2026-12", providers={},
                      methods={"trace_block": method})
        for payload in ({}, {"rpc_budget": None}, {"rpc_budget": budget}):
            self.assertEqual(EvmMetrics.from_dict(payload).to_dict(), payload)

    def test_capabilities_no_rpc(self) -> None:
        cap = SAMPLE["capabilities"]
        self.replies.extend([
            httpx.Response(200, json=cap),
            httpx.Response(200, json=dict(cap, graph=dict(cap["graph"], quality="yes"))),
        ])
        self.assertTrue(self.api.capabilities()["graph"]["trace_reference_configured"])
        with self.assertRaises(DemandError):
            self.api.capabilities()
        self.assertTrue(all(r.method == "GET" and r.url.path.endswith("/capabilities")
                            for r in self.requests))

    def test_authorized_verification_controls_and_terminal_result(self) -> None:
        job = dict(QUERY, verify_traces=True, proxy_address=ADDRESS,
                   idempotency_key="quality-1", max_rpc_calls=31)
        checked = dict(PAGE, trace_verification="dual")
        self.replies.extend([
            httpx.Response(200, json=checked), httpx.Response(200, json=PAGE),
            httpx.Response(202, json=PENDING), httpx.Response(200, json=PAGE),
        ])
        with self.assertRaises(ValueError):
            self.api.cached(job)
        with self.assertRaises(DemandError):
            self.api.submit(job)
        for changes in (dict(verify_traces="true"), dict(proxy_address="bad")):
            with self.assertRaises(ValueError):
                self.api.submit(dict(job, **changes), allow_rpc=True)
        self.assertEqual(self.api.submit(job, allow_rpc=True), checked)
        self.assertEqual(json.loads(self.requests[0].content), job)
        with self.assertRaises(DemandError):
            self.api.submit(job, allow_rpc=True)
        pending = self.api.submit(job, allow_rpc=True, async_=True)
        with patch("time.sleep"), self.assertRaises(DemandError):
            self.api.wait(pending, require_dual=True)
        self.assertEqual([r.method for r in self.requests], ["POST", "POST", "POST", "GET"])

    def test_quality_is_read_only_scoped_and_checked(self) -> None:
        quality = SAMPLE["quality"]
        graph = dict(SAMPLE["graph"], quality=quality, cache_coverage="partial",
                     edges=[dict(SAMPLE["graph"]["edges"][0], trace_verification="dual")])
        invalid = [
            dict(quality=None), dict(quality=dict(quality, dual_blocks=3)),
            dict(quality=dict(quality, missing_ranges=[])), dict(edges=SAMPLE["graph"]["edges"]),
            dict(quality=dict(quality, static_edges=[None])),
            dict(quality=dict(quality, sources=[dict(quality["sources"][0], license=1)])),
            dict(quality=dict(quality, proxy_history=[
                dict(quality["proxy_history"][0], block_number=43)])),
        ]
        self.replies.extend([
            httpx.Response(200, json=dict(graph, next_cursor="n")),
            httpx.Response(200, json=graph),
            *(httpx.Response(200, json=dict(graph, **change)) for change in invalid),
        ])
        params = dict(RANGE, quality=True)
        pages = list(self.api.dependency_pages(ADDRESS, params))
        self.assertEqual(len(pages), 2)
        details = pages[1]["quality"]
        self.assertEqual(details["sources"][0]["license"], "MIT")
        self.assertIsNone(details["sources"][1]["license"])
        self.assertIsNone(details["sources"][1]["source_hash"])
        self.assertEqual(details["last_checked_at"], 1770000123)
        self.assertEqual(details["static_edges"][1]["block_number"], 30)
        self.assertEqual(details["static_edges"][1]["source"], "catalogue:getter")
        for _ in invalid:
            with self.assertRaises(DemandError):
                self.api.dependencies(ADDRESS, params)
        self.assertTrue(all(r.method == "GET" and r.url.params["quality"] == "true"
                            for r in self.requests))

    def test_disagreement_and_reference_failure_preserve_error_fields(self) -> None:
        job = "123456789012345678901234"
        self.replies.extend([
            httpx.Response(409, json=dict(code="trace_disagreement")),
            httpx.Response(503, json=dict(code="trace_reference_unavailable",
                                          retry_after_seconds=45),
                           headers={"Retry-After": "5", "X-DCN-Job-Id": job}),
        ])
        with self.assertRaises(DemandError) as conflict:
            self.api.poll(job)
        self.assertEqual(conflict.exception.code, "trace_disagreement")
        with self.assertRaises(DemandError) as unavailable:
            self.api.submit(dict(QUERY, verify_traces=True), allow_rpc=True)
        error = unavailable.exception
        self.assertEqual((error.status, error.code, error.retry_after_seconds, error.job_id),
                         (503, "trace_reference_unavailable", 45, job))
        self.assertEqual(len(self.requests), 2)

    def test_stops_on_repeated_cursor(self) -> None:
        self.replies.append(httpx.Response(200, json=dict(CACHED, next_cursor="first")))
        pages = self.api.cached_pages(dict(QUERY, cursor="first"))
        next(pages)
        with self.assertRaises(DemandError) as exc:
            next(pages)
        self.assertEqual(exc.exception.code, "cursor_loop")
