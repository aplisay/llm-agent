// Writes log lines through lib/logger.js in a SEPARATE process, for tests/error-answers.test.mjs.
//
// NODE_ENV picks the format, as in the server. Each line logs an HTTP client error,
// with made-up values in its request (MADE_UP in the environment), or plain data.
// The client's adapter refuses every request itself, so nothing is sent.
import { IncomingMessage, ServerResponse } from 'http';
import { Socket } from 'net';
import axios, { AxiosError } from 'axios';
import pinoHttp from 'pino-http';
import logger, { serializers } from '../../lib/logger.js';

const client = axios.create({
  baseURL: 'https://api.example.test/v1/',
  headers: { 'X-Example': process.env.MADE_UP },
  adapter: async (config) => {
    throw new AxiosError('Request failed with status code 403', 'ERR_BAD_REQUEST', config, {},
      { status: 403, data: {}, headers: {}, config });
  },
});
const failure = await client.get('/calls?page=2').catch((err) => err);

const middleware = pinoHttp({ logger, serializers });
const req = new IncomingMessage(new Socket());
req.method = 'POST';
req.url = '/api/example';
middleware(req, new ServerResponse(req), () => {});

logger.error({ error: failure }, 'plain logger, error');
logger.error({ e: failure }, 'plain logger, e');
logger.child({ part: 'child' }).error({ error: failure }, 'child logger, error');
req.log.error({ error: failure }, 'request logger, error');
req.log.error({ e: failure }, 'request logger, e');
logger.info({ error: { message: 'Request failed', status: 404 } }, 'plain object under error');
logger.info({ error: 'just text' }, 'string under error');
logger.info({ e: 7 }, 'number under e');

logger.flush?.();
setTimeout(() => process.exit(0), 300);
