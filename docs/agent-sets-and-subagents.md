# Agent Sets, Agent-to-Agent Transfers, and Text Subagents

> Status: feature branch `feature-agent-set`, validated end-to-end on the LiveKit
> and Pipecat workers; see the support matrix below.
>
> **API users**: this page is engineering notes. The user-level guide with full
> request/response examples is [`multi-agent-api.md`](./multi-agent-api.md).

Three related features that let a single phone number or room front a *team* of
agents rather than one monolithic prompt:

1. **Agent-to-agent transfers** — a live call is handed over from one agent
   definition to another mid-call, with or without the conversation history.
2. **Agent sets** — a group of agents is created, updated and deleted as a
   single unit from one JSON document, using shortform labels for the
   references between members.
3. **Text subagents** — a new headless `text` agent type which a voice agent
   invokes like a function; the text agent does its work (its own LLM loop and
   tool calls) and returns its output by calling a definitive `result`
   function.

---

## 1. Agent-to-agent transfers (`transfer_agent` builtin)

A new builtin platform function, validated like `transfer` but targeting an
*agent* rather than a phone number:

```json
{
  "name": "transfer_to_sales",
  "implementation": "builtin",
  "platform": "transfer_agent",
  "description": "Hand the caller to the sales agent when they want to buy",
  "input_schema": {
    "type": "object",
    "properties": {
      "agent": { "type": "string", "source": "static", "from": "<agent-uuid>" },
      "includeHistory": { "type": "boolean", "source": "static", "from": true },
      "summary": {
        "type": "string",
        "description": "One or two sentences for the next agent about the caller and what they need"
      }
    }
  }
}
```

Parameters:

* `agent` (required): the target agent's UUID. Must be `static` or `metadata`
  sourced — never `generated`, for the same anti-abuse reasons as the
  `transfer` function's `number`. Inside an agent-set document this can be a
  `label:<label>` reference (see below). The target must be an
  `interactive-audio` agent in the same organisation.
* `includeHistory` (optional, `static`): when `true` the transcript of the
  conversation so far is carried into the new agent's context. When omitted or
  `false` the new agent starts clean and is explicitly told to disregard prior
  context.
* `summary` (optional, `generated`): the transferring LLM composes a short
  handover note which is delivered to the new agent alongside its prompt.

Runtime behaviour (LiveKit worker): the tool resolves the target definition
through the internal agent API (with a same-organisation guard), builds the new
agent's tools, and performs an SDK-level agent handoff (`llm.handoff()`) on the
live session. The call record continues uninterrupted; the progress log gets an
`inject` entry noting the handover. Chained transfers (A → B → C, or back to A)
work because each handed-over agent's own `transfer_agent` functions are wired
the same way.

Runtime behaviour (Pipecat worker): the same flow, implemented as an in-place
pipeline swap (`CallSession._apply_agent_transfer`): the target definition is
fetched with the same organisation guard, the LLM service's tool callbacks are
re-registered, and the pipeline is sent `LLMUpdateSettingsFrame` (new system
instruction) + `LLMMessagesUpdateFrame` (fresh context) + `LLMSetToolsFrame`
(new tool schemas) + `LLMRunFrame` so the incoming agent takes the next turn.
The outgoing agent's tool-result run is suppressed on success so the two
agents don't talk over each other.

### Handover modes

The runtime picks one of two modes per transfer:

* **In place** (same `modelName`, stack supports the swap): prompt + tools are
  replaced inside the live session (LiveKit `llm.handoff()`; Pipecat context /
  settings / tools frames). Same call record, same model and voice.
* **Full-stack restart** (model string differs, or a realtime stack whose live
  session cannot take the swapped prompt, tools or opening: Ultravox (on
  LiveKit only when the tool surface changes), GPT-Live and ElevenLabs Agents
  on both workers, and Grok voice and Gemini Live on Pipecat): the running
  agent stack
  is stopped and the target agent's own stack — model, voice, tools — starts
  on the same live call. A **child call record** is created with
  `parentId` = the original call (the bridged-transfer lineage convention);
  the original ends with `transferred to agent <id>, continued as call <id>`,
  and transcripts/usage from that point log against the child. LiveKit:
  the new `AgentSession` is started into the same room with the close/teardown
  handlers suppressed during the swap (`agentHandoverInProgress`), and the
  worker's transcript/teardown call pointer is repointed
  (`setActiveAgentCall`). Pipecat: the old pipeline task is cancelled with the
  shared connection's disconnect suppressed, a fresh transport is rebuilt
  around the same connection (`FastAPIWebsocketTransport` over the same
  websocket + serializer; `SmallWebRTCTransport` over the same peer
  connection, with a manual client-connected kick since the peer's
  "connected" event has already fired), and the `run_prepared` continuation
  loop starts the new agent's pipeline on it. Side-effecting builtin tool
  executions are shielded from Pipecat's cancel-on-interruption so a caller
  speaking over the tool call cannot kill the handover mid-flight.

Caveats:

* Full handover requires the target's model to run on the same worker
  (`livekit:` ↔ `livekit:`, `pipecat:` ↔ `pipecat:`).
* On Pipecat, full handover works on the websocket SIP gateways
  (FreeSWITCH / sipbridge / voiceblender) and browser WebRTC sessions;
  Daily legs, consultation legs, and calls with an ENGAGED media relay
  refuse it with `FAILED`.
* Concurrency is re-checked for the child call: a busy target agent aborts
  the handover with `FAILED` and the current agent keeps the call.
* Recording does not continue across a full handover on LiveKit (covers up to
  the handover); Pipecat records each call segment separately.
* On LiveKit, a same-model in-place swap on Ultravox realtime is only used
  when the tool surface is unchanged; any tool difference forces the full
  restart.

## 2. Agent sets (`/agent-sets` API)

Create a whole team in one call:

```http
POST /api/agent-sets
```

```json
{
  "name": "Front office",
  "description": "Triage, sales and a research subagent",
  "agents": [
    {
      "label": "triage",
      "name": "Triage",
      "modelName": "livekit:ultravox/ultravox-70b",
      "prompt": "You answer the phone, work out what the caller needs...",
      "functions": [
        {
          "name": "transfer_to_sales",
          "implementation": "builtin",
          "platform": "transfer_agent",
          "description": "Hand over to sales",
          "input_schema": {
            "type": "object",
            "properties": {
              "agent": { "type": "string", "source": "static", "from": "label:sales" },
              "includeHistory": { "type": "boolean", "source": "static", "from": true }
            }
          }
        },
        {
          "name": "ask_researcher",
          "implementation": "builtin",
          "platform": "subagent",
          "description": "Ask the research agent to look something up",
          "input_schema": {
            "type": "object",
            "properties": {
              "agent": { "type": "string", "source": "static", "from": "label:researcher" },
              "question": { "type": "string", "required": true, "description": "What to research" }
            }
          }
        }
      ]
    },
    { "label": "sales", "modelName": "livekit:ultravox/ultravox-70b", "prompt": "You are the sales agent..." },
    {
      "label": "researcher",
      "type": "text",
      "modelName": "text:openai/gpt-4o",
      "prompt": "You answer product questions concisely...",
      "functions": [
        {
          "name": "deliver_result",
          "implementation": "builtin",
          "platform": "result",
          "description": "Deliver your answer",
          "input_schema": {
            "type": "object",
            "properties": {
              "answer": { "type": "string", "required": true, "description": "The answer" }
            }
          }
        }
      ]
    }
  ]
}
```

Semantics:

* Every member needs a `label` (unique within the set,
  `^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`). Members are otherwise ordinary agents —
  they appear in `GET /agents`, can be activated with listeners, etc.
* `label:<label>` references in `transfer_agent`/`subagent` `agent` parameters
  are **fixed up to the real agent UUIDs** when the set is created or updated.
  The original label is kept alongside the resolved id as `fromLabel`, so a
  document read back with `GET /agent-sets/{id}` can be edited and `PUT` back
  without re-writing ids — labelled references are always re-resolved against
  the current membership.
* The whole operation is transactional: a bad reference (unknown label,
  cross-tenant UUID, wrong target type) fails the entire request and leaves
  nothing behind.
* `PUT /agent-sets/{id}` reconciles by label: existing labels are updated in
  place (keeping their agent ids — live listeners stay attached), new labels
  are created, absent labels are deleted.
* A member's stored functions that reference a **write-only key entry** (their
  `key` property — platform-wired tools such as calendar booking, injected onto
  the rows by an attach panel rather than authored in the document) are
  **preserved on update even when the incoming member's `functions` omits
  them**. Key values never round-trip through `GET`, so no document-driven
  editor can faithfully re-author a keyed function; a stale working copy must
  therefore never strip one by omission. An incoming function of the same name
  still replaces the stored one, and listing a name in the member's
  `removeFunctions` array deletes it explicitly (`removeFunctions` also works
  without resending `functions` at all — a remove-only patch).
  The exception is a GPT-Live voice member whose in-set `delegate` target
  declares the same name: the voice member's copy is dropped, so a document
  can move a keyed function to the delegate ([gpt-live.md](gpt-live.md#tools)).
* `DELETE /agent-sets/{id}` removes the set and all member agents.

Endpoints: `POST /agent-sets`, `GET /agent-sets`, `GET /agent-sets/{id}`,
`PUT /agent-sets/{id}`, `DELETE /agent-sets/{id}`.

Cross-reference rules: `transfer_agent` must target an `interactive-audio`
agent; `subagent` must target a `text` agent; static UUID targets are checked
for existence and tenancy at create/update time (this applies to plain
`POST /agents` too).

The same rule holds from the other side. A write that changes an agent's
`type` answers 400, and writes nothing, while something refers to the agent in
a way that needs the type it has. A `transfer_agent` function, a hand-back
`bridgedTransferToAgent` agent (on an agent or as a listener's override) and a
listener on the agent itself need `interactive-audio`. A `subagent` or
`delegate` function and a hand-back `summaryAgent` need `text`. The message
names each referring agent by its name (by its id only when it has none), and
each listener by the number or registration it answers. A listener with
neither is named as a browser listener, or one whose number was released, with
the time it was made. Change or remove those references first. It applies to `PUT /agents/{id}` and to every set write,
including the set builder's saves. A set write is judged on the set as it will
be after the write: members it leaves alone and agents outside the set count,
and a write that changes a member's type and drops the references to it in
the same document is taken. Only agents and listeners the caller can read are
counted and named. A change that keeps the type, or one with nothing referring
to the agent, is taken. A delete is not checked. Two writes sent at the same
instant, one adding a reference and one changing the target's type, can each
pass its own check, and both are taken.

### Versions: writes from more than one place

A set can be written from more than one place at once: two browser tabs, a
page and the set builder, or an editor and a script. Each write replaces whole
fields. Without a check, the last write wins and does not know what it
replaced.

Every agent and every set has a `version`:

* An agent's version goes up when a write changes what the agent stores. A
  write that changes nothing, or changes only `keys`, leaves it as it is.
* A set's version goes up once for each write that changes its name, its
  description, its members or any member.
* `GET /agent-sets`, `GET /agent-sets/{id}`, `GET /agents/{id}` and the
  answers to writes return them.

A write names the version it started from as `baseVersion`:

| Write | `baseVersion` in | Compared with |
|---|---|---|
| `PUT /agents/{id}` | the body | the agent's version |
| `PUT /agent-sets/{id}` | the body | the set's version |
| `DELETE /agents/{id}` | the query | the agent's version |
| `DELETE /agent-sets/{id}` | the query | the set's version |

A base is a whole number in plain digits. A delete takes it in the query
string only: a delete whose body carries `baseVersion` answers 400. `POST
/agents`, `POST /agent-sets`, `POST /agent-sets/from-agent` and `PUT
/agents/{id}/keys` take no base.

When the agent or set has changed since, the write answers 409 and nothing is
written:

```json
{
  "code": "version_conflict",
  "message": "The agent changed after you read it. Read it again and retry.",
  "baseVersion": 3,
  "currentVersion": 4,
  "changed": [{ "agentId": "7c9e6679-7425-40de-944b-e07fc1f90ae7", "label": "billing" }]
}
```

Read it again, make the change on what is there now, and send it with the new
version. For a set, `changed` is left out: a set's version does not say which
members moved.

* Writes to different members, each sent with that member's own version by
  `PUT /agents/{id}`, do not refuse each other.
* Two writes to the same member from the same read: the second is refused,
  even when the two change different fields. A prompt often names the member's
  functions, so a change to one is checked against the other.
* Of two writes sent at once with the same version, one is taken and one is
  refused.

A write checks the agents it will save before it locks anything, because a
voice check can wait for a vendor's voice list. If a field those checks read
changes between the checks and the write, it starts again. Those fields are an
agent's model, type, options, functions, prompt metadata and MCP servers, and
which set it is in under which label. A change to a prompt, a name or a
description does not make another write start again. A write that loses the
race three times answers 409 `write_conflict`, writes nothing, and can be sent
again.

A write with no `baseVersion` is applied over whatever is there, as before.
For each such write to a set or one of its members, the server logs an info
line, `agent set written with no baseVersion`, with the set, the agent, the
operation and the caller's user and organisation.

Versions need the schema 84 upgrade (`tools/agent-admin.js upgrade-db`, see
[upgrading](self-hosting/upgrading.md)). Until then reads carry no `version`,
writes raise nothing, and a write that sends `baseVersion` answers 503
`versions_not_ready`. A caller that meets that answer can send the write again
with no base.

Restart every API process straight after `upgrade-db`. A process that started
before the upgrade does not know about the versions: it keeps taking writes,
raises nothing, and answers 503 to a write that sends a base, until it
restarts. Versions read before every process has restarted may miss changes
made through a process that had not.

#### The set builder

The set builder checks its own saves the same way. The model never sees a
version: its chat session keeps them.

* The session starts from the versions in the `set` the chat is opened with
  (`POST /agents/{agentId}/chat`). Pass the set as `GET /agent-sets/{id}`
  returns it. A session opened with a set that has no versions saves
  unchecked, as before.
* `patch_agent_set` checks only the members it changes or removes. A member it
  adds must not exist yet. `update_agent_set` checks the set's version.
* After its own save, the session takes the new versions of the members it
  wrote. It takes the set's new version only when no other write came between.
  After `create_agent_set` or `update_agent_set` it takes them all.
* A refused save writes nothing. The model is given the team as it is now and
  asked to make its change again on top of it, and the session sends a `set`
  frame with that team.
* A second refusal in one turn, or a refusal when no client is attached,
  stops saving for the rest of the turn. No client is attached when the page
  has closed the chat, and also while a dropped connection is within its
  re-attach time (15 minutes, `TEXT_CHAT_REATTACH_GRACE_MS`). The model is
  told to tell the user which changes it could not save, and is not shown the
  team, so the session keeps the versions it had.
* The next turn can save again. Its first save of a member that changed
  meanwhile is refused once, with the team, and the model makes its change on
  that.

## 3. Text subagents (`type: "text"`, `subagent` and `result` builtins)

A new agent type for headless work:

* `Agent.type` is `interactive-audio` (default) or `text`. The type is
  defaulted from the model name, so any agent with a `text:`-prefixed model is
  a text agent.
* Text agents use `text:<provider>/<model>` model names
  (e.g. `text:openai/gpt-4o`, `text:anthropic/claude-3-5-sonnet-20240620`,
  `text:gemini/gemini-1.5-pro`, `text:kimi/...`, `text:xai/...`) — the same provider
  implementations as the Jambonz pipeline, with no audio leg. The `decision`-kind
  row `text:typesafe/jev-1.13.0` ([typesafe-jev.md](typesafe-jev.md)) is a text
  agent that answers typed questions instead of conversing; it is a valid
  `subagent` target and nothing else.
* They cannot `listen`; they are invoked:
  * by a voice agent through a builtin `subagent` platform function — the
    function's `generated` parameters become the subagent's task input, and
    the function result delivered back to the calling LLM is whatever the
    subagent passed to its `result` function; or
  * directly via `POST /agents/{agentId}/invoke` with
    `{ "input": {...}, "metadata": {...} }` — handy for testing a text agent in
    isolation. The response is `{ result, complete, transcript }`.
* Inside the invocation, the text agent runs a normal tool loop: its own
  `rest`/`stub` functions are dispatched through the shared function handler,
  and it may itself call further `subagent` functions (nesting is depth-limited
  to 3). The loop ends when the agent calls a builtin `result` platform
  function; the `input_schema` of that function is how you specify the shape of
  output you require. An agent with no `result` function returns its first
  plain-text completion as `{ "text": ... }`.
* Server-side execution is bounded: 10 LLM round trips per invocation and a
  wall-clock timeout (`SUBAGENT_TIMEOUT` ms, default 60000).

The voice-side `subagent` dispatch is available in the LiveKit and Pipecat
workers (both via the internal `/agent-db/subagent` API) and anywhere the
shared function handler runs in-process.

## Support matrix

| Capability | livekit | jambonz | pipecat | ultravox | text |
|---|---|---|---|---|---|
| `transfer_agent` (in place, same model) | ✅ ¹ (not GPT-Live or ElevenLabs Agents) | ❌ | ✅ (not Ultravox, GPT-Live, Grok, ElevenLabs Agents or Gemini Live realtime) | ❌ | n/a |
| `transfer_agent` (full restart + child call) | ✅ | ❌ | ✅ (ws SIP gateways + browser WebRTC) | ❌ | n/a |
| `subagent` caller | ✅ | ❌ | ✅ | ❌ | ✅ (nested) |
| `result` / invokable | n/a | n/a | n/a | n/a | ✅ |

¹ LiveKit Ultravox realtime swaps in place only when the tool surface is
unchanged; otherwise it falls through to the full restart.

Validation enforces this: saving an agent with a `transfer_agent`/`subagent`
function on a handler that doesn't support it is rejected with a clear error,
as is a `result` function on a non-text agent.

## Related: human hand-back (`bridgedTransferToAgent`)

Two more multi-agent patterns live on the **options** side rather than the
functions side, and participate in the same `label:` substitution inside a
set document:

* `options.bridgedTransferToAgent` — after a bridged transfer, the *human*
  transfer target keys the caller back to a mapped member agent
  (`"1": "label:followup"`). See
  [call-transfers.md](./call-transfers.md#human-to-agent-transfers-bridgedtransfertoagent).
* `summaryAgent` on a hand-back entry — a `text:` member pre-fired at
  hand-back to summarise the carried transcripts, collected by the takeover
  agent's `transfer_summary` builtin; the same summariser member is equally
  usable as an ordinary `subagent` target with metadata-sourced transcript
  parameters. Worked example: [human-handback-howto.md](./human-handback-howto.md).

## Internal APIs (shared-token, workers only)

* `GET /agent-db/agent?agentId=...&expectedOrganisationId=...` — full agent
  definition fetch for in-call handover (404 on organisation mismatch).
* `POST /agent-db/subagent` — `{ agentId, input, metadata, organisationId,
  callId }` → `{ result, complete }`.

## Schema/database notes

* New `agent_sets` table; `agents` gains `type`, `label`, and `agent_set_id`
  (unique index on `(agent_set_id, label)`); schema version 37.
* Function definitions: new builtin platforms `transfer_agent`, `subagent`,
  `result` (OpenAPI `Functions` schema updated); `fromLabel` annotation on
  fixed-up `agent` parameters.
* `agent_sets.version` and `agents.version` (integer, default 1): schema
  version 84. It waits for `upgrade-db`.
