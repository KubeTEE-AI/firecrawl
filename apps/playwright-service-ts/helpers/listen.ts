import type { ListenOptions } from 'node:net';

// HOST binds the listener to one address, for example 127.0.0.1. Without it
// Node keeps its default, all interfaces.
export const listenOptions = (env: NodeJS.ProcessEnv): ListenOptions => ({
  port: Number(env.PORT || 3003),
  host: env.HOST || undefined,
});
