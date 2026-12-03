// What provisioning.mjs does with the database at start, in a SEPARATE
// process, for tests/provisioning-db-grants.test.mjs. Prints one JSON line
// and exits 0. Any failure exits non-zero with the error on stderr.
try {
  const { databaseStarted, stopDatabase, Device } = await import('../../lib/database.js');
  await databaseStarted;
  const { phoneProvisioningReady } = await import('../../lib/capabilities.js');
  const { purgeFetchLogs } = await import('../../lib/provisioning/service.js');
  const { name } = await Device.sequelize.query('SELECT current_user AS name', { plain: true });
  const purged = await purgeFetchLogs();
  process.stdout.write(`${JSON.stringify({ user: name, ready: phoneProvisioningReady(), purged })}\n`);
  await Promise.race([
    stopDatabase(),
    new Promise((resolve) => { setTimeout(resolve, 5000).unref?.(); }),
  ]);
  process.exit(0);
}
catch (err) {
  console.error(err?.stack || String(err));
  process.exit(1);
}
