import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClient, formatBalance, formatDetection, formatHumanize, rewriteOutput, type Detection, type HumanizeTask } from "../src/api";

const KEY = "ach_live_" + "x".repeat(32);
const BASE = "https://aicheckerhumanizer.com/api/v1";
const TASK_ID = "example-task";
const QUEUED: HumanizeTask = { taskId: TASK_ID, status: "queued", output: null };
const COMPLETED: HumanizeTask = { taskId: TASK_ID, status: "completed", output: "Rewritten text." };
const NETWORK_ERROR = "Couldn't reach AI Checker Humanizer. Check your connection, then check your credit balance before trying again.";
const POLL_ERROR = "We stopped waiting for the rewrite after 10 minutes. It may still finish and use credits. Check your balance before trying again.";
const BUSY_ERROR = "The service is busy right now. No credits were used. Try again in a minute.";
const CONCURRENT_ERROR = "Too many checks are running on your account. Wait for one to finish, then try again. No credits were used.";
const CONCURRENT_LIMIT = { error: "rate_limited", reason: "too_many_concurrent" };
const IN_PROGRESS = "This check is still running. Wait a moment, then check your credit balance before running it again.";
const NOT_HUMANIZED = "No rewrite came back with a likely human-written rating from our detector, so your text is unchanged. No credits were used. Try again, or choose a different rewrite mode.";
const INVALID_KEY = "Your API key didn't work. It may be mistyped or revoked. Enter it again, or create a new key at https://aicheckerhumanizer.com/account#api";

function response(body: object, status = 200, retryAfter?: string): Response {
  return Response.json(body, { status, headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter } });
}

function setup() {
  const transport = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
  const client = new ApiClient(KEY, transport);
  const idempotencyKeys = () => transport.mock.calls.map(([, init]) => new Headers(init.headers).get("Idempotency-Key"));
  return { client, transport, idempotencyKeys };
}

function untilAborted(_url: string, init: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  });
}

describe("API client", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("uses the fixed endpoints, preserves selected text, and creates a UUID v4 per POST", async () => {
    const { client, transport, idempotencyKeys } = setup();
    transport.mockImplementation(async () => response({}));
    const selection = "  Selected text.\n";
    await client.detect(selection);
    await client.startHumanize(selection, "academic", "heavy");
    await client.getHumanizeTask(TASK_ID);
    await client.getBalance();
    expect(transport.mock.calls.map(([url, init]) => [url, init.method, init.body])).toEqual([
      [BASE + "/detect", "POST", JSON.stringify({ text: selection })],
      [BASE + "/humanize", "POST", JSON.stringify({ text: selection, mode: "academic", strength: "heavy" })],
      [BASE + "/humanize/" + TASK_ID, "GET", undefined],
      [BASE + "/balance", "GET", undefined],
    ]);
    for (const [, init] of transport.mock.calls) {
      const headers = new Headers(init.headers);
      expect(headers.get("Authorization")).toBe("Bearer " + KEY);
      expect(headers.get("Content-Type")).toBe(init.method === "POST" ? "application/json" : null);
      expect(init.redirect).toBe("error");
    }
    const [first, second, ...getKeys] = idempotencyKeys();
    const uuid4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
    expect(first).toMatch(uuid4);
    expect(second).toMatch(uuid4);
    expect(first).not.toBe(second);
    expect(getKeys).toEqual([null, null]);
  });

  it("replaces a 401 message with the API key actions", async () => {
    const { client, transport } = setup();
    transport.mockResolvedValue(response({ message: "Unauthorized." }, 401));
    await expect(client.getBalance()).rejects.toMatchObject({
      message: INVALID_KEY,
      action: "missingKey",
      status: 401,
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ creditsNeeded: 4_100, creditsRemaining: 1_200 }, "Not enough API credits: this needs 4,100 and you have 1,200. No credits were used."],
    [{ creditsNeeded: 4_100 }, "Not enough API credits for this request. No credits were used."],
    [{ creditsRemaining: 1_200 }, "Not enough API credits for this request. No credits were used."],
    [{ creditsNeeded: 100, creditsRemaining: 0 }, "Not enough API credits: this needs 100 and you have 0. No credits were used."],
  ])("offers Buy credits for insufficient credits with fields %j", async (fields, message) => {
    const { client, transport } = setup();
    transport.mockResolvedValue(response({ ...fields, error: "insufficient_credits", message: "Please add credits." }, 402));
    await expect(client.detect("text")).rejects.toMatchObject({
      message,
      action: "buyCredits",
    });
  });

  it.each([
    [400, "bad_request"],
    [404, "not_found"],
    [422, "idempotency_conflict"],
    [500, "internal_error"],
  ])("shows the original HTTP %i %s message and does not retry detection", async (status, error) => {
    const { client, transport } = setup();
    const message = "The message from the service.\nA second line.";
    transport.mockResolvedValue(response({ error, message, retryAfter: 0 }, status));
    await expect(client.detect("text")).rejects.toMatchObject({ message, action: undefined });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([
    [402, { error: "trial_paused" }, "Your trial credits are paused until midnight UTC. Paid credits still work. No credits were used.", "buyCredits"],
    [409, { error: "busy" }, "Another rewrite on your account is still running. Wait for it to finish, then try again.", undefined],
    [413, { error: "too_long", maxWords: 10_000 }, "The selection is too long. A check takes up to 10,000 words. Select less text and try again.", undefined],
    [413, { error: "too_long" }, "The selection is too long. Select less text and try again.", undefined],
    [422, { error: "language_unsupported" }, "This text isn't in a language we support. We work with English, Spanish, Portuguese and French.", undefined],
    [422, { error: "nothing_to_rewrite" }, "There's nothing we can rewrite in this selection. Select at least one full sentence.", undefined],
    [429, { error: "api_paused" }, "Too many checks or rewrites today ended without a result, so new ones are paused until midnight UTC. No credits were used.", undefined],
  ] as const)("uses plugin copy for HTTP %i %j", async (status, body, message, action) => {
    const { client, transport } = setup();
    transport.mockResolvedValue(response({ ...body, message: "Original API message." }, status));
    await expect(client.detect("text")).rejects.toMatchObject({ message, action });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("describes the rewrite word limit for a humanize request", async () => {
    const { client, transport } = setup();
    transport.mockResolvedValue(response({ error: "too_long", maxWords: 3_000 }, 413));
    await expect(client.startHumanize("text", "standard", "medium"))
      .rejects.toThrow("The selection is too long. A rewrite takes up to 3,000 words. Select less text and try again.");
  });

  it.each([
    [350, "This selection splits into too many chunks to rewrite at once (the limit is 350). Select fewer paragraphs, or part of a long one."],
    [undefined, "This selection splits into too many chunks to rewrite at once. Select fewer paragraphs, or part of a long one."],
  ])("describes the rewrite chunk limit with maxUnits %s", async (maxUnits, message) => {
    const { client, transport } = setup();
    transport.mockResolvedValue(response({ error: "too_many_units", maxUnits, message: "Original API message." }, 413));
    await expect(client.startHumanize("text", "standard", "medium")).rejects.toMatchObject({ message, action: undefined });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["standard", "Standard"], ["academic", "Academic"], ["casual", "Casual"], ["concise", "Concise"],
  ] as const)("uses the display name of the %s mode", async (mode, name) => {
    const { client, transport } = setup();
    transport.mockResolvedValue(response({ error: "mode_unavailable", message: "Original API message." }, 422));
    await expect(client.startHumanize("text", mode, "medium"))
      .rejects.toThrow(`The ${name} mode isn't available for this language. Choose another rewrite mode in settings.`);
  });

  it.each([
    [0, undefined, "0 seconds"],
    [1, undefined, "1 second"],
    [59, "120", "59 seconds"],
    [60, undefined, "about 1 minute"],
    [61, undefined, "about 2 minutes"],
    [undefined, "27", "27 seconds"],
    [undefined, undefined, "a few minutes"],
  ] as const)("formats a rate limit with retryAfter %s and Retry-After %s", async (retryAfter, header, wait) => {
    const { client, transport } = setup();
    transport.mockResolvedValue(response({ error: "rate_limited", retryAfter, message: "Retry after retryAfter seconds." }, 429, header));
    await expect(client.detect("text")).rejects.toThrow(`You've reached the hourly limit for your API key. No credits were used. Try again in ${wait}.`);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("waits for retryAfter before retrying the concurrent detection limit with the same key", async () => {
    const { client, transport, idempotencyKeys } = setup();
    transport
      .mockResolvedValueOnce(response({ ...CONCURRENT_LIMIT, retryAfter: 2 }, 429, "30"))
      .mockResolvedValueOnce(response({ verdict: null }));
    const result = client.detect("text");
    await vi.advanceTimersByTimeAsync(1_999);
    expect(transport).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual({ verdict: null });
    expect(transport).toHaveBeenCalledTimes(2);
    const [key, retryKey] = idempotencyKeys();
    expect(key).not.toBeNull();
    expect(retryKey).toBe(key);
  });

  it("shows the concurrent detection limit after two retries", async () => {
    const { client, transport } = setup();
    transport.mockImplementation(async () => response(CONCURRENT_LIMIT, 429, "30"));
    const result = expect(client.detect("text")).rejects.toThrow(CONCURRENT_ERROR);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(transport).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it.each(["<html>Error</html>", "{}", '{"message":null}', '{"message":""}', "null"])(
    "uses the HTTP fallback when the response has no message (%s)",
    async (body) => {
      const { client, transport } = setup();
      transport.mockResolvedValue(new Response(body, { status: 502 }));
      await expect(client.getBalance()).rejects.toThrow("Something went wrong (error 502). Try again.");
    },
  );

  it("never exposes a key reflected by the API", async () => {
    const { client, transport } = setup();
    transport.mockResolvedValue(response({ message: "Rejected " + KEY }, 400));
    await expect(client.detect("text")).rejects.toThrow("Rejected [redacted]");
  });

  it("retries a POST network failure at most twice with the same key", async () => {
    const { client, transport, idempotencyKeys } = setup();
    transport.mockRejectedValue(new Error("Connection closed"));
    const result = expect(client.startHumanize("text", "standard", "medium")).rejects.toThrow(NETWORK_ERROR);
    await vi.advanceTimersByTimeAsync(2_000);
    await result;
    const keys = idempotencyKeys();
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).not.toBeNull();
  });

  it("does not retry a balance GET network failure", async () => {
    const { client, transport } = setup();
    transport.mockRejectedValueOnce(new Error("Connection closed"));
    await expect(client.getBalance()).rejects.toThrow(NETWORK_ERROR);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("aborts detect at 70 seconds and retries with the same key", async () => {
    const { client, transport, idempotencyKeys } = setup();
    transport.mockImplementationOnce(untilAborted).mockResolvedValueOnce(response({ verdict: null }));
    const result = client.detect("text");
    const signal = transport.mock.calls[0][1].signal;
    await vi.advanceTimersByTimeAsync(69_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toEqual({ verdict: null });
    expect(new Set(idempotencyKeys()).size).toBe(1);
  });

  it.each(["humanize", "balance"] as const)("times out %s at 30 seconds", async (route) => {
    const { client, transport } = setup();
    transport.mockImplementationOnce(untilAborted).mockResolvedValueOnce(response(COMPLETED));
    const request = route === "humanize"
      ? client.startHumanize("text", "standard", "medium")
      : client.getBalance();
    const result = route === "humanize"
      ? expect(request).resolves.toEqual(COMPLETED)
      : expect(request).rejects.toThrow(NETWORK_ERROR);
    const signal = transport.mock.calls[0][1].signal;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    await result;
    expect(transport).toHaveBeenCalledTimes(route === "humanize" ? 2 : 1);
  });

  it("keeps the timeout active while reading the response body", async () => {
    const { client, transport } = setup();
    transport.mockImplementation(async (url, init) => {
      const reply = response({});
      vi.spyOn(reply, "text").mockImplementation(async () => {
        await untilAborted(url, init);
        return "{}";
      });
      return reply;
    });
    const result = expect(client.getBalance()).rejects.toThrow(NETWORK_ERROR);
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
  });

  it("retries 409 in_progress for detect, honoring body and header delays with the original key", async () => {
    const { client, transport, idempotencyKeys } = setup();
    transport
      .mockResolvedValueOnce(response({ error: "in_progress", retryAfter: 2 }, 409, "25"))
      .mockResolvedValueOnce(response({ error: "in_progress" }, 409, "3"))
      .mockResolvedValueOnce(response({ verdict: null }));
    const result = client.detect("text");
    await vi.advanceTimersByTimeAsync(1_999);
    expect(transport).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(transport).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(transport).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual({ verdict: null });
    expect(transport).toHaveBeenCalledTimes(3);
    expect(new Set(idempotencyKeys()).size).toBe(1);
  });

  it.each([
    [409, "in_progress", "Try later."],
    [429, "rate_limited", "You've reached the hourly limit for your API key. No credits were used. Try again in 0 seconds."],
  ])(
    "does not retry humanize POST on HTTP %i %s",
    async (status, error, message) => {
      const { client, transport } = setup();
      transport.mockResolvedValue(response({ error, message: "Try later.", retryAfter: 0 }, status));
      await expect(client.startHumanize("text", "standard", "medium")).rejects.toThrow(message);
      expect(transport).toHaveBeenCalledTimes(1);
    },
  );

  it("does not retry a 429 on balance", async () => {
    const { client, transport } = setup();
    transport.mockResolvedValue(response({ message: "Rate limited.", retryAfter: 0 }, 429));
    await expect(client.getBalance()).rejects.toThrow("Rate limited.");
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("retries a detect 409 in_progress twice before showing plugin copy", async () => {
    const { client, transport } = setup();
    transport.mockImplementation(async () => response({ error: "in_progress", message: "Wait for the same Idempotency-Key.", retryAfter: 1 }, 409));
    const result = expect(client.detect("text")).rejects.toThrow(IN_PROGRESS);
    await vi.advanceTimersByTimeAsync(2_000);
    await result;
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it("retries a polling 429 beyond two retries and honors body and HTTP-date delays", async () => {
    vi.setSystemTime(new Date("2026-11-28T00:00:00Z"));
    const { client, transport } = setup();
    transport
      .mockResolvedValueOnce(response({}, 429, "Sat, 28 Nov 2026 00:00:02 GMT"))
      .mockResolvedValueOnce(response({ retryAfter: 1 }, 429, "20"))
      .mockResolvedValueOnce(response({}, 429))
      .mockResolvedValueOnce(response(COMPLETED));
    const result = client.getHumanizeTask(TASK_ID);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(transport).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(transport).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(transport).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(transport).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual(COMPLETED);
    expect(transport).toHaveBeenCalledTimes(4);
  });

  it.each(["detect", "humanize", "balance"] as const)("retries 503 twice on the %s route", async (route) => {
    const { client, transport, idempotencyKeys } = setup();
    transport
      .mockResolvedValueOnce(response({}, 503))
      .mockResolvedValueOnce(response({}, 503, "30"))
      .mockResolvedValueOnce(response({ error: "capacity", message: "Still unavailable." }, 503));
    const request = {
      detect: () => client.detect("text"),
      humanize: () => client.startHumanize("text", "standard", "medium"),
      balance: () => client.getBalance(),
    }[route]();
    const result = expect(request).rejects.toThrow(BUSY_ERROR);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(transport).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(transport).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(transport).toHaveBeenCalledTimes(3);
    expect(new Set(idempotencyKeys()).size).toBe(1);
  });

  it.each([
    [503, { retryAfter: 31 }, "2", BUSY_ERROR],
    [409, { error: "in_progress" }, "31", IN_PROGRESS],
    [503, {}, "invalid", BUSY_ERROR],
    [429, { ...CONCURRENT_LIMIT, retryAfter: 31 }, "2", CONCURRENT_ERROR],
  ] as const)("stops retries on HTTP %i if the indicated delay is too long or invalid", async (status, body, header, message) => {
    const { client, transport } = setup();
    transport.mockResolvedValue(response({ ...body, message: "Try later." }, status, header));
    await expect(client.detect("text")).rejects.toThrow(message);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each(["completed", "partial", "unchanged", "failed", "cancelled"] as const)(
    "polls at three-second intervals until %s",
    async (status) => {
      const { client, transport } = setup();
      const terminal = { ...COMPLETED, status, output: status === "completed" || status === "partial" ? COMPLETED.output : null };
      transport.mockResolvedValueOnce(response({ ...QUEUED, status: "running" })).mockResolvedValueOnce(response(terminal));
      const result = client.pollHumanize(QUEUED);
      await vi.advanceTimersByTimeAsync(2_999);
      expect(transport).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(transport).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toEqual(terminal);
      expect(transport).toHaveBeenCalledTimes(2);
    },
  );

  it("returns an already terminal start response without fetching it again", async () => {
    const { client, transport } = setup();
    await expect(client.pollHumanize(COMPLETED)).resolves.toBe(COMPLETED);
    expect(transport).not.toHaveBeenCalled();
  });

  it("continues after a replayed 202 without status and GETs without a recognized status", async () => {
    const { client, transport } = setup();
    transport
      .mockResolvedValueOnce(response({ taskId: TASK_ID, replayed: true }, 202))
      .mockResolvedValueOnce(response({ taskId: TASK_ID }))
      .mockResolvedValueOnce(response({ taskId: TASK_ID, status: "preparing" }))
      .mockResolvedValueOnce(response(COMPLETED));
    const initial = await client.startHumanize("text", "standard", "medium");
    const result = client.pollHumanize(initial);
    await vi.advanceTimersByTimeAsync(8_999);
    expect(transport).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual(COMPLETED);
    expect(transport.mock.calls.slice(1).map(([url]) => url)).toEqual(Array(3).fill(BASE + "/humanize/" + TASK_ID));
  });

  it("continues through network errors, a GET timeout, server errors, and an unexpected client error", async () => {
    const { client, transport } = setup();
    transport
      .mockRejectedValueOnce(new Error("Connection closed"))
      .mockImplementationOnce(untilAborted)
      .mockResolvedValueOnce(response({}, 500, "2"))
      .mockResolvedValueOnce(response({ retryAfter: 31 }, 503))
      .mockResolvedValueOnce(response({}, 403))
      .mockResolvedValueOnce(response(COMPLETED));
    const result = client.pollHumanize(QUEUED);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(transport).toHaveBeenCalledTimes(2);
    const signal = transport.mock.calls[1][1].signal;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(transport).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(transport).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(transport).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(transport).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(result).resolves.toEqual(COMPLETED);
    expect(transport.mock.calls.every(([, init]) => init.method === "GET")).toBe(true);
  });

  it.each([
    [401, INVALID_KEY],
    [404, "We couldn't find this rewrite anymore. Check your credit balance before running Humanize selection again."],
    [410, "This rewrite expired before we could collect it. It may have used credits, so check your balance before running Humanize selection again."],
  ] as const)("stops polling early on HTTP %i", async (status, message) => {
    const { client, transport } = setup();
    transport.mockResolvedValue(response({ message: "Task not found." }, status));
    const result = expect(client.pollHumanize(QUEUED)).rejects.toThrow(message);
    await vi.advanceTimersByTimeAsync(3_000);
    await result;
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("stops after ten minutes even while the last GET is pending", async () => {
    const { client, transport } = setup();
    transport.mockImplementation(async () => response(QUEUED));
    const result = expect(client.pollHumanize(QUEUED)).rejects.toThrow(POLL_ERROR);
    await vi.advanceTimersByTimeAsync(594_000);
    expect(transport).toHaveBeenCalledTimes(198);
    transport.mockImplementationOnce(untilAborted);
    await vi.advanceTimersByTimeAsync(5_999);
    const signal = transport.mock.lastCall?.[1].signal;
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    await result;
    expect(transport).toHaveBeenCalledTimes(199);
  });

  it("also bounds a retry delay by the ten-minute polling limit", async () => {
    const { client, transport } = setup();
    transport.mockImplementation(async () => response(QUEUED));
    const result = expect(client.pollHumanize(QUEUED)).rejects.toThrow(POLL_ERROR);
    await vi.advanceTimersByTimeAsync(594_000);
    transport.mockResolvedValueOnce(response({ retryAfter: 30 }, 429));
    await vi.advanceTimersByTimeAsync(6_000);
    await result;
    expect(transport).toHaveBeenCalledTimes(199);
  });

  it("retries repeated errors until the ten-minute polling deadline", async () => {
    const { client, transport } = setup();
    transport.mockImplementation(async () => response({}, 502));
    const result = expect(client.pollHumanize(QUEUED)).rejects.toThrow(POLL_ERROR);
    await vi.advanceTimersByTimeAsync(599_999);
    expect(transport).toHaveBeenCalledTimes(199);
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(transport).toHaveBeenCalledTimes(199);
  });
});

describe("API message formatting", () => {
  it.each([
    ["likely_ai", "Likely AI-written"],
    ["mixed", "Mixed"],
    ["likely_human", "Likely human-written"],
  ] as const)("formats a dominant-language %s verdict", (label, name) => {
    expect(formatDetection({
      score: 81,
      verdict: { basis: "dominant_language", language: "en", label },
      sentences: (["ai", "suspicious", "human", "unsupported", "unscored", null] as const).map((color) => ({
        start: 0, end: 1, color,
      })),
      creditsCharged: 1_234,
      creditsRemaining: 3_456,
    })).toBe(`AI score 81/100: ${name}.\n1,234 credits used, 3,456 left.\nThe detector scored 3 sentences and flagged 2 as AI-written or suspicious.`);
  });

  it("formats multilingual verdicts without a sentence note when the verdict includes other languages", () => {
    expect(formatDetection({
      score: 56,
      verdict: {
        basis: "per_language",
        parts: ["en", "es", "pt", "fr", "de"].map((language) => ({ language, words: language === "de" ? 1 : 1_200, label: "mixed" })),
      },
      creditsRemaining: 3_456,
      sentences: [{ start: 0, end: 1, color: null }],
    })).toBe([
      "Overall AI score 56/100.",
      "English (1,200 words): Mixed.",
      "Spanish (1,200 words): Mixed.",
      "Portuguese (1,200 words): Mixed.",
      "French (1,200 words): Mixed.",
      "DE (1 word): Mixed.",
      "3,456 left.",
    ].join("\n"));
  });

  const wholeTextNote = "Spanish and French get a verdict for the whole text, so no sentences are highlighted.";

  it.each([
    ["es", true], ["fr", true], ["en", false], ["pt", false],
  ] as const)("only explains the absence of sentence colors for Spanish or French dominant verdicts (%s)", (language, showNote) => {
    const verdict: Detection["verdict"] = { basis: "dominant_language", language, label: "mixed" };
    const message = formatDetection({ score: 56, verdict, sentences: [{ start: 0, end: 1, color: null }] });
    expect(message).toBe(showNote ? `AI score 56/100: Mixed.\n${wholeTextNote}` : "AI score 56/100: Mixed.");
  });

  it("explains the absence of sentence colors when all verdict parts are Spanish or French", () => {
    expect(formatDetection({
      score: 56,
      verdict: {
        basis: "per_language",
        parts: [
          { language: "es", words: 250, label: "likely_ai" },
          { language: "fr", words: 300, label: "mixed" },
        ],
      },
      sentences: [],
    })).toBe(`Overall AI score 56/100.\nSpanish (250 words): Likely AI-written.\nFrench (300 words): Mixed.\n${wholeTextNote}`);
  });

  it.each([
    ["too_short", "Not enough text for a verdict. Select at least 150 words of English, or 200 words of Spanish, Portuguese or French. No credits were used."],
    ["no_language_long_enough", "Your selection mixes languages and none of them has enough words for a verdict (150 in English, 200 in Spanish, Portuguese or French). Select a longer passage in one language. No credits were used."],
    ["too_many_unscored", "We couldn't analyze enough of this text for a verdict. No credits were used. Try again in a minute."],
    ["unknown", "No verdict for this text. No credits were used."],
    [null, "No verdict for this text. No credits were used."],
  ])("formats a null verdict with reason %s without repeating the credits line", (reason, message) => {
    expect(formatDetection({ score: null, verdict: null, sentences: [], reason, creditsCharged: 0, creditsRemaining: 50 }))
      .toBe(message);
  });

  it("counts human-only sentence colors with zero flags", () => {
    expect(formatDetection({
      score: 0,
      verdict: { basis: "dominant_language", language: "en", label: "likely_human" },
      sentences: [{ start: 0, end: 5, color: "human" }],
    })).toBe("AI score 0/100: Likely human-written.\nThe detector scored 1 sentence and flagged 0 as AI-written or suspicious.");
  });

  it("uses singular wording for one credit used and counts one flag", () => {
    expect(formatDetection({
      score: 50,
      verdict: { basis: "dominant_language", language: "en", label: "mixed" },
      sentences: [{ start: 0, end: 5, color: "ai" }, { start: 6, end: 11, color: "human" }],
      creditsCharged: 1,
      creditsRemaining: 10,
    })).toBe("AI score 50/100: Mixed.\n1 credit used, 10 left.\nThe detector scored 2 sentences and flagged 1 as AI-written or suspicious.");
  });

  it("formats completion and partial completion with skipped words", () => {
    const credits = { creditsCharged: 1_004, creditsRemaining: 12_005 };
    expect(formatHumanize({ ...COMPLETED, ...credits }, 0)).toBe("Humanized. 1,004 credits used, 12,005 left.");
    expect(formatHumanize({ ...COMPLETED, ...credits, status: "partial" }, 1_023)).toBe(
      "Humanized. 1,004 credits used, 12,005 left. Some passages couldn't be rewritten and were left unchanged. You weren't charged for them. 1,023 words were skipped because their language or the selected mode isn't supported.",
    );
    expect(formatHumanize({ ...COMPLETED, ...credits }, 1)).toBe(
      "Humanized. 1,004 credits used, 12,005 left. 1 word was skipped because its language or the selected mode isn't supported.",
    );
  });

  it.each([
    ["unchanged", undefined, undefined, "The rewrite left your text as it was. No credits were used."],
    ["failed", "not_humanized", "Try a different mode.", NOT_HUMANIZED],
    ["failed", "not_humanized", "Retry with a new Idempotency-Key.", NOT_HUMANIZED],
    ["failed", "not_humanized", undefined, NOT_HUMANIZED],
    ["failed", "queue_timeout", undefined, "The rewriter is busy right now. No credits were used. Try again in a minute."],
    ["failed", "unavailable", undefined, "The rewriter is busy right now. No credits were used. Try again in a minute."],
    ["failed", "unknown", undefined, "The rewrite failed. No credits were used. Try again in a minute."],
    ["failed", undefined, undefined, "The rewrite failed. No credits were used. Try again in a minute."],
    ["cancelled", undefined, undefined, "This rewrite was stopped. No credits were used."],
  ] as const)("formats %s (%s) without permitting an edit", (status, reason, message, expected) => {
    const task: HumanizeTask = { ...COMPLETED, status, reason, message };
    expect(formatHumanize(task, 0)).toBe(expected);
    expect(rewriteOutput(task)).toBeUndefined();
  });

  it.each(["completed", "partial"] as const)("uses only nonempty output on %s", (status) => {
    const empty = "The rewrite came back empty, so your text wasn't changed.";
    expect(rewriteOutput({ ...COMPLETED, status, output: null })).toBeUndefined();
    expect(rewriteOutput({ ...COMPLETED, status, output: "" })).toBeUndefined();
    expect(rewriteOutput({ ...COMPLETED, status, output: " \n\t" })).toBeUndefined();
    expect(rewriteOutput({ ...COMPLETED, status })).toBe(COMPLETED.output);
    expect(rewriteOutput({ ...COMPLETED, status, output: "  Rewrite.\n" })).toBe("  Rewrite.\n");
    expect(formatHumanize({ ...COMPLETED, status, output: "", creditsCharged: 0 }, 0)).toBe(`${empty} No credits were used. Try again.`);
    expect(formatHumanize({ ...COMPLETED, status, output: " \n", creditsCharged: 1_005 }, 0)).toBe(
      `${empty} 1,005 credits were used. Contact support@aicheckerhumanizer.com and we'll sort it out.`,
    );
    expect(formatHumanize({ ...COMPLETED, status, output: null }, 0)).toBe(empty);
  });

  it("shows the earliest nonempty batch and formats credits", () => {
    expect(formatBalance({
      creditsRemaining: 15_008,
      batches: [
        { remaining: 6_765, expiresAt: "2027-01-01T00:00:00Z" },
        { remaining: 0, expiresAt: "2026-11-28T00:00:00Z" },
        { remaining: 8_243, expiresAt: "2026-12-01T00:00:00Z" },
      ],
    })).toBe("You have 15,008 API credits. 8,243 of them expire on 2026-12-01.");
    expect(formatBalance({ creditsRemaining: 2_000, batches: [{ remaining: 2_000, expiresAt: "2026-12-01T00:00:00Z" }] }))
      .toBe("You have 2,000 API credits. They expire on 2026-12-01.");
    expect(formatBalance({ creditsRemaining: 0 })).toBe("You have 0 API credits.");
    expect(formatBalance({ creditsRemaining: 0, batches: [{ remaining: 0, expiresAt: "2026-11-28T00:00:00Z" }] }))
      .toBe("You have 0 API credits.");
  });
});
