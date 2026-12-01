"""Usage of the bridged-segment STT (``options.bridgedTransferTranscribe``):
``stt-bridge`` rows on the bridged call record, on both gateway topologies.

Driven with a fake gateway, socket, STT stream and STT service: nothing here
connects to a vendor.
"""

from __future__ import annotations

import asyncio
import time
import types

from pipecat_aplisay import api_client
from pipecat_aplisay import bridge_transcript as bt
from pipecat_aplisay import voice_session
from pipecat_aplisay.bridge_transcript import (
    BRIDGE_STT_TECHNOLOGY,
    BridgeSttMeter,
    BridgeTranscriptCollector,
)
from pipecat_aplisay.bridged_transfer import (
    BtaContext,
    arm_voiceblender_bta_watch,
    end_bridged_record,
    run_sipbridge_bta_watch,
)


class _Call:
    def __init__(self) -> None:
        self.id = "bridged-1"
        self.userId = "user-1"
        self.organisationId = "org-1"
        self.agentId = "agent-1"
        self.batched_transaction_logs: list = []


def _ctx(**kw) -> BtaContext:
    defaults = dict(
        targets={},
        agent={"id": "agent-1", "options": {}},
        instance={"id": "i"},
        parent_call_id="call-1",
        organisation_id="org-1",
        user_id="user-1",
        instance_id="i",
        caller_id="+441234567890",
        called_id="+441234567891",
        transcript="",
    )
    defaults.update(kw)
    ctx = BtaContext(**defaults)
    ctx.bridged_call = _Call()
    ctx.collector = BridgeTranscriptCollector(call=ctx.bridged_call, stream_log=False)
    return ctx


def _capture(monkeypatch) -> list:
    """Record save_usage and end_call, in order."""
    events: list = []

    async def save_usage(records):
        events.append(("usage", records))

    async def end_call(call, reason=None, ended_at=None):
        events.append(("end", call.id, ended_at))

    monkeypatch.setattr(api_client, "save_usage", save_usage)
    monkeypatch.setattr(api_client, "end_call", end_call)
    return events


def _rows(records) -> dict:
    return {(r["technology"], r["unit"]): r for r in records}


class TestBridgeSttMeter:
    def test_audio_is_held_back_per_leg_until_that_leg_transcribes(self):
        meter = BridgeSttMeter("deepgram", "deepgram/nova-3-general")
        meter.audio(bt.CALLER, 400)
        meter.audio(bt.TARGET, 400)
        assert meter.usage == {"milliseconds": 0, "characters": 0}
        meter.final(bt.CALLER, "  hello  ")
        assert meter.usage == {"milliseconds": 400, "characters": 5}
        meter.audio(bt.CALLER, 100.4)
        meter.audio(bt.CALLER, 100.6)  # whole milliseconds, no drift
        assert meter.usage["milliseconds"] == 601
        meter.final(bt.CALLER, "   ")  # blank: ignored
        assert meter.usage["characters"] == 5

    def test_flush_writes_finalised_rows_once_and_ignores_later_usage(self, monkeypatch):
        events = _capture(monkeypatch)
        meter = BridgeSttMeter("deepgram", "deepgram/nova-3-general")
        meter.audio(bt.TARGET, 1000)
        meter.final(bt.TARGET, "how can I help")
        meter.audio(bt.CALLER, 700)  # caller's engine never transcribed: not metered

        asyncio.run(meter.flush(_Call()))
        meter.audio(bt.TARGET, 500)
        meter.final(bt.TARGET, "more")
        asyncio.run(meter.flush(_Call()))

        assert len(events) == 1
        rows = _rows(events[0][1])
        assert set(rows) == {(BRIDGE_STT_TECHNOLOGY, "milliseconds"), (BRIDGE_STT_TECHNOLOGY, "characters")}
        ms = rows[(BRIDGE_STT_TECHNOLOGY, "milliseconds")]
        assert ms["quantity"] == 1000
        assert rows[(BRIDGE_STT_TECHNOLOGY, "characters")]["quantity"] == len("how can I help")
        assert ms["provider"] == "deepgram"
        assert ms["detail"] == "deepgram/nova-3-general"
        assert ms["sessionId"] == ms["callId"] == "bridged-1"
        assert ms["agentId"] == "agent-1"
        assert ms["organisationId"] == "org-1"
        assert ms["finalised"] is True
        assert ms["mode"] == "set"

    def test_clock_counts_running_time_once_proven(self, monkeypatch):
        events = _capture(monkeypatch)
        now = [100.0]
        meter = BridgeSttMeter("elevenlabs", clock=lambda: now[0])
        meter.start_clock(bt.CALLER)
        meter.start_clock(bt.TARGET)
        meter.final(bt.TARGET, "hi")
        now[0] = 102.5
        asyncio.run(meter.flush(_Call()))
        rows = _rows(events[0][1])
        # Only the target's engine proved itself; the caller's 2.5 s is held back.
        assert rows[(BRIDGE_STT_TECHNOLOGY, "milliseconds")]["quantity"] == 2500
        assert rows[(BRIDGE_STT_TECHNOLOGY, "milliseconds")]["provider"] == "elevenlabs"
        assert "detail" not in rows[(BRIDGE_STT_TECHNOLOGY, "milliseconds")]

    def test_nothing_metered_writes_nothing(self, monkeypatch):
        events = _capture(monkeypatch)
        meter = BridgeSttMeter("deepgram")
        meter.audio(bt.CALLER, 5000)
        asyncio.run(meter.flush(_Call()))
        assert events == []


class TestEndBridgedRecord:
    def test_usage_is_written_before_the_record_ends(self, monkeypatch):
        events = _capture(monkeypatch)
        ctx = _ctx()
        ctx.stt_meter = BridgeSttMeter("deepgram")
        ctx.stt_meter.final(bt.CALLER, "hello")
        asyncio.run(end_bridged_record(ctx, "Bridged call ended"))
        assert [e[0] for e in events] == ["usage", "end"]

    def test_no_transcription_ends_without_usage(self, monkeypatch):
        events = _capture(monkeypatch)
        asyncio.run(end_bridged_record(_ctx(), "Bridged call ended"))
        assert [e[:2] for e in events] == [("end", "bridged-1")]

    def test_the_end_time_is_taken_before_the_usage_write(self, monkeypatch):
        events = _capture(monkeypatch)
        usage_started: list = []

        async def slow_save_usage(records):
            usage_started.append(time.monotonic())
            await asyncio.sleep(0.05)

        monkeypatch.setattr(api_client, "save_usage", slow_save_usage)
        ctx = _ctx()
        ctx.stt_meter = BridgeSttMeter("deepgram")
        ctx.stt_meter.final(bt.CALLER, "hello")
        asyncio.run(end_bridged_record(ctx, "Bridged call ended"))
        [(_, _, ended_at)] = events
        assert ended_at <= usage_started[0]

    def test_a_given_end_time_is_passed_on(self, monkeypatch):
        events = _capture(monkeypatch)
        asyncio.run(end_bridged_record(_ctx(), "Bridged call ended", 12.5))
        assert events == [("end", "bridged-1", 12.5)]


class TestEndCallDelay:
    def _sent(self, monkeypatch) -> list:
        sent: list = []

        async def _request(method, path, body=None, **_kwargs):
            sent.append(body)
            return {}

        monkeypatch.setattr(api_client, "_request", _request)
        return sent

    def _call(self) -> api_client.CallRecord:
        return api_client.CallRecord(id="c1", userId="u", organisationId="o", instanceId="i", agentId="a")

    def test_end_call_sends_how_long_it_held_the_request(self, monkeypatch):
        sent = self._sent(monkeypatch)
        asyncio.run(api_client.end_call(self._call(), "normal", ended_at=time.monotonic() - 1.5))
        assert 1500 <= sent[0]["endDelayMs"] < 2500

    def test_by_default_the_delay_is_the_before_end_wait(self, monkeypatch):
        sent = self._sent(monkeypatch)
        call = self._call()

        async def hook(_call):
            await asyncio.sleep(0.05)

        call.set_before_end(hook)
        asyncio.run(api_client.end_call(call, "normal"))
        assert 50 <= sent[0]["endDelayMs"] < 1000


class _FakeVoiceblenderGateway:
    def __init__(self) -> None:
        self.stt_watchers: dict = {}
        self.gone: dict = {}
        self.started: list = []

    def register_bta_watcher(self, target_leg, caller_leg, on_digit, on_gone):
        self.gone[target_leg] = on_gone
        self.gone[caller_leg] = on_gone

    def register_stt_watcher(self, leg_id, on_text):
        self.stt_watchers[leg_id] = on_text

    def clear_bta_watcher(self, *leg_ids):
        for leg_id in leg_ids:
            self.stt_watchers.pop(leg_id, None)
            self.gone.pop(leg_id, None)

    async def start_leg_stt(self, leg_id, *, provider, language):
        self.started.append((leg_id, provider, language))

    async def stop_leg_stt(self, leg_id):
        pass


class TestVoiceblenderBridgeUsage:
    def test_native_stt_time_and_characters_land_on_the_bridged_record(self, monkeypatch):
        events = _capture(monkeypatch)

        async def run():
            gateway = _FakeVoiceblenderGateway()
            gw_session = types.SimpleNamespace(leg_id="leg-caller", bridge_peer_leg_id="leg-target")
            ctx = _ctx(transcribe={"provider": "deepgram", "language": "en"})
            await arm_voiceblender_bta_watch(gateway, gw_session, ctx, platform="pipecat")
            assert gateway.started == [
                ("leg-caller", "deepgram", "en"),
                ("leg-target", "deepgram", "en"),
            ]
            await gateway.stt_watchers["leg-caller"]("hello there")
            await asyncio.sleep(0.05)
            gateway.gone["leg-target"]()  # a bridged leg hung up
            for _ in range(50):
                if any(e[0] == "end" for e in events):
                    break
                await asyncio.sleep(0.01)
            return ctx

        ctx = asyncio.run(run())
        assert [e[0] for e in events] == ["usage", "end"]
        rows = _rows(events[0][1])
        ms = rows[(BRIDGE_STT_TECHNOLOGY, "milliseconds")]["quantity"]
        # The caller's STT ran for at least the 50 ms sleep; the target never transcribed.
        assert 50 <= ms < 5000
        assert rows[(BRIDGE_STT_TECHNOLOGY, "characters")]["quantity"] == len("hello there")
        assert rows[(BRIDGE_STT_TECHNOLOGY, "characters")]["provider"] == "deepgram"
        assert "> caller: hello there" in ctx.collector.render()


class _FakeSttStream:
    """Stands in for bridge_transcript.SttStream: a final after N feeds (or never)."""

    instances: list = []

    def __init__(self, service, on_final, **_kw) -> None:
        self.service = service
        self.on_final = on_final
        self.fed = 0
        self.stopped = False
        self.final_after = service.final_after
        self.text = service.text
        _FakeSttStream.instances.append(self)

    async def start(self) -> None:
        pass

    async def feed(self, pcm16: bytes) -> None:
        if self.stopped:
            return
        self.fed += 1
        if self.fed == self.final_after:
            await self.on_final(self.text)

    async def stop(self) -> None:
        if not self.stopped:
            self.stopped_at = time.monotonic()
        self.stopped = True


class _FakeWebSocket:
    def __init__(self, frames) -> None:
        self._frames = list(frames)

    async def receive_bytes(self):
        from starlette.websockets import WebSocketDisconnect

        if not self._frames:
            raise WebSocketDisconnect()
        return self._frames.pop(0)


class _FakeSerializer:
    async def deserialize(self, data):
        return data


class TestSipbridgeBridgeUsage:
    def test_fed_audio_and_characters_land_on_the_bridged_record(self, monkeypatch):
        from pipecat.frames.frames import InputAudioRawFrame
        import pipecat.serializers.protobuf as protobuf

        events = _capture(monkeypatch)
        _FakeSttStream.instances = []
        services = iter(
            [
                # caller: a final on the second frame; target: never.
                types.SimpleNamespace(settings=types.SimpleNamespace(model="nova-3-general", language="en"), final_after=2, text="hello"),
                types.SimpleNamespace(settings=types.SimpleNamespace(model="nova-3-general", language="en"), final_after=0, text=""),
            ]
        )
        monkeypatch.setattr(voice_session, "build_stt_service", lambda agent, long_pause=False: next(services))
        monkeypatch.setattr(bt, "SttStream", _FakeSttStream)
        monkeypatch.setattr(protobuf, "ProtobufFrameSerializer", _FakeSerializer)

        # Five 20 ms stereo frames at 16 kHz: 320 samples x 2 channels x 2 bytes.
        frame = InputAudioRawFrame(audio=b"\x00" * 1280, sample_rate=16000, num_channels=2)
        ws = _FakeWebSocket([frame] * 5)
        ctx = _ctx(transcribe={"provider": "elevenlabs", "language": None})

        asyncio.run(run_sipbridge_bta_watch(ws, object(), object(), ctx, platform="pipecat"))

        assert [e[0] for e in events] == ["usage", "end"]
        rows = _rows(events[0][1])
        ms = rows[(BRIDGE_STT_TECHNOLOGY, "milliseconds")]
        # All five caller frames (the first held back until the final); none of the target's.
        assert ms["quantity"] == 100
        assert ms["provider"] == "deepgram"
        assert ms["detail"] == "deepgram/nova-3-general"
        assert rows[(BRIDGE_STT_TECHNOLOGY, "characters")]["quantity"] == len("hello")
        assert all(s.stopped for s in _FakeSttStream.instances)
        # The bridge's end time is taken before the streams are stopped.
        assert events[-1][2] <= min(s.stopped_at for s in _FakeSttStream.instances)
        assert "> caller: hello" in ctx.collector.render()
