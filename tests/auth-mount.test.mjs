// The /api/auth mount answers a CORS preflight, so a front end on another
// origin can POST to better-auth (lib/auth/mount.js). Uses the same cors
// settings as index.mjs and a stand-in for better-auth's handler.
import express from 'express';
import cors from 'cors';
import request from 'supertest';
import { mountBetterAuth } from '../lib/auth/mount.js';
import { corsOrigins } from '../lib/cors-origins.js';
import { serverList } from './lib/local-server.js';

const servers = serverList();
afterEach(servers.closeAll);

async function app() {
  const server = express();
  server.use(cors({
    origin: corsOrigins({ CORS_ORIGINS: 'https://playground.example.com' }),
    allowedHeaders: ['Cookie', 'Link', 'Content-Type', 'Authorization'],
    exposedHeaders: ['Link', 'set-auth-token'],
    credentials: true,
    preflightContinue: true,
  }));
  const seen = [];
  mountBetterAuth(server, {
    gate: (req, res, next) => next(),
    handler: (req, res) => { seen.push(req.method); res.status(req.method === 'OPTIONS' ? 404 : 200).json({ ok: true }); },
  });
  return { server: await servers.serve(server), seen };
}

test('a preflight from an allowed origin gets 204 with CORS headers, without reaching better-auth', async () => {
  const { server, seen } = await app();
  const res = await request(server)
    .options('/api/auth/sign-in/email')
    .set('Origin', 'https://playground.example.com')
    .set('Access-Control-Request-Method', 'POST')
    .set('Access-Control-Request-Headers', 'content-type,authorization');
  expect(res.status).toBe(204);
  expect(res.headers['access-control-allow-origin']).toBe('https://playground.example.com');
  expect(res.headers['access-control-allow-headers']).toMatch(/Content-Type/);
  expect(seen).toEqual([]);
});

test('a preflight from another origin gets no CORS headers', async () => {
  const { server } = await app();
  const res = await request(server)
    .options('/api/auth/sign-in/email')
    .set('Origin', 'https://evil.example.com')
    .set('Access-Control-Request-Method', 'POST');
  expect(res.headers['access-control-allow-origin']).toBeUndefined();
});

test('other methods still reach better-auth', async () => {
  const { server, seen } = await app();
  const res = await request(server).post('/api/auth/sign-in/email').set('Origin', 'https://playground.example.com').send({});
  expect(res.status).toBe(200);
  expect(seen).toEqual(['POST']);
});
