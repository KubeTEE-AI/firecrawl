import net from 'node:net';

// HOST binds the listener to one address (e.g. 127.0.0.1 behind a TLS
// sidecar); without it Node keeps its all-interfaces default.
export const listen = <T extends net.Server>(
  server: T,
  env: NodeJS.ProcessEnv,
): Promise<T> =>
  new Promise((resolve, reject) => {
    const port = Number(env.PORT ?? 3003);
    server.once('error', reject);
    const ready = () => {
      server.off('error', reject);
      resolve(server);
    };
    if (env.HOST) server.listen(port, env.HOST, ready);
    else server.listen(port, ready);
  });
