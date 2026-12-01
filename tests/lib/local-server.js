// Serve an express app on one server bound to 127.0.0.1 and give that server to supertest.
// Given an app, supertest opens a server on every address for each request. A program
// that then opens the same port on 127.0.0.1, where supertest sends, takes the request.

/** Serves `app` on 127.0.0.1 on a free port and resolves to the listening server. */
export async function serveLocal(app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  return server;
}

/** Closes `server` and any connection still open on it. */
export function closeServer(server) {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

/** For servers made per test: `serve` them, then call `closeAll` in `afterEach`. */
export function serverList() {
  const servers = [];
  return {
    async serve(app) {
      const server = await serveLocal(app);
      servers.push(server);
      return server;
    },
    closeAll: () => Promise.all(servers.splice(0).map(closeServer)),
  };
}
