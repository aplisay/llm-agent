"""REST callbacks back into the llm-agent agent-db API.

Section 8 of docs/livekit-agent-architecture.md is authoritative. Endpoints,
header names, and idempotency behaviour mirror the LiveKit worker's
``api-client.ts`` so the same REST server can serve both implementations.
"""

from __future__ import annotations

import asyncio
import os
import time
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable, Optional

import httpx
from loguru import logger
from pydantic import BaseModel, PrivateAttr

from . import http_client


class ApiRequestError(Exception):
    def __init__(self, status: int, body: Any, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.body = body or {}
        self.code = self.body.get("code") if isinstance(self.body, dict) else None
        self.scope = self.body.get("scope") if isinstance(self.body, dict) else None
        self.details = self.body.get("details") if isinstance(self.body, dict) else None


class AgentConcurrencyLimitExceededBusyError(Exception):
    code = "AGENT_CONCURRENCY_LIMIT_EXCEEDED"
    status = 429

    def __init__(
        self,
        scope: Optional[str] = None,
        details: Any = None,
        original_error: Optional[str] = None,
    ) -> None:
        scope_suffix = f" [{scope}]" if scope else ""
        original = f" - {original_error}" if original_error else ""
        super().__init__(f"busy: AGENT_CONCURRENCY_LIMIT_EXCEEDED{scope_suffix}{original}")
        self.scope = scope
        self.details = details


def _base_url() -> str:
    base = os.environ.get("SERVICE_BASE_URI")
    if not base:
        raise RuntimeError("SERVICE_BASE_URI environment variable is required")
    return base


def _shared_token() -> Optional[str]:
    return os.environ.get("SHARED_API_TOKEN")


async def _request(
    method: str,
    endpoint: str,
    *,
    params: Optional[dict] = None,
    body: Any = None,
    timeout: float = 30.0,
) -> Any:
    url = f"{_base_url()}{endpoint}"
    headers = {"Content-Type": "application/json"}
    token = _shared_token()
    if token:
        headers["x-shared-token"] = token

    try:
        # Shared, pooled, keep-alive client (W4). The deadline goes on
        # the request, not the client, so one caller's timeout can never
        # apply to another's.
        client = await http_client.get_client("agent-db")
        resp = await client.request(
            method, url, params=params, json=body, headers=headers, timeout=timeout
        )
    except httpx.ConnectError as e:
        # DNS / TCP failure reaching the llm-agent REST server. Most common
        # cause in dev is SERVICE_BASE_URI unset, pointed at an unresolvable
        # placeholder, or set to https:// against a plain-HTTP server (a
        # WRONG_VERSION_NUMBER error surfaces as ConnectError too).
        msg = (
            f"cannot reach llm-agent REST server at {url}: {e}. "
            "Check SERVICE_BASE_URI (scheme + host) on the worker and that "
            "the llm-agent server is running and reachable from this host."
        )
        logger.bind(url=url, method=method, error=str(e)).error(msg)
        raise ApiRequestError(502, {"error": msg}, msg) from e
    except httpx.RequestError as e:
        # Other transport-level failures (timeout, TLS handshake errors, etc).
        msg = f"transport error calling {method} {url}: {e}"
        logger.bind(url=url, method=method, error=str(e)).error(msg)
        raise ApiRequestError(502, {"error": msg}, msg) from e

    if resp.status_code >= 400:
        text = resp.text
        try:
            parsed = resp.json()
        except Exception:  # noqa: BLE001
            parsed = {"raw": text}

        log_fn = (
            logger.info if resp.status_code == 404 else logger.warning if resp.status_code < 500 else logger.error
        )
        log_fn(
            f"API request failed: {method} {url} -> {resp.status_code} {text[:200]}"
        )
        raise ApiRequestError(resp.status_code, parsed, f"API request failed: {resp.status_code}")

    if resp.headers.get("content-type", "").startswith("application/json"):
        return resp.json()
    return resp.text


# ---- Lookup ----


async def get_instance_by_id(instance_id: str) -> dict:
    return await _request("GET", "/api/agent-db/instance", params={"instanceId": instance_id})


async def get_internal_agent_by_id(
    agent_id: str, expected_organisation_id: Optional[str] = None
) -> dict:
    """Fetch a full agent definition (including keys) via the internal agent-db API.

    Used for in-call ``transfer_agent`` handover and the ``fallback.agent``
    step. Always pass the calling call's organisation id so the server can
    refuse cross-tenant fetches. Mirrors ``getInternalAgentById`` in the
    LiveKit worker's api-client.ts.
    """
    params: dict = {"agentId": agent_id}
    if expected_organisation_id:
        params["expectedOrganisationId"] = expected_organisation_id
    return await _request("GET", "/api/agent-db/agent", params=params)


async def invoke_subagent(
    agent_id: str,
    input_args: dict,
    metadata: Optional[dict],
    *,
    organisation_id: str,
    call_id: Optional[str] = None,
) -> Any:
    """Invoke a ``text`` type agent as a subagent via the internal agent-db API.

    Returns the subagent's result payload (the arguments it passed to its
    builtin ``result`` function). The server bounds the invocation with its
    own SUBAGENT_TIMEOUT (default 60s), so the HTTP timeout here is set a
    little above that.
    """
    data = await _request(
        "POST",
        "/api/agent-db/subagent",
        body={
            "agentId": agent_id,
            "input": input_args,
            "metadata": metadata,
            "organisationId": organisation_id,
            "callId": call_id,
        },
        timeout=75.0,
    )
    return (data or {}).get("result") if isinstance(data, dict) else data


async def authorise_outbound_destination(
    *,
    called_id: str,
    caller_id: Optional[str] = None,
    agent_options: Optional[dict] = None,
    organisation_id: Optional[str] = None,
    user_id: Optional[str] = None,
    aplisay_id: Optional[str] = None,
    outbound_trunk_id: Optional[str] = None,
    registration_originated: bool = False,
) -> dict:
    """Authorise one outbound destination against the platform's policy.

    Returns the decision dict (``allowed``, ``code``, ``reason``, ``chargeable``,
    ``trunkId``, ``destination``). Raises on transport/server failure — the caller
    (``outbound_filter.authorise_destination``) treats that as a REFUSAL, since the
    policy it enforces (per-trunk operator filter + destination rating on our own
    carrier trunks) cannot be evaluated here.
    """
    return await _request(
        "POST",
        "/api/agent-db/outbound-authorisation",
        body={
            "calledId": called_id,
            "callerId": caller_id,
            "agentOptions": agent_options or {},
            "organisationId": organisation_id,
            "userId": user_id,
            "aplisayId": aplisay_id,
            "outboundTrunkId": outbound_trunk_id,
            "registrationOriginated": bool(registration_originated),
        },
    )


async def get_phone_number(number: str) -> Optional[dict]:
    """Look up a provisioned PhoneNumber (DDI/trunk number) by E.164 number.

    Returns the row (``number``, ``outbound``, ``aplisayId``, ``instanceId``,
    ...) or ``None`` if not found. Used to resolve the egress trunk + validate
    the caller-ID for a WebRTC-origin transfer — mirrors the PhoneNumber lookup
    in LiveKit's ``transfer-handler.ts`` ``validateAndResolveCallerId``.
    """
    try:
        result = await _request(
            "GET", "/api/agent-db/phone-numbers", params={"number": number}
        )
    except ApiRequestError:
        return None
    # Route returns a bare array of rows.
    if isinstance(result, list):
        return result[0] if result else None
    items = result.get("items") if isinstance(result, dict) else None
    return items[0] if items else None


async def get_phone_endpoint_by_id(endpoint_id: str) -> Optional[dict]:
    try:
        result = await _request("GET", "/api/agent-db/phone-endpoints", params={"id": endpoint_id})
    except ApiRequestError:
        return None
    items = result.get("items") if isinstance(result, dict) else None
    return items[0] if items else None


async def get_phone_endpoint_by_number(
    number: str, trunk_id: Optional[str] = None
) -> Optional[dict]:
    params: dict = {"number": number}
    if trunk_id:
        params["trunkId"] = trunk_id
    try:
        result = await _request("GET", "/api/agent-db/phone-endpoints", params=params)
    except ApiRequestError as e:
        if "Trunk mismatch" in str(e):
            raise
        return None
    items = result.get("items") if isinstance(result, dict) else None
    return items[0] if items else None


async def set_phone_endpoint_provisioned(number: str, provisioned: bool) -> None:
    try:
        await _request(
            "PATCH",
            f"/api/agent-db/phone-endpoints/{number}",
            body={"provisioned": provisioned},
        )
    except ApiRequestError as e:
        logger.error(f"failed to update phone provisioning state: {e}")


# ---- Call lifecycle ----


class CallRecord(BaseModel):
    id: str
    userId: str
    organisationId: str
    instanceId: str
    agentId: str
    metadata: dict = {}
    options: dict = {}

    # Set False for browser / WebRTC sessions where the worker fabricates a
    # stub Call locally instead of POSTing /api/agent-db/call. end_call() is a
    # no-op for non-persisted records.
    persisted: bool = True

    # Internal — accumulates batched logs when streamLog is False; flushed at end.
    batched_transaction_logs: list = []
    end_called: bool = False
    # Reconciled createdAt for rows already streamed: [{"id", "createdAt"}].
    transaction_log_corrections: list = []
    # Awaited by end_call() before it builds the request (user_turn_times.py).
    _before_end: Optional[Callable[["CallRecord"], Awaitable[None]]] = PrivateAttr(default=None)

    def set_before_end(self, hook: Optional[Callable[["CallRecord"], Awaitable[None]]]) -> None:
        self._before_end = hook


#: Cap on the before-end hook; the call ends regardless.
BEFORE_END_TIMEOUT_S = 2.5


async def create_call(call_data: dict) -> CallRecord:
    raw = await _request("POST", "/api/agent-db/call", body=call_data)
    record = CallRecord(
        id=raw["id"],
        userId=raw["userId"],
        organisationId=raw["organisationId"],
        instanceId=raw["instanceId"],
        agentId=raw["agentId"],
        metadata=raw.get("metadata") or {},
        options=raw.get("options") or {},
    )
    return record


async def start_call(call: CallRecord) -> None:
    try:
        await _request(
            "POST",
            f"/api/agent-db/call/{call.id}/start",
            body={"userId": call.userId, "organisationId": call.organisationId},
        )
    except ApiRequestError as err:
        if err.status == 429 and err.code == "AGENT_CONCURRENCY_LIMIT_EXCEEDED":
            raise AgentConcurrencyLimitExceededBusyError(
                scope=err.scope,
                details=err.details,
                original_error=(err.body or {}).get("error") if isinstance(err.body, dict) else None,
            )
        raise


async def end_call(
    call: CallRecord, reason: Optional[str] = None, ended_at: Optional[float] = None
) -> None:
    """``ended_at`` is a ``time.monotonic()`` reading of when the call really
    ended; the default is now."""
    if call.end_called:
        return
    call.end_called = True
    if ended_at is None:
        ended_at = time.monotonic()
    # Non-persisted stub records (browser sessions) were never POSTed to the
    # server; there's nothing for /call/:id/end to find. Calling it would 404.
    if not call.persisted:
        logger.debug(f"end_call: skipping non-persisted call {call.id}")
        return
    if call._before_end is not None:
        try:
            await asyncio.wait_for(call._before_end(call), timeout=BEFORE_END_TIMEOUT_S)
        except Exception as e:  # noqa: BLE001
            logger.warning(f"before-end hook failed; ending the call anyway: {e!r}")
    body: dict = {
        "reason": reason,
        "userId": call.userId,
        "organisationId": call.organisationId,
        # The API dates the end this long before the request arrives, so the
        # waits above do not lengthen the call.
        "endDelayMs": round((time.monotonic() - ended_at) * 1000),
    }
    if call.batched_transaction_logs:
        body["transactionLogs"] = [
            _serialise_log(entry) for entry in call.batched_transaction_logs
        ]
    if call.transaction_log_corrections:
        body["transactionLogCorrections"] = [
            _serialise_log(c) for c in call.transaction_log_corrections
        ]
    try:
        await _request("POST", f"/api/agent-db/call/{call.id}/end", body=body)
    except ApiRequestError as e:
        logger.error(f"call.end failed: {e}")
        raise


async def end_call_by_id(call_id: str, reason: Optional[str] = None) -> None:
    await _request("POST", f"/api/agent-db/call/{call_id}/end", body={"reason": reason})


# ---- Logging ----


def _serialise_log(entry: dict) -> dict:
    out = dict(entry)
    created = out.get("createdAt")
    if isinstance(created, datetime):
        out["createdAt"] = created.astimezone(timezone.utc).isoformat()
    return out


async def create_transaction_log(entry: dict) -> Optional[dict]:
    """POST one entry; returns the created row (its ``id`` is an integer)."""
    if entry.get("type") == "status":
        return None
    body = _serialise_log(entry)
    return await _request("POST", "/api/agent-db/transaction-log", body=body)


async def save_invocation_log(payload: dict) -> None:
    await _request("POST", "/api/agent-db/invocation-log", body=payload)


async def save_usage(records: Any) -> None:
    """Post one or more usage meters (LLM tokens, TTS characters, STT audio, …)
    to the platform usage ledger. Accepts a single record dict or a list."""
    body = {"records": records} if isinstance(records, list) else records
    await _request("POST", "/api/agent-db/usage", body=body)


# ---- Recording metadata ----


async def set_call_recording_data(
    call_id: str, recording_id: str, encryption_key: Optional[str] = None
) -> None:
    body: dict = {"recordingId": recording_id}
    if encryption_key:
        body["encryptionKey"] = encryption_key
    await _request("PUT", f"/api/agent-db/call/{call_id}/recording", body=body)
