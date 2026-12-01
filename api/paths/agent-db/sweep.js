import { sweepUncostedRows } from '../../../lib/rates.js';

/**
 * POST /api/agent-db/sweep — run the usage-cost reconciliation sweep
 * (lib/rates.js sweepUncostedRows): values finalised rows that are uncosted /
 * no_rate / errored (backfill + retry + re-cost-on-correction). INTERNAL only —
 * /agent-db is gated to the system principal (x-shared-token) by the auth
 * middleware.
 *
 * One call does at most `maxBatches` pages of `limit` rows. The answer says
 * whether the sweep reached the end (`done`). If not, call again with the same
 * body plus the returned `cursor`.
 *
 * `dryRun: true` resolves and reports every row WITHOUT writing a cost or moving
 * a balance. A backfill over historical rows settles real money against real
 * organisations, so it has to be previewable before it is run.
 */
let log;

export default function (logger) {
  log = logger;
  return { POST: runSweep };
}

const badRequest = (res, message) => res.status(400).send({ error: message });

const asDate = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
};

const runSweep = async (req, res) => {
  try {
    const body = req.body || {};
    const limit = Math.min(Math.max(Number(body.limit) || 500, 1), 2000);
    const maxBatches = Math.min(Math.max(Number(body.maxBatches) || 1, 1), 100);
    const dryRun = body.dryRun === true;
    const since = asDate(body.since);
    const until = asDate(body.until);
    if (since === undefined) return badRequest(res, 'since must be a date-time');
    if (until === undefined) return badRequest(res, 'until must be a date-time');
    if (since && until && since >= until) return badRequest(res, 'since must be before until');
    const organisationId = body.organisationId ? String(body.organisationId) : null;
    let cursor = body.cursor === undefined || body.cursor === null || body.cursor === '' ? null : String(body.cursor);
    if (cursor !== null && !/^\d+$/.test(cursor)) return badRequest(res, 'cursor must be the value a previous call returned');

    let scanned = 0;
    let costed = 0;
    let costMicros = 0;
    let finalised = 0;
    let attributed = 0;
    let batches = 0;
    let done = false;
    const byStatus = {};
    for (let i = 0; i < maxBatches; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const r = await sweepUncostedRows({
        limit, dryRun, since, until, organisationId, afterId: cursor, log: req.log || log,
      });
      scanned += r.scanned;
      costed += r.costed;
      costMicros += r.costMicros;
      finalised += r.finalised;
      attributed += r.attributed;
      for (const [k, v] of Object.entries(r.byStatus || {})) byStatus[k] = (byStatus[k] || 0) + v;
      batches += 1;
      cursor = r.lastId;
      if (r.done) {
        done = true;
        break;
      }
    }
    res.send({
      scanned, costed, costMicros, finalised, attributed, batches, byStatus, dryRun,
      done, cursor: done ? null : cursor,
    });
  } catch (err) {
    req.log.error(err, 'rates sweep endpoint failed');
    res.status(500).send({ error: err.message });
  }
};

runSweep.apiDoc = {
  summary: 'Run the usage-cost reconciliation sweep (internal).',
  description: 'Costs finalised usage rows that are uncosted / no_rate / errored, and finalises '
    + 'meters left open by a session that never ended. Internal only (x-shared-token / system principal). '
    + 'Repeat the call, with the same body plus the returned cursor, until done is true.',
  operationId: 'runRatesSweep',
  tags: ['Usage'],
  requestBody: {
    required: false,
    content: {
      'application/json': {
        schema: {
          type: 'object',
          properties: {
            limit: { type: 'integer', default: 500, description: 'Rows per batch (1–2000).' },
            maxBatches: { type: 'integer', default: 1, description: 'Max batches this call (1–100).' },
            dryRun: { type: 'boolean', default: false, description: 'Resolve and report only — no cost written, no balance moved. Use before any backfill that will settle historical usage.' },
            since: { type: 'string', format: 'date-time', description: 'Only rows billed at or after this instant (billed_at, or created_at for a row never costed).' },
            until: { type: 'string', format: 'date-time', description: 'Only rows billed before this instant.' },
            organisationId: { type: 'string', description: 'Only this organisation\'s rows, including rows with no organisation whose user belongs to it.' },
            cursor: { type: 'string', description: 'The cursor a previous call returned. Send it with the same since, until and organisationId.' },
          },
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Sweep result.',
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              scanned: { type: 'integer' },
              costed: { type: 'integer', description: 'Rows that resolved to a matched cost.' },
              costMicros: { type: 'integer', description: 'Total cost of the matched rows, in micros (1e-6 of the currency). In a dry run, what would be written.' },
              finalised: { type: 'integer', description: 'Abandoned session meters finalised so they became costable at all. In a dry run, the number a real run would finalise.' },
              attributed: { type: 'integer', description: 'Rows recovered from a null organisation via their user.' },
              batches: { type: 'integer' },
              byStatus: { type: 'object', description: 'Rows by resulting cost status — what the sweep could and could not value.' },
              dryRun: { type: 'boolean' },
              done: { type: 'boolean', description: 'True when every matching row has been read. If false, call again with cursor.' },
              cursor: { type: 'string', nullable: true, description: 'Send this back to carry on where this call stopped. Null when done.' },
            },
          },
        },
      },
    },
    400: { description: 'Bad request', content: { 'application/json': { schema: { type: 'object', properties: { error: { type: 'string' } } } } } },
    500: { description: 'Internal error', content: { 'application/json': { schema: { type: 'object', properties: { error: { type: 'string' } } } } } },
  },
};
