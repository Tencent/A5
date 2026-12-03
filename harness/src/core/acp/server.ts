// ACP server transport.
//
// The ACP SDK is stream-based; we accept TCP connections on `127.0.0.1:0`
// (OS-assigned port) and wrap each socket in WHATWG Web Streams to feed
// `ndJsonStream()`. Each connection gets its own `AgentSideConnection` and
// `A5Agent` instance.

import * as net from 'node:net';
import { Readable, Writable } from 'node:stream';
import {
  AgentSideConnection,
  ndJsonStream,
} from '@agentclientprotocol/sdk';
import { A5Agent } from './agent.js';
import type { HarnessServices } from '../services.js';
import { prefixedId } from '../../shared/ids.js';
import type { ConnectionRef } from '../run/types.js';

export interface StartAcpServerOptions {
  host: string;
  port: number;
  services: HarnessServices;
}

export interface AcpServerHandle {
  /** Actual bound port (OS-assigned when input port was 0). */
  port: number;
  host: string;
  /** Active connection count (test/debug). */
  connectionCount(): number;
  /** Close only the listening socket; existing connections keep running. */
  stopAccepting(): void;
  /** Destroy existing sockets and await listener closure. */
  closeConnections(): Promise<void>;
  /** Backwards-compatible full close. */
  close(): Promise<void>;
}

export async function startAcpServer(
  opts: StartAcpServerOptions,
): Promise<AcpServerHandle> {
  const server = net.createServer();
  const connections = new Set<net.Socket>();

  server.on('connection', (socket) => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
    wireConnection(
      socket,
      opts.services,
      prefixedId('conn'),
    );
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (e: Error): void => {
      server.off('listening', onListening);
      reject(e);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(opts.port, opts.host);
  });

  const addr = server.address();
  if (addr === null || typeof addr === 'string') {
    throw new Error('ACP server bound to unexpected address type');
  }

  let serverClosePromise: Promise<void> | null = null;
  const stopAccepting = (): void => {
    if (serverClosePromise) return;
    serverClosePromise = new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  };
  const closeConnections = async (): Promise<void> => {
    stopAccepting();
    for (const sock of connections) sock.destroy();
    connections.clear();
    await serverClosePromise;
  };

  return {
    port: addr.port,
    host: opts.host,
    connectionCount: () => connections.size,
    stopAccepting,
    closeConnections,
    close: closeConnections,
  };
}

function wireConnection(
  socket: net.Socket,
  services: HarnessServices,
  connectionId: string,
): void {
  // Node Duplex → WHATWG streams (Node ≥ 22).
  const readable = Readable.toWeb(socket) as ReadableStream<Uint8Array>;
  const writable = Writable.toWeb(socket) as WritableStream<Uint8Array>;
  const stream = ndJsonStream(writable, readable);

  // `AgentSideConnection` constructor takes a factory that builds the Agent
  // handler given the connection (so the agent can call back into the client
  // via `conn.sessionUpdate` / `conn.requestPermission`).
  let agent: A5Agent | null = null;
  const connection = new AgentSideConnection((conn) => {
    const ref: ConnectionRef = {
      connection_id: connectionId,
      connection: conn,
      close: () => socket.destroy(),
      capabilities: {
        a5_run_subscriber: false,
        elicitation_form: false,
      },
    };
    agent = new A5Agent(conn, services, ref);
    return agent;
  }, stream);

  // A5Agent subscribes to daemon-wide emitters. A bare TCP health probe also
  // reaches this factory, so connection teardown must release those listeners
  // or every probe leaves a zombie agent that reacts to future steering.
  const dispose = (): void => {
    agent?.dispose();
    services.runs.detachConnection(connectionId);
  };
  socket.once('close', dispose);
  void connection.closed.then(dispose, dispose);
}
