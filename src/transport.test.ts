import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTransport } from "./transport.js";
import type { FetchLike } from "./transport.js";

const URL_A = "https://a.test/cloud.bin";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** A server that sends one byte per entry, after waiting that many ms. */
function drip(waits: readonly number[], headersAfter = 0) {
  const seen: { signal?: AbortSignal | null } = {};
  const fetch: FetchLike = async (_url, init) => {
    seen.signal = init?.signal;
    if (headersAfter > 0) await new Promise((r) => setTimeout(r, headersAfter));
    let i = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(c) {
          if (i === waits.length) return c.close();
          await new Promise((r) => setTimeout(r, waits[i]));
          c.enqueue(new Uint8Array([i++]));
        },
      }),
      { status: 206, headers: { "content-range": "bytes 0-2/9" } },
    );
  };
  return { fetch, seen };
}

async function outcome(work: Promise<unknown>) {
  const settled = work.then(
    (value) => ({ value }),
    (error: Error & { code?: string }) => ({ error }),
  );
  await vi.runAllTimersAsync();
  return (await settled) as { value?: ArrayBuffer; error?: Error & { code?: string } };
}

describe("the idle limit", () => {
  it("drops a body that goes silent, and tells the server side", async () => {
    const { fetch, seen } = drip([10, 100_000]);
    const t = createTransport({ fetch, idleTimeoutMs: 1000 });
    const { error } = await outcome(t.fetch(URL_A).then((r) => r.arrayBuffer()));
    expect(error?.code).toBe("network-error");
    // Not an AbortError: the renderer retries a failure and forgets an abort.
    expect(error?.name).toBe("VoxelkloudError");
    expect(seen.signal?.aborted).toBe(true);
  });

  it("never cuts a slow body that is still arriving", async () => {
    const { fetch } = drip([900, 900, 900, 900]);
    const t = createTransport({ fetch, idleTimeoutMs: 1000 });
    const { value } = await outcome(t.fetch(URL_A).then((r) => r.arrayBuffer()));
    expect([...new Uint8Array(value!)]).toEqual([0, 1, 2, 3]);
  });

  it("drops a request whose headers never come", async () => {
    const { fetch } = drip([1], 1e9);
    const t = createTransport({ fetch, idleTimeoutMs: 1000 });
    const { error } = await outcome(t.fetch("https://dead.test/x"));
    expect(error?.code).toBe("network-error");
  });

  it("lets a queued request wait while its host is delivering to others", async () => {
    const busy = createTransport({ fetch: drip(Array(6).fill(500)).fetch, idleTimeoutMs: 1000 });
    const queued = createTransport({ fetch: drip([1], 2500).fetch, idleTimeoutMs: 1000 });
    const first = busy.fetch(URL_A).then((r) => r.arrayBuffer());
    const second = queued.fetch(URL_A).then((r) => r.arrayBuffer());
    expect((await outcome(Promise.all([first, second]))).error).toBeUndefined();
  });

  it("hands on the caller's abort untouched, before and during the body", async () => {
    for (const at of [0, 50]) {
      const outer = new AbortController();
      const fetch: FetchLike = async (_u, init) =>
        new Response(
          new ReadableStream({
            start(c) {
              init!.signal!.addEventListener("abort", () => c.error(init!.signal!.reason));
              if (init!.signal!.aborted) c.error(init!.signal!.reason);
            },
          }),
        );
      const t = createTransport({ fetch, idleTimeoutMs: 1000 });
      if (at === 0) outer.abort();
      else setTimeout(() => outer.abort(), at);
      const { error } = await outcome(
        t.fetch(URL_A, { signal: outer.signal }).then((r) => r.arrayBuffer()),
      );
      expect(error?.name).toBe("AbortError");
    }
  });

  it("keeps the status, headers and URL, and leaves an empty response alone", async () => {
    const t = createTransport({ fetch: drip([1]).fetch });
    const pending = t.fetch(URL_A);
    await vi.runAllTimersAsync();
    const res = await pending;
    expect([res.status, res.headers.get("content-range")]).toEqual([206, "bytes 0-2/9"]);
    await outcome(res.arrayBuffer());
    const empty = new Response(null, { status: 204 });
    expect(await createTransport({ fetch: async () => empty }).fetch(URL_A)).toBe(empty);
  });

  it("can be turned off", () => {
    const { fetch } = drip([]);
    expect(createTransport({ fetch, idleTimeoutMs: false }).fetch).toBe(fetch);
  });
});
