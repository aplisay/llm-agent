/**
 * Mounts better-auth at /api/auth/*.
 *
 * CORS runs with preflightContinue, so an OPTIONS preflight reaches the route
 * handlers. better-auth's handler answers it 404, and the browser then blocks
 * every cross-origin POST to /api/auth. Answer it here; the cors middleware
 * has already set the headers.
 */
export function mountBetterAuth(server, { gate, handler }) {
  server.options('/api/auth/*', (req, res) => res.sendStatus(204));
  server.all('/api/auth/*', gate, handler);
}

export default mountBetterAuth;
