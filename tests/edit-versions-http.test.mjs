/**
 * `baseVersion` through the request validator: in the body of PUT
 * /agents/{agentId} and PUT /agent-sets/{agentSetId}, and in the query of the
 * two DELETEs.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import express from 'express';
import openapi from 'express-openapi';
import request from 'supertest';
import yaml from 'js-yaml';
import { setupRealDatabase, teardownRealDatabase, Organisation, User, AuthKey } from './setup/database-test-wrapper.js';

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };

describe('baseVersion over HTTP', () => {
  let server, key, saved;

  beforeAll(async () => {
    saved = process.env.BETTER_AUTH_ENABLED;
    process.env.BETTER_AUTH_ENABLED = 'false';
    await setupRealDatabase();
    const org = await Organisation.create({ id: randomUUID(), name: 'Versions over HTTP' });
    const user = await User.create({
      id: randomUUID(), name: 'http', email: `http-${randomUUID()}@example.com`, emailVerified: true, phone: '',
      phoneVerified: false, picture: '', status: 'active', role: 'owner', organisationId: org.id,
    });
    key = `test-versions-${randomUUID()}`;
    await AuthKey.create({ key, userId: user.id, expires: new Date('2099-01-01T00:00:00Z') });

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.log = log; next(); });
    const { default: initAuth } = await import('../middleware/auth.js');
    initAuth(app, log);
    // One at a time: express-openapi's own import of them all at once fails under jest.
    for (const file of ['../api/paths/agent-sets.js', '../api/paths/agent-sets/{agentSetId}.js', '../api/paths/agents/{agentId}.js']) {
      await import(file);
    }
    await openapi.initialize({
      app,
      apiDoc: yaml.load(fs.readFileSync('./api/api-doc.yaml', 'utf8')),
      dependencies: { logger: log, voices: {}, wsServer: {} },
      paths: './api/paths',
      routesGlob: '{agent-sets.js,agent-sets/*.js,agents/*.js}',
      promiseMode: true,
      errorMiddleware: (err, req, res, next) => res.status(err.status || 500).json(err),
    });
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
  }, 60000);

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    if (saved === undefined) delete process.env.BETTER_AUTH_ENABLED;
    else process.env.BETTER_AUTH_ENABLED = saved;
    await teardownRealDatabase();
  }, 60000);

  const api = (method, path) => request(server)[method](`/api${path}`).set('authorization', `Bearer ${key}`);
  const member = (prompt) => ({ label: 'a', modelName: 'text:openai/gpt-4o', type: 'text', prompt });

  test('a base in the body or the query is checked; one that is not a whole number is refused before the route', async () => {
    const created = await api('post', '/agent-sets').send({ name: 'HTTP', agents: [member('one')] });
    expect(created.status).toBe(200);
    const set = created.body;
    const agentId = set.agents[0].id;

    expect((await api('put', `/agents/${agentId}`).send({ prompt: 'two', baseVersion: 'one' })).status).toBe(400);
    const taken = await api('put', `/agents/${agentId}`).send({ prompt: 'two', baseVersion: 1 });
    expect([taken.status, taken.body.version]).toEqual([200, 2]);
    const stale = await api('put', `/agents/${agentId}`).send({ prompt: 'three', baseVersion: 1 });
    expect([stale.status, stale.body.code]).toEqual([409, 'version_conflict']);

    const staleSet = await api('put', `/agent-sets/${set.id}`).send({ agents: [member('four')], baseVersion: 1 });
    expect([staleSet.status, staleSet.body.code, staleSet.body.currentVersion]).toEqual([409, 'version_conflict', 2]);

    expect((await api('delete', `/agents/${agentId}`).send({ baseVersion: 1 })).status).toBe(400);
    expect((await api('delete', `/agent-sets/${set.id}`).send({ baseVersion: 2 })).status).toBe(400);
    expect((await api('delete', `/agents/${agentId}?baseVersion=x`)).status).toBe(400);
    for (const bad of ['1.7', '01', '1e0', '%201', '0', '-1', '2.0']) {
      expect([bad, (await api('delete', `/agents/${agentId}?baseVersion=${bad}`)).status]).toEqual([bad, 400]);
      expect([bad, (await api('delete', `/agent-sets/${set.id}?baseVersion=${bad}`)).status]).toEqual([bad, 400]);
    }
    expect((await api('delete', `/agents/${agentId}?baseVersion=1`)).status).toBe(409);
    expect((await api('delete', `/agent-sets/${set.id}?baseVersion=1`)).status).toBe(409);
    expect((await api('delete', `/agent-sets/${set.id}?baseVersion=2`)).status).toBe(200);
  });
});
