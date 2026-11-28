"""What deploy/k8s/overlays/voiceblender/scripts/start.sh refuses.

A stub stands in for voiceblender, so nothing is started and nothing is sent
anywhere. No key is set unless a case sets a made-up one.
"""

from __future__ import annotations

import re
import subprocess
from pathlib import Path

import pytest

OVERLAY = Path(__file__).resolve().parents[1] / "deploy" / "k8s" / "overlays" / "voiceblender"
START = OVERLAY / "scripts" / "start.sh"
CONFIGMAP = OVERLAY / "configmap.yaml"
WORKER_CONFIG = OVERLAY / "worker-config.yaml"

EU = "https://api.eu.deepgram.com"
STARTED = "voiceblender started"
URL_REFUSED = f"start: DEEPGRAM_BASE_URL must be {EU}"
MIP_REFUSED = "start: DEEPGRAM_MIP_OPT_OUT must be true"
UNSET = None


@pytest.fixture
def start(tmp_path):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    stub = bin_dir / "voiceblender"
    stub.write_text(
        "#!/bin/sh\n"
        'echo "voiceblender started with'
        ' DEEPGRAM_BASE_URL=${DEEPGRAM_BASE_URL:-}'
        ' DEEPGRAM_MIP_OPT_OUT=${DEEPGRAM_MIP_OPT_OUT:-}"\n'
    )
    stub.chmod(0o755)

    # In the pod start.sh runs its tools through a static busybox. Here the
    # machine's own tools stand in for it.
    busybox = tmp_path / "busybox"
    busybox.write_text('#!/bin/sh\nexec "$@"\n')
    busybox.chmod(0o755)
    script = START.read_text()
    line = "bb=/etc/node-meta/busybox\n"
    assert script.count(line) == 1, "start.sh no longer sets bb on one line: update this test"
    copy = tmp_path / "start.sh"
    copy.write_text(script.replace(line, f"bb={busybox}\n"))

    ext_ip = tmp_path / "ext-ip"
    ext_ip.write_text("203.0.113.7\n")

    base = {
        "PATH": f"{bin_dir}:/usr/bin:/bin",
        "SIP_ALLOWED_IPS": "10.110.0.6",
        "ALLOWED_IPS": "10.108.0.0/16",
        "HOST_IP": "10.110.0.9",
        "EXT_IP_FILE": str(ext_ip),
        "DEEPGRAM_BASE_URL": EU,
        "DEEPGRAM_MIP_OPT_OUT": "true",
    }

    def run(**changes: str | None) -> tuple[int, str]:
        env = dict(base)
        for name, value in changes.items():
            if value is UNSET:
                env.pop(name, None)
            else:
                env[name] = value
        done = subprocess.run(
            ["/bin/sh", str(copy)], env=env, capture_output=True, text=True, timeout=10
        )
        return done.returncode, done.stdout + done.stderr

    return run


def assert_refused(result: tuple[int, str], reason: str) -> None:
    code, out = result
    assert code != 0, out
    assert reason in out, out
    assert STARTED not in out, out


@pytest.mark.parametrize(
    "changes, url",
    [
        pytest.param({}, EU, id="the EU endpoint, opted out"),
        pytest.param({"DEEPGRAM_BASE_URL": f"{EU}/"}, f"{EU}/", id="the EU endpoint with a closing slash"),
        pytest.param({"DEEPGRAM_API_KEY": "made-up-key"}, EU, id="with a key"),
    ],
)
def test_starts(start, changes, url):
    code, out = start(**changes)
    assert code == 0, out
    assert f"Deepgram {url} (mip_opt_out true)" in out
    assert f"{STARTED} with DEEPGRAM_BASE_URL={url} DEEPGRAM_MIP_OPT_OUT=true" in out


@pytest.mark.parametrize(
    "value",
    [
        pytest.param(UNSET, id="unset: the engine's global default"),
        pytest.param("", id="empty: the engine's global default"),
        pytest.param("   ", id="only spaces, which the engine trims to its global default"),
        pytest.param("https://api.deepgram.com", id="the global endpoint"),
        pytest.param("https://api.us.deepgram.com", id="another region"),
        pytest.param("http://api.eu.deepgram.com", id="plain http to the EU host"),
        pytest.param("api.eu.deepgram.com", id="the EU host with no scheme"),
        pytest.param(f"{EU}.example.net", id="a host that only starts with the EU one"),
        pytest.param(f"{EU}/v1", id="a path after the EU host"),
        pytest.param(f"{EU}:443", id="a port after the EU host"),
        pytest.param(f"{EU}//", id="two closing slashes"),
        pytest.param(f" {EU}", id="a space before the EU address"),
        pytest.param("https://api.eu. deepgram.com", id="a space inside the address"),
    ],
)
def test_refuses_any_other_address(start, value):
    assert_refused(start(DEEPGRAM_BASE_URL=value), URL_REFUSED)


@pytest.mark.parametrize(
    "value",
    [
        pytest.param(UNSET, id="unset: the engine's default is to take part"),
        pytest.param("", id="empty"),
        pytest.param("false", id="false"),
        pytest.param("true ", id="with a space, which the engine reads as false"),
        pytest.param("True", id="True, which the engine reads as true"),
        pytest.param("1", id="1, which the engine reads as true"),
        pytest.param("yes", id="yes, which the engine reads as true"),
    ],
)
def test_refuses_any_other_opt_out(start, value):
    assert_refused(start(DEEPGRAM_MIP_OPT_OUT=value), MIP_REFUSED)


def test_refuses_with_a_key_too(start):
    assert_refused(
        start(DEEPGRAM_API_KEY="made-up-key", DEEPGRAM_BASE_URL="https://api.deepgram.com"),
        URL_REFUSED,
    )
    assert_refused(start(DEEPGRAM_API_KEY="made-up-key", DEEPGRAM_MIP_OPT_OUT=UNSET), MIP_REFUSED)


def test_the_address_is_checked_first(start):
    assert_refused(start(DEEPGRAM_BASE_URL=UNSET, DEEPGRAM_MIP_OPT_OUT=UNSET), URL_REFUSED)


def test_the_address_lists_are_still_checked_first(start):
    assert_refused(
        start(SIP_ALLOWED_IPS="", DEEPGRAM_BASE_URL=UNSET),
        "start: SIP_ALLOWED_IPS is empty",
    )
    assert_refused(
        start(ALLOWED_IPS="0.0.0.0/0", DEEPGRAM_MIP_OPT_OUT=UNSET),
        "start: ALLOWED_IPS holds a /0 range",
    )


def deepgram_values(path: Path) -> dict[str, str]:
    text = path.read_text()
    values = {}
    for name in ("DEEPGRAM_BASE_URL", "DEEPGRAM_MIP_OPT_OUT"):
        found = re.findall(rf'^\s*{name}:\s*"([^"]*)"\s*$', text, re.MULTILINE)
        assert len(found) == 1, f"{name} must be set once in {path.name}"
        values[name] = found[0]
    return values


def test_the_configmap_values_start_it(start):
    values = deepgram_values(CONFIGMAP)
    assert values == {"DEEPGRAM_BASE_URL": EU, "DEEPGRAM_MIP_OPT_OUT": "true"}
    code, out = start(**values)
    assert code == 0, out


def test_the_worker_gets_the_same_values():
    assert deepgram_values(WORKER_CONFIG) == deepgram_values(CONFIGMAP)
