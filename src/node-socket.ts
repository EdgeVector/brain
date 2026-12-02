// The node socket, as the SDK finds it.
//
// Brain never builds a socket or home path. The SDK picks the socket from
// LASTDB_SOCKET_PATH (the launcher sets it to the app socket), then
// FOLDDB_SOCKET_PATH, then the node home (LASTDB_HOME, else the default home).
// This module is the one place brain asks the SDK for that socket.
//
// The SDK has no function that returns the path alone. `connect` with the
// version check off opens no connection and answers with the client whose
// `target` names where it points (`unix:<path>`). Brain's own request code
// (src/client.ts) needs that path to send a request with its deadline, its
// slow-call accounting and its error mapping.
import { connect, TransportError } from "@lastdb/app-sdk";

/** The SDK found no socket for a node. The message is the SDK's own. */
export class NodeSocketMissingError extends TransportError {
  constructor(message: string) {
    super(message, "connect");
    this.name = "NodeSocketMissingError";
  }
}

const UNIX_TARGET_PREFIX = "unix:";

/**
 * The path of the socket the SDK finds right now.
 * Throws NodeSocketMissingError when no socket exists there.
 */
export async function discoverSocketPath(): Promise<string> {
  let target: string;
  try {
    target = (await connect({ appId: "brain", requireApiVersion: 0 })).target;
  } catch (err) {
    if (err instanceof TransportError) throw new NodeSocketMissingError(err.message);
    throw err;
  }
  return target.startsWith(UNIX_TARGET_PREFIX) ? target.slice(UNIX_TARGET_PREFIX.length) : target;
}

/** The socket path for a message, or undefined when the SDK finds none. Never throws. */
export async function discoveredSocketPathOrUndefined(): Promise<string | undefined> {
  try {
    return await discoverSocketPath();
  } catch {
    return undefined;
  }
}
