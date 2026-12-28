import {
  CoreError,
  isGone,
  parseSyncAnswer,
  SYNC_VERSION,
  SyncAnswer,
} from "daex-core";
import {
  Adopted,
  Batch,
  Connection,
  Contents,
  NotConnected,
  Preview,
  RejectedChange,
  SyncState,
  SyncStore,
} from "./SyncStore";

/**
 * Talks to the DAEX server while the app is unlocked (decision 0016): sends
 * what was done here, fetches what was done elsewhere. Only this service knows
 * the network; without a connected server it does nothing.
 */

const EVERY_MS = 60_000;
const LONGEST_WAIT_MS = 15 * 60_000;
/** After a change, for the next ones to go along */
const AFTER_CHANGE_MS = 2_000;
const TIMEOUT_MS = 30_000;
/** Far more than anybody has; against a server that never comes to an end */
const MOST_REQUESTS = 2_000;

/** expo's and Node's fetch */
export type Fetch = (
  url: string,
  init: {
    method: "GET" | "POST" | "DELETE";
    headers: Record<string, string>;
    body?: string;
    signal: AbortSignal;
  },
) => Promise<{ status: number; text(): Promise<string> }>;

/**
 * Opens the channel on which the server says that something changed, not what
 * (decision 0012). Returns what closes it.
 */
export type OpenSignal = (
  connection: { server: string; token: string },
  on: {
    /** How far the server is, comparable to the cursor */
    onNumber: (number: string) => void;
    /** It is closed; `byServer`: on purpose, e.g. the device was removed */
    onEnd: (byServer: boolean) => void;
  },
) => () => void;

export type SyncProblem =
  // No network, or the server doesn't answer
  | "OFFLINE"
  // The device was removed in the browser: connect again
  | "REMOVED"
  // App and server don't understand each other, one needs an update
  | "OUTDATED"
  | "FAILED";

export type ConnectProblem =
  | SyncProblem
  | "ADDRESS"
  | "CODE"
  | "TOO_OFTEN"
  // Accounts are created by whoever runs the server
  | "CLOSED";

export class SyncFailure extends Error {
  constructor(readonly problem: ConnectProblem) {
    super(problem);
  }
}

export interface SyncStatus extends SyncState {
  running: boolean;
  problem: SyncProblem | null;
}

export interface Offer extends Preview {
  server: string;
  email: string;
}

export interface SyncPorts {
  store: SyncStore;
  fetch: Fetch;
  /** Without it, changes made elsewhere arrive with the next look */
  openSignal?: OpenSignal;
  now?: () => Date;
  /** The interface has to show this anew */
  onAdopted?: (adopted: Adopted) => void;
}

/** Only HTTPS, and nothing but the host: "daex.example.org" will do */
export function serverAddress(text: string): string {
  const typed = text.trim();
  const match =
    /^(?:https:\/\/)?([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?)\/*$/i.exec(
      typed,
    );
  if (!match) throw new SyncFailure("ADDRESS");
  return `https://${match[1].toLowerCase()}`;
}

export class SyncService {
  private readonly now: () => Date;
  private readonly listeners = new Set<() => void>();
  private running: Promise<void> | null = null;
  private again = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private abort: AbortController | null = null;
  private stopped = false;
  private failures = 0;
  private problem: SyncProblem | null = null;
  // Paired, but not agreed to yet
  private offered: Connection | null = null;
  private attempt = 0;
  // Open for the connection with this token
  private signal: { token: string; close: () => void } | null = null;
  // How far we are, and how far the server says it is
  private cursor: string | null = null;
  private signalled: string | null = null;

  constructor(private readonly ports: SyncPorts) {
    this.now = ports.now ?? (() => new Date());
  }

  /** Called whenever status() may have changed */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async status(): Promise<SyncStatus> {
    return {
      ...(await this.ports.store.state()),
      running: this.running !== null,
      problem: this.problem,
    };
  }

  /**
   * Where to create an account, for the browser. Asks the server first, as not
   * everyone may do so everywhere. Throws SyncFailure.
   */
  async registerPage(address: string): Promise<string> {
    const server = serverAddress(address);
    // Made for the web interface: a script, see serverConfig.controller.ts
    const { status, text } = await this.request(
      "GET",
      `${server}/config.js`,
      null,
    );
    if (status >= 500) throw new SyncFailure("FAILED");
    const config = /__DAEX_SERVER__ = .*"registration":(true|false)/.exec(text);
    if (status !== 200 || !config) throw new SyncFailure("ADDRESS");
    if (config[1] === "false") throw new SyncFailure("CLOSED");
    return `${server}/register`;
  }

  /**
   * First half of connecting, with the code from the settings in the browser:
   * looks what is there and changes nothing here. Then accept() or decline().
   * Throws SyncFailure.
   */
  async prepare(address: string, code: string, name: string): Promise<Offer> {
    const attempt = ++this.attempt;
    await this.withdraw();
    const connection = await this.pair(address, code, name);
    if (attempt !== this.attempt) {
      // Declined in the meantime
      await this.leave(connection);
      throw new SyncFailure("FAILED");
    }
    this.offered = connection;
    try {
      const contents = await this.contentsOf(connection);
      const preview = await this.ports.store.preview(connection, contents);
      const { server, email } = connection;
      return { ...preview, server, email };
    } catch (error) {
      await this.decline();
      throw error;
    }
  }

  async accept(): Promise<void> {
    if (!this.offered) throw new SyncFailure("FAILED");
    const connection = this.offered;
    // From here on it can no longer be declined
    this.offered = null;
    try {
      await this.ports.store.connect(connection);
    } catch (error) {
      await this.leave(connection);
      throw error;
    }
    this.failures = 0;
    this.problem = null;
    await this.syncNow();
  }

  /** The code is used up, but no device stays behind on the server */
  decline(): Promise<void> {
    this.attempt++;
    return this.withdraw();
  }

  private async withdraw(): Promise<void> {
    const connection = this.offered;
    this.offered = null;
    if (connection) await this.leave(connection);
  }

  listRejected(): Promise<RejectedChange[]> {
    return this.ports.store.listRejected();
  }

  async dismissRejected(): Promise<void> {
    await this.ports.store.dismissRejected();
    this.tell();
  }

  private async pair(
    address: string,
    code: string,
    name: string,
  ): Promise<Connection> {
    const server = serverAddress(address);
    const { status, body } = await this.request(
      "POST",
      `${server}/api/sync/pair`,
      { code: code.trim(), name },
    );
    if (status === 404 && isAnswer(body)) throw new SyncFailure("CODE");
    if (status === 400) throw new SyncFailure("CODE");
    if (status === 429) throw new SyncFailure("TOO_OFTEN");
    const { token, account } = (body ?? {}) as {
      token?: unknown;
      account?: { id?: unknown; email?: unknown };
    };
    // Some other website
    if (
      status >= 300 ||
      typeof token !== "string" ||
      typeof account?.id !== "string"
    ) {
      throw new SyncFailure(status === 404 ? "ADDRESS" : "FAILED");
    }
    return {
      ...{ server, token },
      accountId: account.id,
      email: String(account.email ?? ""),
    };
  }

  /** Asks without sending anything */
  private async contentsOf({ server, token }: Connection): Promise<Contents> {
    const tasks: Contents["tasks"] = [];
    let cursor: string | null = null;
    for (let i = 0; i < MOST_REQUESTS; i++) {
      const answer = await this.exchange(server, token, cursor, []);
      tasks.push(
        ...answer.states.map((state) => ({
          id: state.id,
          isGone: isGone(state),
        })),
      );
      if (!answer.more) {
        return {
          tasks,
          areaIds: answer.areas.map(({ id }) => id),
          projectIds: answer.projects.map(({ id }) => id),
        };
      }
      cursor = answer.cursor;
    }
    throw new SyncFailure("FAILED");
  }

  /** If it doesn't work, the device can still be removed in the browser */
  private async leave({ server, token }: { server: string; token: string }) {
    await this.request("DELETE", `${server}/api/sync`, null, token).catch(
      () => {},
    );
  }

  /** What is still to be sent waits for the next connection */
  async disconnect(): Promise<void> {
    const credentials = await this.ports.store.credentials();
    await this.ports.store.disconnect();
    this.closeSignal();
    this.abort?.abort();
    await this.running;
    if (credentials) await this.leave(credentials);
    clearTimeout(this.timer);
    this.failures = 0;
    this.problem = null;
    this.tell();
  }

  /**
   * One at a time; asked for meanwhile, it runs once more. Never fails, see
   * status().
   */
  syncNow(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running) {
      this.again = true;
      return this.running;
    }
    clearTimeout(this.timer);
    this.running = this.run().finally(() => {
      this.running = null;
      this.tell();
    });
    this.tell();
    return this.running;
  }

  /** After a change here */
  syncSoon(): void {
    // It is running (and then runs again), or waits after a failure
    if (this.running) this.again = true;
    else if (!this.failures && !this.problem) this.schedule(AFTER_CHANGE_MS);
  }

  /** For locking: nothing is sent or taken over afterwards */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.closeSignal();
    this.abort?.abort();
    this.listeners.clear();
  }

  private async run(): Promise<void> {
    let isConnected = true;
    do {
      this.again = false;
      try {
        isConnected = await this.exchangeAll();
        this.failures = 0;
        this.problem = null;
        // Told while it was running, and not in the answer yet
        if (this.isBehind()) this.again = true;
        this.signalled = null;
      } catch (error) {
        if (this.stopped) return;
        if (error instanceof NotConnected) {
          // Maybe connected to another one by now
          this.again = true;
          continue;
        }
        this.problem =
          error instanceof SyncFailure
            ? (error.problem as SyncProblem)
            : "FAILED";
        this.failures++;
        this.again = false;
      }
    } while (this.again && !this.stopped);

    // Those need the user, not another try
    const isFinal = this.problem === "REMOVED" || this.problem === "OUTDATED";
    if (!isConnected || isFinal) return;
    const wait = EVERY_MS * 2 ** Math.min(this.failures, 10);
    this.schedule(
      this.failures ? Math.min(wait / 2, LONGEST_WAIT_MS) : EVERY_MS,
    );
  }

  /** False without a connection */
  private async exchangeAll(): Promise<boolean> {
    const { store, onAdopted } = this.ports;
    for (let i = 0; i < MOST_REQUESTS; i++) {
      const batch = await store.nextBatch();
      if (!batch) return false;
      const { server, token, cursor, operations } = batch;
      const answer = await this.exchange(server, token, cursor, operations);
      const answered = new Set(answer.results.map(({ opId }) => opId));
      if (!operations.every(({ opId }) => answered.has(opId))) {
        throw new SyncFailure("FAILED");
      }
      const adopted = await store.adopt(token, answer);
      this.cursor = answer.cursor;
      const isAny =
        adopted.taskIds.length > 0 ||
        adopted.areas ||
        adopted.projects ||
        adopted.planning;
      if (isAny && !this.stopped) onAdopted?.(adopted);
      if (!answer.more && !batch.more) {
        this.listen({ server, token });
        return true;
      }
    }
    throw new SyncFailure("FAILED");
  }

  /** Only after a sync that worked, so it never tries on its own */
  private listen(connection: { server: string; token: string }) {
    const { openSignal } = this.ports;
    const { token } = connection;
    if (!openSignal || this.stopped || this.signal?.token === token) return;
    this.closeSignal();
    const signal = { token, close: () => {} };
    this.signal = signal;
    signal.close = openSignal(connection, {
      onNumber: (number) => {
        if (this.signal !== signal || !/^\d{1,18}$/.test(number)) return;
        this.signalled = number;
        // Otherwise looked at when it is through. And a server that is there
        // but fails is not asked more often because of this
        const mayAsk = !this.problem || this.problem === "OFFLINE";
        if (!this.running && mayAsk && this.isBehind()) this.syncNow();
      },
      onEnd: (byServer) => {
        if (this.signal !== signal) return;
        this.signal = null;
        // The answer says why
        if (byServer) this.syncNow();
      },
    });
  }

  private closeSignal() {
    const { signal } = this;
    this.signal = null;
    this.signalled = null;
    signal?.close();
  }

  /** What we did ourselves is told as well, but is in the cursor already */
  private isBehind(): boolean {
    if (this.signalled === null) return false;
    return BigInt(this.signalled) > BigInt(this.cursor ?? "0");
  }

  private async exchange(
    server: string,
    token: string,
    cursor: string | null,
    operations: Batch["operations"],
  ): Promise<SyncAnswer> {
    const { status, body } = await this.request(
      "POST",
      `${server}/api/sync`,
      { version: SYNC_VERSION, now: this.now(), cursor, operations },
      token,
    );
    if (status === 401) throw new SyncFailure("REMOVED");
    if (status === 409) throw new SyncFailure("OUTDATED");
    if (status !== 200) throw new SyncFailure("FAILED");
    return readAnswer(body);
  }

  private async request(
    method: "GET" | "POST" | "DELETE",
    url: string,
    message: object | null,
    token?: string,
  ) {
    const abort = new AbortController();
    this.abort = abort;
    const timeout = setTimeout(() => abort.abort(), TIMEOUT_MS);
    try {
      const response = await this.ports.fetch(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(token && { Authorization: `Bearer ${token}` }),
        },
        ...(message && { body: JSON.stringify(message) }),
        signal: abort.signal,
      });
      const text = await response.text();
      let body: unknown = null;
      try {
        body = JSON.parse(text);
      } catch {
        // Not from DAEX, e.g. a proxy's error page
      }
      return { status: response.status, body, text };
    } catch {
      throw new SyncFailure("OFFLINE");
    } finally {
      clearTimeout(timeout);
    }
  }

  private schedule(ms: number) {
    clearTimeout(this.timer);
    if (!this.stopped) this.timer = setTimeout(() => this.syncNow(), ms);
  }

  private tell() {
    this.listeners.forEach((listener) => listener());
  }
}

const isAnswer = (body: unknown) =>
  typeof body === "object" && body !== null && "message" in body;

function readAnswer(body: unknown): SyncAnswer {
  try {
    return parseSyncAnswer(body);
  } catch (error) {
    const isVersion = error instanceof CoreError && error.code === "CONFLICT";
    throw new SyncFailure(isVersion ? "OUTDATED" : "FAILED");
  }
}
