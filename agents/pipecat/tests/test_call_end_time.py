"""The call record's end is dated from when the call really ended.

The worker does work after the call ends and before it sends the end request:
the pipeline stops (closing each vendor connection) and the usage is flushed.
The API dates the end ``endDelayMs`` before the request arrives, so that work
must count towards ``endDelayMs`` and not lengthen the billed call.

These tests run a real pipeline. Only the network edges are fake: the agent-db
HTTP API and the model services inside the voice pipeline.
"""

from __future__ import annotations

import asyncio
import time
from typing import Callable

from pipecat.frames.frames import CancelFrame, Frame
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.task import PipelineParams, PipelineTask
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor

from pipecat_aplisay import api_client
from pipecat_aplisay import call_session as cs
from pipecat_aplisay.call_session import CallSession

MODEL = "pipecat:openai/gpt-4o"
# How long the pipeline takes to stop, and the usage flush takes, here.
STOP_SECS = 0.15
FLUSH_SECS = 0.15


class _Passthrough(FrameProcessor):
    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        await super().process_frame(frame, direction)
        await self.push_frame(frame, direction)


class _SlowToStop(FrameProcessor):
    """A service that takes a while to close its vendor connection."""

    async def process_frame(self, frame: Frame, direction: FrameDirection) -> None:
        await super().process_frame(frame, direction)
        if isinstance(frame, CancelFrame):
            await asyncio.sleep(STOP_SECS)
        await self.push_frame(frame, direction)


class _Transport:
    def __init__(self) -> None:
        self.started = asyncio.Event()
        self._input = _Passthrough()
        self._output = _Passthrough()
        self._handlers: dict[str, list] = {}

    def input(self) -> FrameProcessor:
        return self._input

    def output(self) -> FrameProcessor:
        return self._output

    def event_handler(self, name: str) -> Callable:
        def register(fn: Callable) -> Callable:
            self._handlers.setdefault(name, []).append(fn)
            return fn

        return register

    async def disconnect(self) -> None:
        """The caller hung up: what the real transports report."""
        for fn in list(self._handlers.get("on_client_disconnected", [])):
            await fn(self)


class _GatewaySession:
    def __init__(self) -> None:
        self.transport = _Transport()

    async def hangup(self, _reason: str = "") -> None:
        await self.transport.disconnect()

    async def shutdown(self) -> None:
        await self.transport.disconnect()


class _AgentDb:
    """The agent-db API: the usage write is slow, and end requests are kept."""

    def __init__(self) -> None:
        self.ends: list[tuple[float, dict]] = []

    async def request(self, method: str, endpoint: str, *, params=None, body=None, timeout=30.0):
        if endpoint == "/api/agent-db/usage":
            await asyncio.sleep(FLUSH_SECS)
        elif endpoint.endswith("/end"):
            self.ends.append((time.monotonic(), body))
        return {}


def _install(monkeypatch) -> _AgentDb:
    db = _AgentDb()
    monkeypatch.setattr(api_client, "_request", db.request)

    async def build_voice_session(*, transport, **_kwargs):
        pipeline = Pipeline([transport.input(), _SlowToStop(), transport.output()])
        task = PipelineTask(pipeline, params=PipelineParams(), idle_timeout_secs=None)

        # A cancel before this point only cleans the pipeline up: no CancelFrame.
        @task.event_handler("on_pipeline_started")
        async def _started(*_args) -> None:
            transport.started.set()

        return task, None, None, None

    monkeypatch.setattr(cs, "build_voice_session", build_voice_session)
    return db


def _session() -> CallSession:
    agent = {
        "id": "agent-1",
        "userId": "user-1",
        "organisationId": "org-1",
        "modelName": MODEL,
        "prompt": "You answer calls for the surgery.",
        "options": {},
        "functions": [],
    }
    call = api_client.CallRecord(
        id="call-1", userId="user-1", organisationId="org-1", instanceId="inst-1", agentId="agent-1"
    )
    return CallSession(
        session_id="session-1",
        agent=agent,
        instance={"id": "inst-1", "streamLog": False},
        sip_gateway=None,  # type: ignore[arg-type]
        gateway_session=_GatewaySession(),  # type: ignore[arg-type]
        call=call,
    )


def test_a_caller_hang_up_is_dated_from_the_disconnect(monkeypatch):
    db = _install(monkeypatch)
    session = _session()

    async def scenario() -> float:
        task, max_secs = await session.prepare_run(session.agent, MODEL, session.agent["prompt"])
        run = asyncio.create_task(session.run_prepared(task, max_secs))
        await asyncio.wait_for(session.gateway_session.transport.started.wait(), 5)
        session._usage_observer.add_meter("stt-aux", "milliseconds", 1000, provider="deepgram")
        hung_up = time.monotonic()
        await session.gateway_session.transport.disconnect()
        await asyncio.wait_for(run, 5)
        return hung_up

    hung_up = asyncio.run(asyncio.wait_for(scenario(), 20))

    [(sent_at, body)] = db.ends
    held_ms = (sent_at - hung_up) * 1000
    # The pipeline stop and the usage flush both ran before the end request.
    assert held_ms >= (STOP_SECS + FLUSH_SECS) * 1000 - 20
    assert abs(body["endDelayMs"] - held_ms) < 50, (body["endDelayMs"], held_ms)


def test_an_agent_hang_up_counts_the_usage_flush(monkeypatch):
    db = _install(monkeypatch)
    session = _session()

    class _Observer:
        async def flush(self, _call, *, finalised=False):
            await asyncio.sleep(FLUSH_SECS)

    session._usage_observer = _Observer()

    asyncio.run(session._end("Agent initiated hangup"))

    [(_, body)] = db.ends
    assert body["endDelayMs"] >= FLUSH_SECS * 1000 - 10, body["endDelayMs"]


def test_a_disconnect_seen_by_an_earlier_pipeline_is_not_used(monkeypatch):
    # After a full agent handover the old pipeline's disconnect handler can
    # still fire. Its time must not date the continuation call's end.
    db = _install(monkeypatch)
    session = _session()
    session._client_gone = (object(), time.monotonic() - 30)

    async def scenario() -> None:
        task, max_secs = await session.prepare_run(session.agent, MODEL, session.agent["prompt"])
        run = asyncio.create_task(session.run_prepared(task, max_secs))
        await asyncio.wait_for(session.gateway_session.transport.started.wait(), 5)
        await task.cancel()
        await asyncio.wait_for(run, 5)

    asyncio.run(asyncio.wait_for(scenario(), 20))

    [(_, body)] = db.ends
    assert body["endDelayMs"] < 1000, body["endDelayMs"]
