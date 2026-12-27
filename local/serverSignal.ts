import { io } from "socket.io-client";
import { OpenSignal } from "./SyncService";

/**
 * The signal of a DAEX server (decision 0012; daex-backend:
 * src/serviceModules/sync/signal.gateway.ts). The token goes along in the
 * first message, not in the address, where a server's log would keep it.
 */
export const openServerSignal: OpenSignal = (
  { server, token },
  { onNumber, onEnd },
) => {
  const socket = io(`${server}/sync`, {
    auth: { device: token },
    transports: ["websocket"],
    // The next sync opens it again. No second rhythm that costs battery
    reconnection: false,
    forceNew: true,
  });
  let isOver = false;
  const end = (byServer: boolean) => {
    if (isOver) return;
    isOver = true;
    socket.disconnect();
    onEnd(byServer);
  };
  socket.on("changed", (number: unknown) => {
    if (!isOver) onNumber(String(number));
  });
  // E.g. an older server without it: then the rhythm has to do
  socket.on("connect_error", () => end(false));
  socket.on("disconnect", (reason) => end(reason === "io server disconnect"));
  return () => {
    isOver = true;
    socket.disconnect();
  };
};
