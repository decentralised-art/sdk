"""Synchronous DCN Contracts client for cache reads and explicitly metered trace jobs."""

from __future__ import annotations

import re
import time
from types import TracebackType
from typing import Any, Callable, Iterator, Mapping, Optional, Type, Union, cast

import httpx

Query = Mapping[str, Union[str, int]]
Result = dict[str, Any]
_SUBMIT_ONLY = {"verify_traces", "proxy_address", "idempotency_key", "max_rpc_calls", "max_rpc_cu"}


class DemandError(RuntimeError):
    """API or local guard failure. Local failures have status zero."""

    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        retry_after_seconds: Optional[int] = None,
        job_id: Optional[str] = None,
    ):
        super().__init__(message)
        self.status = status
        self.code = code
        self.retry_after_seconds = retry_after_seconds
        self.job_id = job_id


def _json_object(value: object) -> Optional[Result]:
    # Decoded JSON objects have string keys, but each field still needs validation.
    return cast(Result, value) if isinstance(value, dict) else None


def _has_evidence_id(value: object) -> bool:
    row = _json_object(value)
    evidence_id = row.get("evidence_id") if row is not None else None
    return isinstance(evidence_id, str) and bool(re.fullmatch(r"0x[0-9a-fA-F]{64}", evidence_id))


def _seconds(value: object) -> Optional[int]:
    if isinstance(value, str) and re.fullmatch(r"[0-9]{1,9}", value):
        value = int(value)
    return value if type(value) is int and value > 0 else None


def _scope(address: str, query: Query, maximum: int) -> dict[str, Union[str, int]]:
    if not re.fullmatch(r"0x[0-9a-fA-F]{40}", address):
        raise ValueError("Invalid contract address")
    first = query.get("from_block")
    last = query.get("to_block")
    chain = query.get("chain_id")
    limit = query.get("limit", 1)
    if not (
        type(chain) is int and 1 <= chain <= 2**53 - 1
        and type(first) is int and type(last) is int and 0 <= first <= last <= 2**53 - 1
        and last - first < 2048 and query.get("direction") in ("in", "out")
        and type(limit) is int and 1 <= limit <= maximum
    ):
        raise ValueError("Invalid graph range or page limit")
    return {**query, "scope": "demand"}


def _address(value: object) -> bool:
    return isinstance(value, str) and bool(re.fullmatch(r"0x[0-9a-fA-F]{40}", value))


def _verified(page: Result) -> None:
    if page.get("trace_verification") != "dual":
        raise DemandError(200, "invalid_response", "Dual trace verification missing")


def _check_quality(page: Result, address: str, query: Query) -> None:
    first, last = int(query["from_block"]), int(query["to_block"])
    invalid = DemandError(200, "invalid_response", "Malformed graph quality")
    q = _json_object(page.get("quality"))
    if (q is None or str(page.get("address")).lower() != address.lower()
            or page.get("chain_id") != query["chain_id"]
            or page.get("direction") != query["direction"]
            or any(data.get("from_block") != first or data.get("to_block") != last
                   for data in (page, q))
            or type(q.get("covered_blocks")) is not int or type(q.get("dual_blocks")) is not int
            or not 0 <= q["dual_blocks"] <= q["covered_blocks"] <= last - first + 1
            or "last_checked_at" not in q or (
                q["last_checked_at"] is not None
                and (type(q["last_checked_at"]) is not int or q["last_checked_at"] < 0))
            or type(q.get("truncated")) is not bool):
        raise invalid
    for field in ("missing_ranges", "proxy_history", "static_edges", "sources"):
        if (not isinstance(q.get(field), list)
                or not all(isinstance(item, dict) for item in q[field])):
            raise invalid
    for edge in page["edges"]:
        if (edge.get("trace_verification") not in ("single", "dual")
                or type(edge.get("block_number")) is not int
                or not first <= edge["block_number"] <= last):
            raise invalid
    end, missing = first - 1, 0
    for gap in q["missing_ranges"]:
        if (type(gap.get("from_block")) is not int or type(gap.get("to_block")) is not int
                or not end < gap["from_block"] <= gap["to_block"] <= last):
            raise invalid
        missing += gap["to_block"] - gap["from_block"] + 1
        end = gap["to_block"]
    coverage = "none" if not q["covered_blocks"] else "partial" if missing else "covered"
    if (missing + q["covered_blocks"] != last - first + 1
            or page["cache_coverage"] != coverage):
        raise invalid
    for sample in q["proxy_history"]:
        if (str(sample.get("address")).lower() != address.lower()
                or type(sample.get("block_number")) is not int
                or not first <= sample["block_number"] <= last
                or not re.fullmatch(r"0x[0-9a-fA-F]{64}", str(sample.get("block_hash")))
                or type(sample.get("recorded_at")) is not int or sample["recorded_at"] < 0
                or sample.get("kind") not in ("eip1967", "beacon", "eip1167", "none", "unresolved")
                or any(k not in sample or (sample[k] is not None and not _address(sample[k]))
                       for k in ("implementation", "beacon"))
                or "changed" not in sample
                or (sample["changed"] is not None and type(sample["changed"]) is not bool)):
            raise invalid
    for edge in q["static_edges"]:
        height, end_height = edge.get("block_number"), edge.get("end_block")
        if (not _address(edge.get("from")) or not _address(edge.get("to"))
                or edge["from" if query["direction"] == "out" else "to"].lower() != address.lower()
                or not isinstance(edge.get("kind"), str) or not isinstance(edge.get("source"), str)
                or "block_number" not in edge
                or (height is not None and (type(height) is not int or not 0 <= height <= last))
                or (end_height is not None
                    and (type(end_height) is not int or end_height < first))):
            raise invalid
    for source in q["sources"]:
        if (not _address(source.get("address")) or not isinstance(source.get("origin"), str)
                or any(k not in source or (source[k] is not None and not isinstance(source[k], str))
                       for k in ("license", "source_hash"))):
            raise invalid


def _pages(query: Query, read: Callable[[Query], Result]) -> Iterator[Result]:
    seen: set[str] = set()
    current = dict(query)
    while True:
        cursor = current.get("cursor")
        if cursor:
            if str(cursor) in seen:
                raise DemandError(0, "cursor_loop", "Repeated page cursor")
            seen.add(str(cursor))
        page = read(current)
        yield page
        if not page["next_cursor"]:
            return
        current["cursor"] = page["next_cursor"]


class DemandClient:
    """Supply the exact /chain/contracts prefix and a Contracts service key."""

    def __init__(
        self,
        base_url: str,
        api_key: str,
        project: Optional[str] = None,
        *,
        timeout: float = 45,
        transport: Optional[httpx.BaseTransport] = None,
    ):
        base = httpx.URL(base_url)
        if base.scheme not in ("http", "https") or not base.host or base.query or base.fragment:
            raise ValueError("Expected a contracts API base URL")
        headers = {"Accept": "application/json", "X-DCN-Contracts-Key": api_key}
        if project:
            headers["X-DCN-Project"] = project
        self._http = httpx.Client(
            base_url=base,
            headers=headers,
            timeout=timeout,
            transport=transport,
            trust_env=False,
            follow_redirects=False,
        )

    def close(self) -> None:
        self._http.close()

    def __enter__(self) -> DemandClient:
        return self

    def __exit__(
        self, exc_type: Optional[Type[BaseException]], exc: Optional[BaseException],
        traceback: Optional[TracebackType],
    ) -> None:
        self.close()

    def _request(
        self, path: str, query: Optional[Query] = None, *,
        body: Optional[Mapping[str, object]] = None, job_id: Optional[str] = None,
    ) -> Result:
        if body is None:
            if query and _SUBMIT_ONLY.intersection(query):
                raise ValueError("Use submit() for job controls")
            response = self._http.get(path, params=query)
        else:
            response = self._http.post(path, json=body)
        status = response.status_code
        try:
            data = response.json()
        except ValueError:
            data = None
        value: Result = _json_object(data) or {}
        retry = max(_seconds(response.headers.get("Retry-After")) or 0,
                    _seconds(value.get("retry_after_seconds")) or 0) or None
        if not response.is_success:
            handle = response.headers.get("X-DCN-Job-Id")
            if not job_id and handle and re.fullmatch(r"[A-Za-z0-9_-]{24}", handle):
                job_id = handle
            raise DemandError(
                status,
                str(value.get("code", "http_error")),
                str(value.get("message", response.reason_phrase)),
                retry, job_id,
            )
        invalid = DemandError(
            status, "invalid_response", "Malformed demand response", retry, job_id
        )
        if status == 202:
            handle = value.get("job_id")
            if (
                (body is None and not job_id) or not isinstance(handle, str) or not handle
                or (job_id and handle != job_id) or not retry
                or value.get("state") not in ("queued", "running")
            ):
                raise invalid
            return {**value, "retry_after_seconds": retry}
        if path == "capabilities":
            flags = _json_object(value.get("graph"))
            demand = _json_object(value.get("demand"))
            if (status != 200 or type(value.get("chain_id")) is not int
                    or not isinstance(value.get("scopes"), list) or flags is None
                    or flags.get("complete") is not False or type(flags.get("demand")) is not bool
                    or type(flags.get("quality", False)) is not bool
                    or type(flags.get("trace_reference_configured", False)) is not bool
                    or demand is None or type(demand.get("submit")) is not bool):
                raise invalid
            return value
        rows = value.get("edges" if path.startswith("dependencies/") else "items")
        if (
            status != 200 or value.get("complete") is not False
            or value.get("evidence") != "provider_reported"
            or (path != "demand" and (
                value.get("scope") != "demand"
                or value.get("cache_coverage") not in ("none", "partial", "covered")
            ))
            or not isinstance(rows, list)
            or not all(_has_evidence_id(row) for row in cast(list[object], rows))
            or "next_cursor" not in value
            or (value["next_cursor"] is not None and not isinstance(value["next_cursor"], str))
        ):
            raise invalid
        return value

    def capabilities(self) -> Result:
        """Read local permissions and configured features without probing providers."""
        return self._request("capabilities")

    def cached(self, query: Query) -> Result:
        """Read a local page. A missing scope raises 404 not_indexed."""
        return self._request("demand", query)

    def submit(
        self, query: Query, *, allow_rpc: bool = False, async_: Optional[bool] = None,
        refresh: Optional[bool] = None,
    ) -> Result:
        """Submit once. Omit async_ for automatic handoff to a job after 20 seconds."""
        if allow_rpc is not True:
            raise DemandError(0, "rpc_not_allowed", "Submitting requires allow_rpc=True")
        if "cursor" in query:
            raise ValueError("Use cached() for subsequent pages")
        if type(query.get("verify_traces", False)) is not bool:
            raise ValueError("Expected boolean verify_traces")
        if "proxy_address" in query and not _address(query["proxy_address"]):
            raise ValueError("Invalid proxy address")
        body = dict(query)
        body.pop("async", None)
        if async_ is not None:
            body["async"] = async_
        body.pop("refresh", None)
        if refresh is not None:
            body["refresh"] = refresh
        result = self._request("demand", body=body)
        if body.get("verify_traces") and "job_id" not in result:
            _verified(result)
        return result

    def poll(self, job_id: str) -> Result:
        """Use the submitting key. A terminal error is raised with the original status."""
        if not job_id:
            raise ValueError("Expected a job ID")
        return self._request("demand", {"job_id": job_id}, job_id=job_id)

    def wait(self, result: Result, *, max_polls: int = 60, require_dual: bool = False) -> Result:
        """Wait for a pending job. Limit exhaustion retains its ID for later polling."""
        if type(max_polls) is not int or max_polls < 0:
            raise ValueError("Invalid max_polls")
        while "job_id" in result:
            if not max_polls:
                raise DemandError(
                    202, "poll_limit", "Job is still pending",
                    result["retry_after_seconds"], result["job_id"],
                )
            max_polls -= 1
            time.sleep(result["retry_after_seconds"])
            result = self.poll(result["job_id"])
        if require_dual:
            _verified(result)
        return result

    def lookup(self, query: Query, *, allow_rpc: bool = False, max_polls: int = 60) -> Result:
        """Start a job only on a first-page cache miss with explicit RPC permission."""
        try:
            return self.cached(query)
        except DemandError as exc:
            if (
                allow_rpc is not True or "cursor" in query
                or exc.status != 404 or exc.code != "not_indexed"
            ):
                raise
        return self.wait(self.submit(query, allow_rpc=True, async_=True), max_polls=max_polls)

    def dependencies(self, address: str, query: Query) -> Result:
        """Traverse retained evidence. Edge depth counts hops, trace_depth counts nesting."""
        params = _scope(address, query, 500)
        depth = params.setdefault("depth", 1)
        if type(depth) is not int or not 1 <= depth <= 8:
            raise ValueError("Expected depth 1–8")
        quality = params.pop("quality", False)
        if type(quality) is not bool:
            raise ValueError("Expected boolean quality")
        if quality:
            params["quality"] = True
        page = self._request("dependencies/" + address, params)
        if quality:
            _check_quality(page, address, params)
        return page

    def observations(self, address: str, query: Query) -> Result:
        """Read cached call frames. Incidental hits can have cache_coverage=none."""
        params = _scope(address, query, 200)
        params["kind"] = "call"
        return self._request("observations/" + address, params)

    def cached_pages(self, query: Query) -> Iterator[Result]:
        return _pages(query, self.cached)

    def dependency_pages(self, address: str, query: Query) -> Iterator[Result]:
        return _pages(query, lambda params: self.dependencies(address, params))

    def observation_pages(self, address: str, query: Query) -> Iterator[Result]:
        return _pages(query, lambda params: self.observations(address, params))
