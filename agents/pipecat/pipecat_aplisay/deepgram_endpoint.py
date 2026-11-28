"""Where the Deepgram services send speech, and whether each request opts out
of Deepgram's Model Improvement Program: ``DEEPGRAM_BASE_URL`` and
``DEEPGRAM_MIP_OPT_OUT``. With both unset the services keep their own defaults
(api.deepgram.com, no ``mip_opt_out``), as before.

The engine in the Pipecat pod reads the same two names. Same rules as
agents/livekit/lib/deepgram-endpoint.ts."""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from typing import Any, Mapping, Optional

_BASE_URL = re.compile(r"^https://([A-Za-z0-9.-]+(?::\d{1,5})?)/?$")


@dataclass(frozen=True)
class DeepgramEndpoint:
    #: ``https://host[:port]``: what the speech to text service takes as
    #: ``base_url``. Pipecat derives the ``wss://`` address from it.
    http_base: Optional[str] = None
    #: ``wss://host[:port]``: what the text to speech service takes as ``base_url``.
    ws_base: Optional[str] = None
    #: True only when ``DEEPGRAM_MIP_OPT_OUT`` is ``true``. Never False, so an
    #: unset setting passes nothing to the service, as before.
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
    http_base = ws_base = None
    base = env.get("DEEPGRAM_BASE_URL")
    if base:
        match = _BASE_URL.match(base)
        if not match:
            raise ValueError(
                "DEEPGRAM_BASE_URL must be an https address with no path, such as "
                f'https://api.eu.deepgram.com (got "{base}")'
            )
        http_base = f"https://{match.group(1)}"
        ws_base = f"wss://{match.group(1)}"
    opt_out = env.get("DEEPGRAM_MIP_OPT_OUT")
    # ``true`` is the one spelling the Pipecat pod's engine start check lets through.
    if opt_out and opt_out not in ("true", "false"):
        raise ValueError(f'DEEPGRAM_MIP_OPT_OUT must be true or false (got "{opt_out}")')
    return DeepgramEndpoint(http_base, ws_base, True if opt_out == "true" else None)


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
