"""``DEEPGRAM_BASE_URL`` and ``DEEPGRAM_MIP_OPT_OUT``: the URL each Deepgram
service would open, with the settings set and with them unset. The sockets are
stopped before they open.

Mirrors agents/livekit/test/deepgram-endpoint.test.ts.
"""

from __future__ import annotations

import asyncio
import urllib.parse
from contextlib import asynccontextmanager

import pytest

from pipecat_aplisay.aux_stt import aux_stt_agent, output_stt_agent
from pipecat_aplisay.deepgram_endpoint import DeepgramEndpoint, deepgram_endpoint
from pipecat_aplisay.fixed_message import _build_message_tts
from pipecat_aplisay.fallback_message import ResolvedFallbackMessage
from pipecat_aplisay.voice_session import _build_side_stt, build_stt_service, build_tts_service

EU = {"DEEPGRAM_BASE_URL": "https://api.eu.deepgram.com", "DEEPGRAM_MIP_OPT_OUT": "true"}
DEEPGRAM_TTS = {"vendor": "deepgram", "voice": "aura-asteria-en"}


class _Stop(Exception):
    pass


@pytest.fixture(autouse=True)
def settings(monkeypatch):
    monkeypatch.setenv("DEEPGRAM_API_KEY", "made-up-deepgram-key")
    monkeypatch.delenv("DEEPGRAM_BASE_URL", raising=False)
    monkeypatch.delenv("DEEPGRAM_MIP_OPT_OUT", raising=False)


@pytest.fixture
def eu(monkeypatch):
    for name, value in EU.items():
        monkeypatch.setenv(name, value)


@pytest.fixture
def stt_urls(monkeypatch):
    """Every URL the Deepgram SDK would open a socket to, stopped before it opens."""
    import deepgram.listen.v1.client as sdk_client
    import deepgram.listen.v1.raw_client as raw_client

    seen: list[str] = []

    @asynccontextmanager
    async def fake_connect(url, **_):
        seen.append(url)
        raise _Stop()
        yield  # pragma: no cover

    monkeypatch.setattr(sdk_client, "websockets_client_connect", fake_connect, raising=False)
    monkeypatch.setattr(raw_client, "websockets_client_connect", fake_connect, raising=False)
    return seen


def _stt_url(service, seen: list[str]) -> urllib.parse.ParseResult:
    async def connect_once():
        with pytest.raises(_Stop):
            async with service._client.listen.v1.connect(**service._build_connect_kwargs()):
                pass  # pragma: no cover

    asyncio.run(connect_once())
    return urllib.parse.urlparse(seen[-1])


def _tts_url(service) -> urllib.parse.ParseResult:
    seen: list[str] = []

    async def fake_connect(url, **_):
        seen.append(url)
        raise _Stop()

    async def no_error_frame(*_args, **_kwargs):
        return None

    service._websocket_connect = fake_connect
    service.push_error_frame = no_error_frame
    asyncio.run(service._connect_websocket())
    return urllib.parse.urlparse(seen[-1])


def _agent(stt=None, tts=None) -> dict:
    return {"modelName": "pipecat:openai/gpt-4o-mini", "options": {"stt": stt or {}, "tts": tts or {}}}


#: Each place the worker builds a Deepgram STT service. A bridged call on the
#: sipbridge gateway builds one per side with build_stt_service.
STT_BUILDERS = {
    "the agent's speech to text, and each side of a bridged call": lambda: build_stt_service(_agent()),
    "the auxiliary transcript": lambda: _build_side_stt(
        aux_stt_agent(_agent(), {"vendor": "deepgram"}), {"vendor": "deepgram"}, long_pause=True
    ),
    "the output audit": lambda: _build_side_stt(
        output_stt_agent(_agent(), {"vendor": "deepgram"}), {"vendor": "deepgram"}
    ),
}

#: Each place the worker builds a Deepgram TTS service.
TTS_BUILDERS = {
    "the agent's text to speech, and an external voice": lambda: build_tts_service(_agent(tts=DEEPGRAM_TTS)),
    "a fixed or fallback message": lambda: _build_message_tts(
        _agent(), ResolvedFallbackMessage(text="Sorry.", vendor="deepgram", voice="aura-asteria-en", language=None)
    ),
}


def test_the_settings_read():
    assert deepgram_endpoint({}) == DeepgramEndpoint()
    assert deepgram_endpoint({"DEEPGRAM_BASE_URL": "", "DEEPGRAM_MIP_OPT_OUT": ""}) == DeepgramEndpoint()
    assert deepgram_endpoint(EU) == DeepgramEndpoint(
        "https://api.eu.deepgram.com", "wss://api.eu.deepgram.com", True
    )
    # The two spellings the Pipecat pod's engine start check lets through mean the same here.
    assert deepgram_endpoint({"DEEPGRAM_BASE_URL": "https://api.eu.deepgram.com/"}).ws_base == "wss://api.eu.deepgram.com"
    assert deepgram_endpoint({"DEEPGRAM_BASE_URL": "https://dg.example.test:8443"}).http_base == "https://dg.example.test:8443"
    assert deepgram_endpoint({"DEEPGRAM_MIP_OPT_OUT": "false"}) == DeepgramEndpoint()
    for bad in (
        "http://api.eu.deepgram.com",
        "wss://api.eu.deepgram.com",
        "api.eu.deepgram.com",
        "https://api.eu.deepgram.com/v1",
        "https://api.eu.deepgram.com//",
        " https://api.eu.deepgram.com",
    ):
        with pytest.raises(ValueError, match="DEEPGRAM_BASE_URL must be an https address"):
            deepgram_endpoint({"DEEPGRAM_BASE_URL": bad})
    for bad in ("1", "yes", "on", "TRUE", "True", "true ", "no"):
        with pytest.raises(ValueError, match="DEEPGRAM_MIP_OPT_OUT must be true or false"):
            deepgram_endpoint({"DEEPGRAM_MIP_OPT_OUT": bad})


@pytest.mark.parametrize("name", list(STT_BUILDERS))
def test_stt_uses_the_eu_host_and_the_opt_out(name, eu, stt_urls):
    url = _stt_url(STT_BUILDERS[name](), stt_urls)
    assert f"{url.scheme}://{url.netloc}{url.path}" == "wss://api.eu.deepgram.com/v1/listen"
    assert urllib.parse.parse_qs(url.query)["mip_opt_out"] == ["true"]


@pytest.mark.parametrize("name", list(STT_BUILDERS))
def test_stt_unset_is_as_before(name, stt_urls):
    url = _stt_url(STT_BUILDERS[name](), stt_urls)
    assert f"{url.scheme}://{url.netloc}{url.path}" == "wss://api.deepgram.com/v1/listen"
    assert "mip_opt_out" not in urllib.parse.parse_qs(url.query)


@pytest.mark.parametrize("name", list(TTS_BUILDERS))
def test_tts_uses_the_eu_host_and_the_opt_out(name, eu):
    url = _tts_url(TTS_BUILDERS[name]())
    assert f"{url.scheme}://{url.netloc}{url.path}" == "wss://api.eu.deepgram.com/v1/speak"
    assert urllib.parse.parse_qs(url.query)["mip_opt_out"] == ["true"]


@pytest.mark.parametrize("name", list(TTS_BUILDERS))
def test_tts_unset_is_as_before(name):
    url = _tts_url(TTS_BUILDERS[name]())
    assert f"{url.scheme}://{url.netloc}{url.path}" == "wss://api.deepgram.com/v1/speak"
    assert "mip_opt_out" not in urllib.parse.parse_qs(url.query)


@pytest.mark.parametrize("env", [{"DEEPGRAM_MIP_OPT_OUT": "1"}, {"DEEPGRAM_BASE_URL": "http://api.eu.deepgram.com"}])
def test_a_value_it_does_not_know_builds_no_service(env, monkeypatch):
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    with pytest.raises(ValueError, match="DEEPGRAM_"):
        build_stt_service(_agent())
    with pytest.raises(ValueError, match="DEEPGRAM_"):
        build_tts_service(_agent(tts=DEEPGRAM_TTS))


def test_stt_refuses_when_pipecat_falls_back_to_the_default_host(eu, monkeypatch):
    """Pipecat keeps the default host, with only a warning, when it cannot build a client for base_url."""
    import deepgram

    def broken(**_kwargs):
        raise TypeError("an SDK that wants another argument")

    monkeypatch.setattr(deepgram, "DeepgramClientEnvironment", broken)
    with pytest.raises(RuntimeError, match="not wss://api.eu.deepgram.com"):
        build_stt_service(_agent())
