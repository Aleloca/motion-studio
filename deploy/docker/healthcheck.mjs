// Docker health check of the Motion Studio server: `GET /api/server-info` on the server's own port answers 200.
const port = process.env.PORT || '4400';
fetch(`http://127.0.0.1:${port}/api/server-info`, { signal: AbortSignal.timeout(4000) }).then(
  (r) => process.exit(r.status === 200 ? 0 : 1),
  () => process.exit(1),
);
