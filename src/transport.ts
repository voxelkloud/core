// Neutral transport vocabulary. Every format driver reaches its bytes through
// this, so a caller configures auth, signing, caching and retry ONCE and it
// applies to whichever driver ends up serving the URL.

import { VoxelkloudError } from "./errors.js";

/**
 * The `fetch` shape this package needs.
 *
 * `input` is narrowed to `string` deliberately: the global `fetch` (whose
 * parameter is the wider `RequestInfo | URL`) stays assignable by
 * contravariance, and so does a user hook typed `(input: string, ...)`. We
 * always call it with a string.
 */
export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

/**
 * How this source reaches its remaining files.
 *
 * Carried on {@link PointCloudSource} so Tasks 3 and 4 inherit the caller's
 * auth, signing, caching and retry policy instead of falling back to a bare
 * global `fetch` — the still-open bug tentone/potree-core#54, where
 * metadata.json loads with an auth header and every node request then 401s.
 *
 * Deliberately carries NO `AbortSignal`: a signal scoped to the manifest load
 * must not silently abort later hierarchy/point requests. Every subsequent call
 * takes its own. Headers live inside `requestInit`; there is exactly one static
 * hook and one dynamic hook, not three.
 */
export interface PointCloudTransport {
  readonly fetch: FetchLike;
  /**
   * Merged into every request Tasks 3 and 4 make. They must merge headers via
   * `const h = new Headers(requestInit?.headers); h.set("Range", ...)` so the
   * `Headers`, array and record forms all work, and must always override
   * `signal` with their own per-request signal.
   */
  readonly requestInit: RequestInit | undefined;
}

export interface PointCloudTransportOptions {
  /** Defaults to the global `fetch` (Node >= 20, all modern browsers). */
  readonly fetch?: FetchLike;
  /**
   * Baseline init for every request, now and in Tasks 3/4. Put
   * `headers: { Authorization: ... }` here.
   */
  readonly requestInit?: RequestInit;
  /**
   * Give up on a request that has gone SILENT for this many milliseconds, with
   * a `"network-error"`. Default 30 000; `false` waits for ever.
   *
   * Silence, not duration: every chunk that arrives restarts the clock, so a
   * slow link that is still delivering is never cut. Without this a connection
   * that stalls holds its slot for as long as the browser cares to keep it,
   * minutes in practice, and a hole stays in the picture meanwhile.
   */
  readonly idleTimeoutMs?: number | false;
}

/** The default of {@link PointCloudTransportOptions.idleTimeoutMs}. */
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;

/**
 * How much longer than the idle limit a request may wait for its HEADERS while
 * the same host is delivering bytes to others. A browser opens six connections
 * per HTTP/1.1 host and queues the rest, and a queued request is silent
 * without being stuck.
 */
const QUEUE_FACTOR = 4;

/** When each origin last delivered anything, for telling queued from stuck. */
const lastBytes = new Map<string, number>();

/**
 * Build the transport a driver carries on its source.
 *
 * Every driver goes through here, so the caller's `fetch`, its `requestInit`
 * and the idle limit reach the manifest, the hierarchy and the points alike.
 */
export function createTransport(
  options: PointCloudTransportOptions = {},
): PointCloudTransport {
  const inner: FetchLike =
    options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const idle = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  return {
    fetch: idle === false || !(idle > 0) ? inner : withIdleTimeout(inner, idle),
    requestInit: options.requestInit,
  };
}

function withIdleTimeout(inner: FetchLike, idle: number): FetchLike {
  return async (input, init) => {
    const origin = originOf(input);
    const silence = () =>
      new VoxelkloudError(
        "network-error",
        `${input} sent nothing for ${idle / 1000} s, so the request was dropped.`,
        { url: input },
      );

    // Our own controller, because the caller's signal is not ours to abort.
    const controller = new AbortController();
    const outer = init?.signal ?? undefined;
    const forward = () => controller.abort(outer!.reason);
    if (outer?.aborted === true) forward();
    else outer?.addEventListener("abort", forward, { once: true });
    const release = () => outer?.removeEventListener("abort", forward);

    let res: Response;
    try {
      res = await race(
        inner(input, { ...init, signal: controller.signal }),
        idle,
        (waited) =>
          waited < idle * QUEUE_FACTOR &&
          Date.now() - (lastBytes.get(origin) ?? 0) < idle,
        () => {
          const error = silence();
          controller.abort(error);
          return error;
        },
      );
    } catch (cause) {
      release();
      throw cause;
    }
    lastBytes.set(origin, Date.now());

    // Nothing to watch: an empty response, or a stand-in that is not one.
    if (!(res instanceof Response) || res.body === null) {
      release();
      return res;
    }

    const reader = res.body.getReader();
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(out) {
          try {
            const { done, value } = await race(
              reader.read(),
              idle,
              () => false,
              () => {
                const error = silence();
                controller.abort(error);
                return error;
              },
            );
            if (done) {
              release();
              out.close();
              return;
            }
            lastBytes.set(origin, Date.now());
            out.enqueue(value);
          } catch (cause) {
            release();
            out.error(cause);
          }
        },
        cancel(reason) {
          release();
          return reader.cancel(reason);
        },
      },
      // Pull only when asked, so the clock runs only while somebody is waiting.
      { highWaterMark: 0 },
    );
    const watched = new Response(body, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
    // A constructed Response has no URL, and callers read it after a redirect.
    Object.defineProperty(watched, "url", { value: res.url });
    return watched;
  };
}

/** Settle as `work` does, or reject with `onSilence()` after `idle` ms. */
function race<T>(
  work: Promise<T>,
  idle: number,
  keepWaiting: (waited: number) => boolean,
  onSilence: () => Error,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let waited = 0;
    let timer: ReturnType<typeof setTimeout>;
    const arm = () => {
      timer = setTimeout(() => {
        waited += idle;
        if (keepWaiting(waited)) arm();
        else reject(onSilence());
      }, idle);
    };
    arm();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (cause: unknown) => {
        clearTimeout(timer);
        reject(cause as Error);
      },
    );
  });
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}
