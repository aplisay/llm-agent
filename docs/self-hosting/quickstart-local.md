---
title: Run the stack locally with Docker Compose
description: The API server, PostgreSQL, a LiveKit server, the LiveKit worker and the web app on one machine.
audience: operator
status: current
---

# Run the stack locally with Docker Compose

This brings up the API server, PostgreSQL, a LiveKit server, the LiveKit worker
and the web app on one machine. You need Docker with Compose 2.24 or later, and
free ports 4000, 7880, 7881, 7882/udp and 8080 on 127.0.0.1.

## Start

```shell
git clone https://github.com/aplisay/aplisay.git llm-agent && cd llm-agent
scripts/compose-setup.sh
docker compose up --build
```

`scripts/compose-setup.sh` copies `environment-example` to `.env` and fills in
random secrets: a first API key (`BOOTSTRAP_API_KEY`), `CREDENTIALS_KEY`,
`SHARED_API_TOKEN`, the database password and a LiveKit key pair. It prints the
API key and the URLs. It keeps any value already in `.env`, so it is safe to
run again.

`compose.yaml` has no default secrets. Compose stops with an error until `.env`
has them, so run the script before the first `docker compose` command.

The first build takes a few minutes. The web app is not built here: Compose
pulls its image, `ghcr.io/aplisay/frontend`. When the API is up:

```shell
curl http://localhost:4000/api/health
```

lists each runtime and provider as enabled or disabled, and names what a
disabled one is missing. `livekit` and `text` should be enabled.

## Talk to an agent

Add one model provider key to `.env` and restart with `docker compose up -d`.
The smallest set for a spoken conversation is `OPENAI_API_KEY`: the
`livekit:openai/gpt-realtime` model needs no separate speech-to-text or
text-to-speech key.

```shell
export APLISAY_KEY=<the key compose-setup.sh printed>
curl -s -H "Authorization: Bearer $APLISAY_KEY" -H 'Content-Type: application/json' \
  http://localhost:4000/api/agents -d '{
    "name": "Test agent",
    "modelName": "livekit:openai/gpt-realtime",
    "prompt": "You are a friendly assistant. Keep answers short.",
    "options": { "tts": { "voice": "alloy" } }
  }'
```

Then open the web app at <http://localhost:8080> and sign in with the API
key. On the **Build** tab, pick your agent from the list, click it in the
graph and choose **Test in browser**. The browser asks for the microphone.

You can also make and edit agents in the app, with no `curl`. Its code and
docs are at [aplisay/frontend](https://github.com/aplisay/frontend).

The web app speaks plain HTTP. Put TLS in front of it before you publish it
on a public host: see [production-checklist.md](production-checklist.md).

For a quiet office sound during slower replies, see
[background audio](../background-audio.md). Use the default `thinking` mode at
`low` volume and test on a new call. `silent` and `always` are discouraged
unless essential: they can degrade speech or caller recognition on equipment
outside the service provider's control.

## What runs where

| Service | Port | What it is |
|---|---|---|
| `postgres` | none | PostgreSQL 15, data in the `pgdata` volume |
| `api` | 4000 | The API server |
| `livekit` | 7880, 7881, 7882/udp | LiveKit server |
| `livekit-worker` | none | The LiveKit voice worker. It shares the `livekit` container's network |
| `frontend` | 8080 | The web app, with a proxy to the API. Set `UI_PORT` to move it, and `FRONTEND_VERSION` to pin another release |

Recordings go to the `recordings` volume (`RECORDING_STORAGE_PATH=file:///data/recordings`),
which the worker writes and the API server reads. Set `RECORDING_STORAGE_PATH` in
`.env` to use an `s3://` or `gs://` bucket instead.

Ports are published on 127.0.0.1. Set `APLISAY_BIND=0.0.0.0` in `.env` to
publish them on every interface.

The browser reaches LiveKit at `LIVEKIT_PUBLIC_URL` (default
`ws://localhost:7880`), and LiveKit advertises its media address as
`LIVEKIT_NODE_IP` (default `127.0.0.1`). To use the stack from another machine,
set both to this host's address.

## Optional profiles

- `docker compose --profile test-page up` adds a one-file test page on port
  8081 (`TEST_PAGE_PORT`). Paste the API key, load the agents and press
  **Start talking**. It is for development only: never publish it.
- `docker compose --profile sip-livekit up` adds LiveKit SIP and Redis for phone
  calls. It needs a public IP; see the comments in `compose.yaml`.
- `docker compose --profile edge up` adds Caddy for TLS on a public host. Set
  `APLISAY_DOMAIN`, `LIVEKIT_DOMAIN` and `LIVEKIT_PUBLIC_URL` first. The API
  and the web app are then both at `https://<APLISAY_DOMAIN>`.

The Pipecat worker and its SIP gateway are not in `compose.yaml` yet.
[telephony-routes.md](telephony-routes.md) describes each route to the phone
network.

## Next

- [choose-a-runtime.md](choose-a-runtime.md): the other runtimes and the keys
  each model needs.
- [troubleshooting.md](troubleshooting.md): when something does not start.
- [production-checklist.md](production-checklist.md): before the instance is
  reachable from the internet.
- [upgrading.md](upgrading.md): moving to a newer version.

## Smoke test

`scripts/smoke.sh` builds and starts the stack, checks `GET /api/health`, uses
the first API key, checks that the web app loads and reaches the API, creates a text agent on `text:stub/echo` and runs one chat
round trip, then tears the stack down. It needs no provider key: the stub
model, which repeats its input, is listed only when `APLISAY_STUB_MODEL=1`,
and the script sets that for its own run. CI runs the same script on every
pull request to `next`.

## Stop and reset

```shell
docker compose down        # stop, keep the database
docker compose down -v     # stop and delete the database
```

If you delete `.env` but keep the database volume, the new database password
will not match. Delete the volume too, or keep the old `.env`.
