import {
  CoreError,
  parseSyncAnswer,
  SYNC_VERSION,
  SyncAnswer,
} from "daex-core";
import { NotConnected, SyncState, SyncStore } from "./SyncStore";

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
    method: "POST";
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  },
) => Promise<{ status: number; text(): Promise<string> }>;

export type SyncProblem =
  // No network, or the server doesn't answer
  | "OFFLINE"
  // The device was removed in the browser: connect again
  | "REMOVED"
  // App and server don't understand each other, one needs an update
  | "OUTDATED"
  | "FAILED";

export type ConnectProblem = SyncProblem | "ADDRESS" | "CODE" | "TOO_OFTEN";

export class SyncFailure extends Error {
  constructor(readonly problem: ConnectProblem) {
    super(problem);
  }
}

export interface SyncStatus extends SyncState {
  running: boolean;
  problem: SyncProblem | null;
}

export interface SyncPorts {
  store: SyncStore;
  fetch: Fetch;
  now?: () => Date;
  /** The interface has to show these tasks anew */
  onAdopted?: (taskIds: string[]) => void;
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

  /** With the code from the settings in the browser. Throws SyncFailure */
  async connect(address: string, code: string, name: string): Promise<void> {
    const server = serverAddress(address);
    const { status, body } = await this.post(`${server}/api/sync/pair`, {
      code: code.trim(),
      name,
    });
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
    await this.ports.store.connect({
      ...{ server, token },
      accountId: account.id,
      email: String(account.email ?? ""),
    });
    this.problem = null;
    await this.syncNow();
  }

  async disconnect(): Promise<void> {
    await this.ports.store.disconnect();
    this.abort?.abort();
    await this.running;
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
      const { status, body } = await this.post(
        `${server}/api/sync`,
        { version: SYNC_VERSION, now: this.now(), cursor, operations },
        token,
      );
      if (status === 401) throw new SyncFailure("REMOVED");
      if (status === 409) throw new SyncFailure("OUTDATED");
      if (status !== 200) throw new SyncFailure("FAILED");
      const answer = readAnswer(body);
      const answered = new Set(answer.results.map(({ opId }) => opId));
      if (!operations.every(({ opId }) => answered.has(opId))) {
        throw new SyncFailure("FAILED");
      }
      const changed = await store.adopt(token, answer);
      if (changed.length && !this.stopped) onAdopted?.(changed);
      if (!answer.more && !batch.more) return true;
    }
    throw new SyncFailure("FAILED");
  }

  private async post(url: string, message: object, token?: string) {
    const abort = new AbortController();
    this.abort = abort;
    const timeout = setTimeout(() => abort.abort(), TIMEOUT_MS);
    try {
      const response = await this.ports.fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token && { Authorization: `Bearer ${token}` }),
        },
        body: JSON.stringify(message),
        signal: abort.signal,
      });
      const text = await response.text();
      let body: unknown = null;
      try {
        body = JSON.parse(text);
      } catch {
        // Not from DAEX, e.g. a proxy's error page
      }
      return { status: response.status, body };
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
