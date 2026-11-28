"""Where the Deepgram services send speech, and whether each request opts out
of Deepgram's Model Improvement Program: ``DEEPGRAM_BASE_URL`` and
``DEEPGRAM_MIP_OPT_OUT``. With both unset the services keep their own defaults
(api.deepgram.com, no ``mip_opt_out``), as before.

The voiceblender media engine, which agents/pipecat/deploy/k8s/overlays/voiceblender
runs beside this worker, reads the same two names from the same settings bundle,
and that overlay's scripts/start.sh starts it only with these spellings, compared
as written. So the workers accept exactly those, and refuse anything else, an
empty value included. Same rules as agents/livekit/lib/deepgram-endpoint.ts."""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Any, Mapping, Optional

from loguru import logger

EU_BASE_URL = "https://api.eu.deepgram.com"


@dataclass(frozen=True)
class DeepgramEndpoint:
    #: ``https://api.eu.deepgram.com``: what the speech to text service takes
    #: as ``base_url``. Pipecat derives the ``wss://`` address from it.
    http_base: Optional[str] = None
    #: ``wss://api.eu.deepgram.com``: what the text to speech service takes as
    #: ``base_url``. It joins ``/v1/speak`` and opens a WebSocket with it.
    ws_base: Optional[str] = None
    #: True only when ``DEEPGRAM_MIP_OPT_OUT`` is set, to ``true``. Never False,
    #: so an unset setting passes nothing to the service, as before.
    mip_opt_out: Optional[bool] = None

    def service_kwargs(self, base_url: Optional[str]) -> dict[str, Any]:
        """Keyword arguments for a Pipecat Deepgram service: only those set."""
        out: dict[str, Any] = {}
        if base_url:
            out["base_url"] = base_url
        if self.mip_opt_out:
            out["mip_opt_out"] = True
        return out


def deepgram_endpoint(env: Optional[Mapping[str, str]] = None) -> DeepgramEndpoint:
    """Raises on a value it does not know, so a mistyped setting never sends speech anywhere."""
    env = os.environ if env is None else env
    base = env.get("DEEPGRAM_BASE_URL")
    opt_out = env.get("DEEPGRAM_MIP_OPT_OUT")
    if base is not None and base not in (EU_BASE_URL, f"{EU_BASE_URL}/"):
        raise ValueError(f"DEEPGRAM_BASE_URL must be {EU_BASE_URL} when it is set, or be unset")
    if opt_out is not None and opt_out != "true":
        raise ValueError("DEEPGRAM_MIP_OPT_OUT must be true when it is set, or be unset")
    return DeepgramEndpoint(
        EU_BASE_URL if base is not None else None,
        "wss://api.eu.deepgram.com" if base is not None else None,
        True if opt_out is not None else None,
    )


def exit_on_bad_settings(env: Optional[Mapping[str, str]] = None) -> None:
    """At worker start: stop on a value the Deepgram services would refuse, before any call."""
    try:
        deepgram_endpoint(env)
    except ValueError as e:
        logger.error(f"refusing to start: {e}")
        raise SystemExit(1) from e


def check_stt_host(service: Any, endpoint: DeepgramEndpoint) -> None:
    """Pipecat's DeepgramSTTService falls back to the default host, with only a
    warning, when it cannot build a client for ``base_url``. Refuse instead."""
    if not endpoint.ws_base:
        return
    try:
        host = service._client._client_wrapper.get_environment().production
    except AttributeError as e:
        raise RuntimeError(f"cannot confirm the Deepgram host is {endpoint.ws_base}") from e
    if host.rstrip("/") != endpoint.ws_base:
        raise RuntimeError(f"Deepgram STT client uses {host}, not {endpoint.ws_base}")
