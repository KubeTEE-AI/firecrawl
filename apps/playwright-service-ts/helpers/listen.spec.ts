import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net, { AddressInfo } from 'node:net';
import os from 'node:os';
import { listenOptions } from './listen';

const serve = (env: NodeJS.ProcessEnv): Promise<http.Server> =>
  new Promise((resolve, reject) => {
    const server = http.createServer((_req, res) => res.end('ok'));
    server.once('error', reject);
    server.listen(listenOptions(env), () => resolve(server));
  });

const close = (server: net.Server) =>
  new Promise<void>((resolve) => server.close(() => resolve()));

const connects = (host: string, port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = net.connect({ host, port }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
  });

const nonLoopbackAddress = (): string | undefined =>
  Object.values(os.networkInterfaces())
    .flat()
    .find((nic) => nic !== undefined && nic.family === 'IPv4' && !nic.internal)
    ?.address;

test('HOST pins the listener to that address only', async () => {
  const server = await serve({ HOST: '127.0.0.1', PORT: '0' });
  try {
    const { address, port } = server.address() as AddressInfo;
    assert.equal(address, '127.0.0.1');
    assert.equal(await connects('127.0.0.1', port), true);
    const external = nonLoopbackAddress();
    if (external) assert.equal(await connects(external, port), false);
  } finally {
    await close(server);
  }
});

test('without HOST the listener keeps the all-interfaces default', async () => {
  for (const env of [{ PORT: '0' }, { PORT: '0', HOST: '' }]) {
    const server = await serve(env);
    try {
      const { address } = server.address() as AddressInfo;
      assert.ok(address === '::' || address === '0.0.0.0', address);
    } finally {
      await close(server);
    }
  }
});

test('PORT selects the port, and an unset or empty PORT means 3003', () => {
  assert.equal(listenOptions({ PORT: '4567' }).port, 4567);
  assert.equal(listenOptions({}).port, 3003);
  // The Dockerfile sets PORT to an empty string when its build arg is unset.
  assert.equal(listenOptions({ PORT: '' }).port, 3003);
});
