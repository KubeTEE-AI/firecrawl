import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net, { AddressInfo } from 'node:net';
import os from 'node:os';
import { listen } from './listen';

const serve = async (env: NodeJS.ProcessEnv): Promise<http.Server> =>
  listen(http.createServer((_req, res) => res.end('ok')), env);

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
  const server = await serve({ PORT: '0' });
  try {
    const { address } = server.address() as AddressInfo;
    assert.ok(address === '::' || address === '0.0.0.0', address);
  } finally {
    await close(server);
  }
});

test('PORT selects the port', async () => {
  const probe = await serve({ HOST: '127.0.0.1', PORT: '0' });
  const free = (probe.address() as AddressInfo).port;
  await close(probe);
  const server = await serve({ HOST: '127.0.0.1', PORT: String(free) });
  try {
    assert.equal((server.address() as AddressInfo).port, free);
  } finally {
    await close(server);
  }
});
