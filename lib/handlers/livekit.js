const { LIVEKIT_API_KEY, LIVEKIT_API_SECRET, LIVEKIT_URL } = process.env;
import defaultLogger from '../logger.js';
import Handler from './handler.js';
import LiveKitModel from '../models/livekit.js';
import Ultravox from './ultravox.js';
import Xai from '../models/xai.js';
import { xilabsVoiceTree } from '../voices/xilabs.js';
import { v4 as uuidv4 } from 'uuid';
import { Call } from '../database.js';
import { AgentConcurrencyLimitExceededError } from '../concurrency/agent-concurrency-limits.js';
import { sealedCallMetadata } from '../join-metadata.js';

class Livekit extends Handler {
  static name = 'livekit';
  static description = 'Livekit';
  // Allow agent definitions to reference `metadata.toolsCalls.*` during tool execution.
  // This enables server-side safe tool chaining via metadata priming.
  static hasDynamicMetadata = true;
  static hasWebRTC = true;
  static hasTelephony = true;
  static hasTransfer = true;
  static hasAgentTransfer = true;
  static hasSubagent = true;
  // Send out-of-band (RFC 4733) DTMF via localParticipant.publishDtmf — SIP calls only.
  static hasDtmf = true;
  // Auxiliary STT (options.stt.aux): a second STT stream on the caller's room track,
  // alongside the AgentSession — see agents/livekit/lib/aux-stt.ts.
  static hasAuxStt = true;
  // Output audit STT (options.tts.output): an in-process tee on the AgentSession's
  // audio output — see agents/livekit/lib/output-stt.ts.
  static hasOutputStt = true;

  static get models() {
    return [LiveKitModel];
  }

  static needKey = { LIVEKIT_API_KEY, LIVEKIT_API_SECRET, LIVEKIT_URL };

  // A getter so each list sees the refreshed Ultravox catalogue, not a copy taken at start.
  static get voices() {
    return Livekit.buildVoices();
  }

  static async buildVoices() {
    let ultravoxVoices = {};
    try {
      ultravoxVoices = await Ultravox.voices;
    } catch (e) {
      defaultLogger.warn({ error: e?.message }, 'failed to load Ultravox voices for LiveKit handler');
    }
    return {
      ...ultravoxVoices,
      // The xAI block (docs/grok.md) is scoped to xai/ rows by
      // lib/model-voices.js; the LiveKit worker gains those rows later.
      ...(await Xai.voices),
      // The ElevenLabs catalogue, keyed by locale, for the ElevenLabs Agents rows
      // (docs/elevenlabs-agents.md); lib/model-voices.js scopes it to them.
      ...(await xilabsVoiceTree(defaultLogger)),
      OpenAI: {
        'any': [
          {
            name: 'alloy',
            description: 'Alloy',
            gender: 'female'
          },
          {
            name: 'ash',
            description: 'Ash',
            gender: 'male'
          },
          {
            name: 'ballad',
            description: 'Ballad',
            gender: 'male'
          },
          {
            name: 'coral',
            description: 'Coral',
            gender: 'female'
          },
          {
            name: 'echo',
            description: 'Echo',
            gender: 'female'
          },

          {
            name: 'fable',
            description: 'Fable - transatlantic',
            gender: 'female'
          },
          {
            name: 'onyx',
            description: 'Onyx',
            gender: 'male'
          },
          {
            name: 'nova',
            description: 'Nova',
            gender: 'female'
          },
          {
            name: 'sage',
            description: 'Sage',
            gender: 'female'
          },
          {
            name: 'shimmer',
            description: 'Shimmer',
            gender: 'female'
          },
          {
            name: 'verse',
            description: 'Verse',
            gender: 'female'
          }
        ]
      }
    };
  }

  static async outbound({ instance, callerId, calledId, metadata, aplisayId, srtp, trunkFlags, registrationEndpointId, b2buaGatewayIp, b2buaGatewayTransport }) {
    const logger = defaultLogger;
    const { id: instanceId } = instance;
    
    logger.debug({ instanceId, callerId, calledId, metadata }, 'originating outbound LiveKit call');
    
    let call;
    try {
      const callId = uuidv4();
      // Create a unique room name for this outbound call
      const roomName = `outbound-${callId}-${Date.now()}`;

      // Reserve any configured agent concurrency slots before dispatching.
      // This allows the originate HTTP caller to receive the concurrency failure immediately.
      call = await Call.create({
        id: callId,
        userId: instance.userId,
        organisationId: instance.organisationId,
        instanceId: instance.id,
        agentId: instance.agentId,
        platform: 'livekit',
        platformCallId: roomName,
        calledId,
        callerId,
        modelName: instance.Agent?.modelName,
        options: {
          outbound: true,
        },
        metadata: {
          ...(metadata || {}),
          aplisayId,
          outbound: true,
        }
      });

      try {
        await call.start({
          instance,
          user: instance.User,
          organisation: instance.Organisation,
        });
      }
      catch (e) {
        // `call.start()` updates `call.status` on concurrency failures.
        throw e;
      }
      
      // Dispatch the agent with outbound metadata
      const { AgentDispatchClient } = await import('livekit-server-sdk');
      const client = new AgentDispatchClient(LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET);
      
      const dispatchResult = await client.createDispatch(roomName, 'realtime', {
        metadata: JSON.stringify({
          callId,
          callerId,
          calledId,
          instanceId,
          aplisayId,
          outbound: true,
          callMetadata: metadata,
          ...(srtp === false ? { srtp: false } : {}),
          // The worker reads the caller-identity options (sendPai etc.) from these.
          ...(trunkFlags ? { trunkFlags } : {}),
          // A number on a registration trunk: the worker dials this B2BUA
          // with the registration header, presenting the number as caller.
          ...(registrationEndpointId && b2buaGatewayIp
            ? { registrationEndpointId, b2buaGatewayIp, b2buaGatewayTransport: b2buaGatewayTransport || 'tcp' }
            : {}),
        })
      });

      logger.debug({ dispatchResult, roomName }, 'LiveKit agent dispatched for outbound call');
      
      return {
        success: true,
        callId,
        roomName,
        dispatchResult
      };
      
    } catch (error) {
      logger.error({ error, instanceId, callerId, calledId }, 'Failed to originate outbound LiveKit call');
      if (error instanceof AgentConcurrencyLimitExceededError) {
        throw error;
      }
      // If dispatch fails after reserving concurrency, release the slot now.
      if (call) {
        await call.end(`Outbound call origination failed: ${error.message}`).catch(() => {});
      }
      throw new Error(`Outbound call origination failed: ${error.message}`);
    }
  }

  async join({ options = {} } = {}) {

    let { logger, instance: {id: instanceId}} = this;
    logger.debug({ instanceId, req: 'none' }, 'creating room');
    try {
      // A new room and identity on every join: LiveKit dispatches the agent only
      // when it creates the room, and drops a participant when another joins
      // with the same identity.
      const callId = uuidv4();
      const roomName = `agent-${instanceId}-${callId}`;
      const participantIdentity = `webrtc-${callId}`;
      const participantToken = await Livekit.createParticipantToken(
        {
          identity: participantIdentity,
          metadata: instanceId
        },
        roomName,
        {
          // The worker reads the instance id from `identity`.
          identity: instanceId,
          callId,
          // The browser can decode its token, so join metadata rides sealed.
          ...sealedCallMetadata(options?.metadata, LIVEKIT_API_SECRET),
        },
      );
      if (LIVEKIT_URL === undefined) {
        throw new Error("LIVEKIT_URL is not defined");
      }

      // Return connection details
      const livekit = {
        serverUrl: LIVEKIT_URL,
        roomName,
        participantToken: participantToken,
        participantName: participantIdentity,
      };
      logger.debug({ livekit, callId }, 'In band call started');
      return { livekit, callId };

    }
    catch (error) {
      logger.error({ err: error, instanceId }, 'In band call start failed');
      throw new Error(`Call setup: ${error.message}`);
    }
  }

  





  static async createParticipantToken(
    userInfo, roomName, dispatchMetadata
  ) {
    const { AccessToken } = await import("livekit-server-sdk");
    const { RoomConfiguration, RoomAgentDispatch } = await import("@livekit/protocol");
    const at = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, userInfo);
    at.ttl = "5m";
    const grant = {
      room: roomName,
      roomJoin: true,
      canPublish: true,
      canPublishData: true,
      canSubscribe: true,
    };
    at.addGrant(grant);
    at.roomConfig = new RoomConfiguration({
      agents: [
        new RoomAgentDispatch({
          agentName: 'realtime',
          metadata: JSON.stringify(dispatchMetadata)
        }),
      ],
    });
    return at.toJwt();
  }

  async destroy() {

    let { callId, logger, agent, instance } = this;
    logger.debug({ callId }, 'Inband call ending');

    try {
      instance && await instance.destroy({ logging: logger.debug });
      agent && await agent.destroy({ logging: logger.debug });
      logger.debug({ agent, instance }, 'Inband call ended');
    }
    catch (error) {
      logger.error({ error }, error.message);
      throw new Error(`Inband call teardown: ${error.message}`);
    }

  }

}


export default Livekit;
