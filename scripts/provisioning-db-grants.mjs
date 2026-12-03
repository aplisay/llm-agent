/**
 * The database rights of the desk phone provisioning service's own user.
 *
 * The service (provisioning.mjs) uses far less of the database than the API
 * server. This script gives one existing user the rights in RIGHTS below and
 * nothing else, and checks that a user holds exactly those.
 *
 *   node scripts/provisioning-db-grants.mjs --list
 *   node scripts/provisioning-db-grants.mjs -p <env file> --role=<user>           # print the statements, change nothing
 *   node scripts/provisioning-db-grants.mjs -p <env file> --role=<user> --apply
 *   node scripts/provisioning-db-grants.mjs -p <env file> --role=<user> --check
 *
 * The env file is that of the user who owns the tables: the API server's.
 * --schema=<name> names another schema than `public`.
 *
 * The script does not make the user and never sees its password. Make it
 * first, in psql: CREATE ROLE <user> LOGIN PASSWORD '<password>';
 *
 * --apply takes every table and sequence right in the schema away from the
 * user, then grants the list, in one transaction. So it can be run again, and
 * a right that has left the list leaves the user. It ends with the check.
 * --check prints each difference between what the user holds and the list,
 * and exits 1 when there is one. It counts rights the user has through
 * PUBLIC or through another role too.
 *
 * Self-contained: it talks to Postgres directly and does not load
 * lib/database.js, so it changes no schema.
 */
import { pathToFileURL } from 'node:url';

/**
 * Every right the service needs, and the reason. `update` is a list of
 * columns: the service changes those and no others.
 *
 * SELECT is on whole tables. Sequelize reads every column of a model unless
 * told otherwise, and reads a row back after an insert or an update.
 */
export const RIGHTS = [
  {
    table: 'devices',
    select: true,
    update: [
      'reported_model', 'provisioning_state', 'failure', 'token_used_at', 'certificate_fingerprint',
      'certificate_serial', 'certificate_issuer', 'config_version', 'fetched_version', 'last_fetch_at',
      'certificate_checked_at', 'firmware', 'updated_at',
    ],
    why: 'Finds the phone a settings address names and locks its row. Records the fetch, the model the phone reports, its certificate, and a refusal.',
  },
  {
    table: 'device_fetch_logs',
    select: true,
    insert: true,
    delete: true,
    why: 'Writes one row for a request, and deletes rows past their keep time.',
  },
  {
    table: 'phones',
    select: true,
    // A row lock (SELECT ... FOR UPDATE) needs the right to update one column. No phone is changed.
    update: ['updated_at'],
    why: 'Reads the phone of a device, and locks its row while its lines are worked out again.',
  },
  {
    table: 'lines',
    select: true,
    insert: true,
    update: ['position', 'covers', 'updated_at'],
    delete: true,
    why: 'Reads the lines of a phone for its file. When a phone reports another model than the one typed, adds, moves and removes lines.',
  },
  {
    table: 'phone_registrations',
    select: true,
    insert: true,
    delete: true,
    why: 'Reads the SIP account of each line. Makes the account of a new line and removes the account of a removed one.',
  },
  {
    table: 'phone_changes',
    select: true,
    insert: true,
    why: 'Records why the lines of a phone changed.',
  },
  ...[
    'organisations', 'directory_entries', 'extensions', 'extension_members', 'phone_people', 'phone_rules',
    'phone_numbers', 'instances',
  ].map((table) => ({
    table,
    select: true,
    why: 'Read to work out which lines a phone carries, and their labels (lib/pbx/store.js).',
  })),
  { sequence: 'line_number_seq', usage: true, why: 'A new line takes its number from it.' },
];

const TABLES = RIGHTS.filter((right) => right.table);
const SEQUENCES = RIGHTS.filter((right) => right.sequence);

export const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;

/** The rights of one entry as words, for --list and for messages. */
export function describe(right) {
  if (right.sequence) return 'USAGE';
  return [
    right.select && 'SELECT',
    right.insert && 'INSERT',
    right.update && `UPDATE (${right.update.join(', ')})`,
    right.delete && 'DELETE',
  ].filter(Boolean).join(', ');
}

/** The statements --apply runs, in order. */
export function grantStatements({ role, schema = 'public', database }) {
  const to = quoteIdent(role);
  const inSchema = quoteIdent(schema);
  const statements = [
    `REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA ${inSchema} FROM ${to}`,
    `REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA ${inSchema} FROM ${to}`,
    `GRANT CONNECT ON DATABASE ${quoteIdent(database)} TO ${to}`,
    `GRANT USAGE ON SCHEMA ${inSchema} TO ${to}`,
  ];
  for (const right of TABLES) {
    const on = `${inSchema}.${quoteIdent(right.table)}`;
    const whole = [right.select && 'SELECT', right.insert && 'INSERT', right.delete && 'DELETE'].filter(Boolean);
    statements.push(`GRANT ${whole.join(', ')} ON ${on} TO ${to}`);
    if (right.update) statements.push(`GRANT UPDATE (${right.update.map(quoteIdent).join(', ')}) ON ${on} TO ${to}`);
  }
  for (const right of SEQUENCES) {
    statements.push(`GRANT USAGE ON SEQUENCE ${inSchema}.${quoteIdent(right.sequence)} TO ${to}`);
  }
  return statements;
}

const COLUMN_RIGHTS = ['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'];
const TABLE_RIGHTS = ['DELETE', 'TRUNCATE', 'TRIGGER'];
const SEQUENCE_RIGHTS = ['USAGE', 'SELECT', 'UPDATE'];

function wanted(right, privilege, column) {
  if (!right) return false;
  if (privilege === 'SELECT') return Boolean(right.select);
  if (privilege === 'INSERT') return Boolean(right.insert);
  if (privilege === 'UPDATE') return Boolean(right.update?.includes(column));
  if (privilege === 'DELETE') return Boolean(right.delete);
  return false;
}

/**
 * Compare what a user holds with RIGHTS.
 * @param {import('pg').Client} client  a connection that can read the catalogue
 * @returns {Promise<string[]>} one sentence for each difference; empty when the user holds exactly the list
 */
export async function checkRights(client, { role, schema = 'public' }) {
  const found = [];
  const { rows: [user] } = await client.query(
    `SELECT oid, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
       FROM pg_roles WHERE rolname = $1`,
    [role],
  );
  if (!user) return [`there is no user ${role}`];
  if (!user.rolcanlogin) found.push('the user cannot log in');
  for (const [attribute, name] of [
    ['rolsuper', 'SUPERUSER'], ['rolcreatedb', 'CREATEDB'], ['rolcreaterole', 'CREATEROLE'],
    ['rolreplication', 'REPLICATION'], ['rolbypassrls', 'BYPASSRLS'],
  ]) {
    if (user[attribute]) found.push(`more than the list: the user is ${name}`);
  }
  const { rows: groups } = await client.query(
    'SELECT pg_get_userbyid(roleid) AS name FROM pg_auth_members WHERE member = $1 ORDER BY 1',
    [user.oid],
  );
  for (const group of groups) found.push(`more than the list: the user is a member of ${group.name}`);

  const { rows: [reach] } = await client.query(
    `SELECT has_database_privilege($1, current_database(), 'CONNECT') AS connect,
            has_database_privilege($1, current_database(), 'CREATE') AS create_in_database,
            has_schema_privilege($1, $2, 'USAGE') AS usage,
            has_schema_privilege($1, $2, 'CREATE') AS create_in_schema`,
    [role, schema],
  );
  if (!reach.connect) found.push('less than the list: CONNECT on the database');
  if (!reach.usage) found.push(`less than the list: USAGE on schema ${schema}`);
  if (reach.create_in_database) found.push('more than the list: CREATE on the database');
  if (reach.create_in_schema) found.push(`more than the list: CREATE on schema ${schema}`);

  const { rows: tables } = await client.query(
    `SELECT c.oid, c.relname AS name, c.relowner = $1::oid AS owned,
            ${TABLE_RIGHTS.map((p) => `has_table_privilege($2, c.oid, '${p}') AS "${p}"`).join(', ')}
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $3 AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      ORDER BY c.relname`,
    [user.oid, role, schema],
  );
  const { rows: columns } = await client.query(
    `SELECT c.relname AS "table", a.attname AS "column",
            ${COLUMN_RIGHTS.map((p) => `has_column_privilege($1, c.oid, a.attnum, '${p}') AS "${p}"`).join(', ')}
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      WHERE n.nspname = $2 AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      ORDER BY c.relname, a.attnum`,
    [role, schema],
  );
  const listed = new Map(TABLES.map((right) => [right.table, right]));
  const present = new Set(tables.map((table) => table.name));
  for (const right of TABLES) {
    if (!present.has(right.table)) found.push(`there is no table ${right.table}: the database needs an upgrade (tools/agent-admin.js upgrade-db)`);
  }

  for (const table of tables) {
    const right = listed.get(table.name);
    if (table.owned) found.push(`more than the list: the user owns ${table.name}`);
    for (const privilege of TABLE_RIGHTS) {
      if (table[privilege] && !wanted(right, privilege)) found.push(`more than the list: ${privilege} on ${table.name}`);
      if (!table[privilege] && wanted(right, privilege)) found.push(`less than the list: ${privilege} on ${table.name}`);
    }
    const own = columns.filter((column) => column.table === table.name);
    for (const privilege of COLUMN_RIGHTS) {
      const more = own.filter((column) => column[privilege] && !wanted(right, privilege, column.column));
      const less = own.filter((column) => !column[privilege] && wanted(right, privilege, column.column));
      // The same on every column reads as a right on the table.
      const where = (list) => (list.length === own.length ? table.name : `${table.name} (${list.map((c) => c.column).join(', ')})`);
      if (more.length) found.push(`more than the list: ${privilege} on ${where(more)}`);
      if (less.length) found.push(`less than the list: ${privilege} on ${where(less)}`);
    }
    for (const column of right?.update || []) {
      if (!own.some((c) => c.column === column)) found.push(`there is no column ${table.name}.${column}: the database needs an upgrade (tools/agent-admin.js upgrade-db)`);
    }
  }

  const { rows: sequences } = await client.query(
    `SELECT c.relname AS name, c.relowner = $1::oid AS owned,
            ${SEQUENCE_RIGHTS.map((p) => `has_sequence_privilege($2, c.oid, '${p}') AS "${p}"`).join(', ')}
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $3 AND c.relkind = 'S'
      ORDER BY c.relname`,
    [user.oid, role, schema],
  );
  const listedSequences = new Set(SEQUENCES.map((right) => right.sequence));
  for (const name of listedSequences) {
    if (!sequences.some((sequence) => sequence.name === name)) found.push(`there is no sequence ${name}: the database needs an upgrade (tools/agent-admin.js upgrade-db)`);
  }
  for (const sequence of sequences) {
    if (sequence.owned) found.push(`more than the list: the user owns ${sequence.name}`);
    for (const privilege of SEQUENCE_RIGHTS) {
      const want = privilege === 'USAGE' && listedSequences.has(sequence.name);
      if (sequence[privilege] && !want) found.push(`more than the list: ${privilege} on sequence ${sequence.name}`);
      if (!sequence[privilege] && want) found.push(`less than the list: ${privilege} on sequence ${sequence.name}`);
    }
  }
  return found;
}

/** Give the user the list, and nothing else in the schema. One transaction. */
export async function applyRights(client, { role, schema = 'public' }) {
  const { rows: [{ database }] } = await client.query('SELECT current_database() AS database');
  await client.query('BEGIN');
  try {
    for (const statement of grantStatements({ role, schema, database })) await client.query(statement);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}

function printList() {
  for (const right of RIGHTS) {
    console.log(`${right.table || `${right.sequence} (sequence)`}\n    ${describe(right)}\n    ${right.why}`);
  }
}

async function main(argv) {
  const flag = (name) => argv.includes(`--${name}`);
  const value = (name) => argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  if (flag('list')) {
    printList();
    return 0;
  }
  const role = value('role');
  const schema = value('schema') || 'public';
  if (!role) {
    console.error('Give --role=<user>: the database user of the provisioning service. --list prints the rights.');
    return 2;
  }
  if (flag('apply') && flag('check')) {
    console.error('Give --apply or --check, not both. --apply ends with the check.');
    return 2;
  }

  const { loadEnv } = await import('./env.mjs');
  loadEnv();
  const { POSTGRES_HOST, POSTGRES_PORT, POSTGRES_DB, POSTGRES_USER, POSTGRES_PASSWORD } = process.env;

  if (!flag('apply') && !flag('check')) {
    console.log(`-- Nothing is changed. --apply runs these as ${POSTGRES_USER || '(POSTGRES_USER is not set)'}, in one transaction.`);
    for (const statement of grantStatements({ role, schema, database: POSTGRES_DB || '<POSTGRES_DB>' })) console.log(`${statement};`);
    return 0;
  }
  if (role === POSTGRES_USER) {
    console.error(`${role} is the user of the env file. Give the env file of the user that owns the tables, and --role the service's own user.`);
    return 2;
  }

  const { default: pg } = await import('pg');
  const client = new pg.Client({
    host: POSTGRES_HOST,
    port: Number(POSTGRES_PORT) || 5432,
    database: POSTGRES_DB,
    user: POSTGRES_USER,
    password: POSTGRES_PASSWORD,
    ssl: process.env.POSTGRES_CA
      ? {
        ca: process.env.POSTGRES_CA,
        key: process.env.POSTGRES_KEY,
        cert: process.env.POSTGRES_CERT,
        servername: process.env.POSTGRES_RO_SERVER_NAME,
      }
      : undefined,
  });
  await client.connect();
  try {
    const { rows } = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
    if (!rows.length) {
      console.error(`There is no user ${role}. Make it first, in psql: CREATE ROLE ${quoteIdent(role)} LOGIN PASSWORD '<password>';`);
      return 1;
    }
    if (flag('apply')) {
      await applyRights(client, { role, schema });
      console.log(`Granted to ${role} on ${POSTGRES_DB} at ${POSTGRES_HOST}.`);
    }
    const differences = await checkRights(client, { role, schema });
    if (!differences.length) {
      console.log(`${role} holds the list and nothing else in schema ${schema}.`);
      return 0;
    }
    console.error(`${role} does not hold exactly the list:`);
    for (const difference of differences) console.error(`  ${difference}`);
    return 1;
  } finally {
    await client.end();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => {
    console.error(err.message);
    process.exit(1);
  });
}
