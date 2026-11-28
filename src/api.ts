import { randomUUID } from "node:crypto";

const BASE_URL = "https://aicheckerhumanizer.com/api/v1";
export const KEY_URL = "https://aicheckerhumanizer.com/account#api";
export const CREDITS_URL = "https://aicheckerhumanizer.com/pricing#api";
const POLL_INTERVAL = 3_000;
const POLL_LIMIT = 600_000;
const TERMINAL_STATUSES = new Set(["completed", "partial", "unchanged", "failed", "cancelled"]);

const CONNECTION_ERROR = "Couldn't reach AI Checker Humanizer. Check your connection, then check your credit balance before trying again.";
const POLL_TIMEOUT = "We stopped waiting for the rewrite after 10 minutes. It may still finish and use credits. Check your balance before trying again.";

export type Mode = "standard" | "academic" | "casual" | "concise";
export type Strength = "light" | "medium" | "heavy";
type Label = "likely_ai" | "mixed" | "likely_human";

interface Credits {
  creditsCharged?: number;
  creditsRemaining?: number;
}

export interface Sentence {
  start: number;
  end: number;
  color: "ai" | "suspicious" | "human" | "unscored" | "unsupported" | null;
}

export interface Detection extends Credits {
  score: number | null;
  verdict:
    | { basis: "dominant_language"; language: string; label: Label }
    | { basis: "per_language"; parts: { language: string; words: number; label: Label }[] }
    | null;
  reason?: string | null;
  sentences: Sentence[];
}

export interface HumanizeTask extends Credits {
  taskId: string;
  status?: string;
  reason?: string;
  message?: string;
  output?: string | null;
  skippedWords?: number;
}

export interface Balance {
  creditsRemaining: number;
  batches?: { remaining: number; expiresAt: string }[];
}

type ErrorAction = "missingKey" | "buyCredits";
type Route = "detect" | "humanize" | "poll" | "balance";
type RequestBody = { text: string; mode?: Mode; strength?: Strength };
type JsonObject = Record<string, unknown>;
type Transport = (url: string, init: RequestInit) => Promise<Response>;

export class ApiError extends Error {
  constructor(message: string, readonly action?: ErrorAction, readonly status?: number) {
    super(message);
  }
}

function number(value: number): string {
  return value.toLocaleString("en-US");
}

function quantity(value: number, unit: string): string {
  return `${number(value)} ${unit}${value === 1 ? "" : "s"}`;
}

function creditSummary({ creditsCharged, creditsRemaining }: Credits): string {
  const parts = [];
  if (creditsCharged != null) parts.push(`${quantity(creditsCharged, "credit")} used`);
  if (creditsRemaining != null) parts.push(`${number(creditsRemaining)} left`);
  return parts.length ? `${parts.join(", ")}.` : "";
}

function hideKey(message: string, key: string): string {
  return key ? message.replaceAll(key, "[redacted]") : message;
}

function responseError(
  status: number, body: JsonObject, route: Route, key: string, retryAfter?: number, mode: Mode = "standard",
): ApiError {
  if (status === 401) {
    return new ApiError(`Your API key didn't work. It may be mistyped or revoked. Enter it again, or create a new key at ${KEY_URL}`, "missingKey", status);
  }
  if (status === 404 && route === "poll") {
    return new ApiError("We couldn't find this rewrite anymore. Check your credit balance before running Humanize selection again.");
  }
  if (status === 410 && route === "poll") {
    return new ApiError("This rewrite expired before we could collect it. It may have used credits, so check your balance before running Humanize selection again.");
  }
  if (status === 503) {
    // The API docs' Errors section says HTTP 503 uses zero credits.
    return new ApiError("The service is busy right now. No credits were used. Try again in a minute.");
  }
  if (status === 402 && body.error === "trial_paused") {
    return new ApiError("Your trial credits are paused until midnight UTC. Paid credits still work. No credits were used.", "buyCredits");
  }
  if (status === 402 && body.error === "insufficient_credits") {
    const { creditsNeeded, creditsRemaining } = body;
    const message = typeof creditsNeeded === "number" && typeof creditsRemaining === "number"
      ? `Not enough API credits: this needs ${number(creditsNeeded)} and you have ${number(creditsRemaining)}. No credits were used.`
      : "Not enough API credits for this request. No credits were used.";
    return new ApiError(message, "buyCredits");
  }
  if (status === 429 && body.error === "rate_limited") {
    if (route === "detect" && body.reason === "too_many_concurrent") {
      return new ApiError("Too many checks are running on your account. Wait for one to finish, then try again. No credits were used.");
    }
    let wait = "a few minutes";
    if (retryAfter !== undefined && retryAfter >= 0 && Number.isFinite(retryAfter)) {
      wait = retryAfter < 60 ? quantity(retryAfter, "second") : `about ${quantity(Math.ceil(retryAfter / 60), "minute")}`;
    }
    return new ApiError(`You've reached the hourly limit for your API key. No credits were used. Try again in ${wait}.`);
  }
  if (status === 429 && body.error === "api_paused") {
    return new ApiError("Too many checks or rewrites today ended without a result, so new ones are paused until midnight UTC. No credits were used.");
  }
  if (status === 409 && body.error === "busy") {
    return new ApiError("Another rewrite on your account is still running. Wait for it to finish, then try again.");
  }
  if (status === 409 && body.error === "in_progress" && route === "detect") {
    return new ApiError("This check is still running. Wait a moment, then check your credit balance before running it again.");
  }
  if (status === 413 && body.error === "too_long") {
    const operation = route === "detect" ? "check" : "rewrite";
    const detail = typeof body.maxWords === "number"
      ? ` A ${operation} takes up to ${quantity(body.maxWords, "word")}.`
      : "";
    return new ApiError(`The selection is too long.${detail} Select less text and try again.`);
  }
  if (status === 413 && body.error === "too_many_units") {
    const limit = typeof body.maxUnits === "number" ? ` (the limit is ${number(body.maxUnits)})` : "";
    return new ApiError(`This selection splits into too many chunks to rewrite at once${limit}. Select fewer paragraphs, or part of a long one.`);
  }
  if (status === 422 && body.error === "language_unsupported") {
    return new ApiError("This text isn't in a language we support. We work with English, Spanish, Portuguese and French.");
  }
  if (status === 422 && body.error === "mode_unavailable") {
    const modeName = mode.charAt(0).toUpperCase() + mode.slice(1);
    return new ApiError(`The ${modeName} mode isn't available for this language. Choose another rewrite mode in settings.`);
  }
  if (status === 422 && body.error === "nothing_to_rewrite") {
    return new ApiError("There's nothing we can rewrite in this selection. Select at least one full sentence.");
  }

  const message = typeof body.message === "string" && body.message
    ? hideKey(body.message, key)
    : `Something went wrong (error ${status}). Try again.`;
  return new ApiError(message);
}

function retryDelay(body: JsonObject, header: string | null): number | undefined {
  if (typeof body.retryAfter === "number") return body.retryAfter;
  if (header === null) return undefined;
  if (/^\d+$/.test(header.trim())) return Number(header);
  const date = Date.parse(header);
  return Number.isNaN(date) ? Infinity : Math.max(0, (date - Date.now()) / 1_000);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseBody(text: string): JsonObject | undefined {
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body === "object" && body !== null && !Array.isArray(body)) {
      return body as JsonObject;
    }
  } catch {
    // An HTML or empty response still has an HTTP status we can report.
  }
}

export class ApiClient {
  constructor(private readonly key: string, private readonly transport: Transport) {}

  detect(text: string): Promise<Detection> {
    return this.request("detect", "/detect", { text });
  }

  startHumanize(text: string, mode: Mode, strength: Strength): Promise<HumanizeTask> {
    return this.request("humanize", "/humanize", { text, mode, strength });
  }

  getHumanizeTask(taskId: string, deadline = performance.now() + POLL_LIMIT): Promise<HumanizeTask> {
    return this.request("poll", `/humanize/${encodeURIComponent(taskId)}`, undefined, deadline);
  }

  getBalance(): Promise<Balance> {
    return this.request("balance", "/balance");
  }

  async pollHumanize(initial: HumanizeTask): Promise<HumanizeTask> {
    const deadline = performance.now() + POLL_LIMIT;
    let task = initial;
    while (task.status === undefined || !TERMINAL_STATUSES.has(task.status)) {
      await this.waitWithinDeadline(POLL_INTERVAL, deadline);
      task = await this.getHumanizeTask(initial.taskId, deadline);
    }
    return task;
  }

  private async waitWithinDeadline(ms: number, deadline: number): Promise<void> {
    await wait(Math.max(0, Math.min(ms, deadline - performance.now())));
    if (performance.now() >= deadline) throw new ApiError(POLL_TIMEOUT);
  }

  private async request<T>(route: Route, path: string, json?: RequestBody, deadline = Infinity): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.key}` };
    if (json) {
      headers["Content-Type"] = "application/json";
      headers["Idempotency-Key"] = randomUUID();
    }
    const init: RequestInit = {
      method: json ? "POST" : "GET",
      headers,
      body: json ? JSON.stringify(json) : undefined,
      redirect: "error",
    };

    for (let attempt = 0; ; attempt++) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new ApiError(POLL_TIMEOUT);

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), Math.min(remaining, route === "detect" ? 70_000 : 30_000));
      let response: Response | undefined;
      let body: JsonObject | undefined;
      let networkFailure = false;
      try {
        response = await this.transport(BASE_URL + path, { ...init, signal: controller.signal });
        body = parseBody(await response.text());
      } catch {
        networkFailure = true;
      } finally {
        clearTimeout(timeout);
      }

      if (performance.now() >= deadline) throw new ApiError(POLL_TIMEOUT);
      if (response?.ok && body) return body as T;

      const status = response?.status;
      if (status === 401 || (route === "poll" && (status === 404 || status === 410))) {
        throw responseError(status, body ?? {}, route, this.key);
      }
      const retryAfter = retryDelay(body ?? {}, response?.headers.get("Retry-After") ?? null);
      if (route === "poll") {
        const delay = retryAfter !== undefined && retryAfter >= 0 && retryAfter <= 30
          ? retryAfter * 1_000
          : POLL_INTERVAL;
        await this.waitWithinDeadline(delay, deadline);
        continue;
      }
      if (networkFailure || !response) {
        if (!json || attempt === 2) throw new ApiError(CONNECTION_ERROR);
        await wait(1_000);
        continue;
      }

      const retryable = status === 503
        || (route === "detect" && (
          (status === 409 && body?.error === "in_progress")
          || (status === 429 && body?.error === "rate_limited" && body.reason === "too_many_concurrent")
        ));
      if (retryable && attempt < 2) {
        const delay = retryAfter ?? 1;
        if (delay >= 0 && delay <= 30) {
          await this.waitWithinDeadline(delay * 1_000, deadline);
          continue;
        }
      }
      throw responseError(response.status, body ?? {}, route, this.key, retryAfter, json?.mode);
    }
  }
}

const LABELS: Record<Label, string> = {
  likely_ai: "Likely AI-written",
  mixed: "Mixed",
  likely_human: "Likely human-written",
};

const LANGUAGES: ReadonlyMap<string, string> = new Map([
  ["en", "English"],
  ["es", "Spanish"],
  ["pt", "Portuguese"],
  ["fr", "French"],
]);

// The API docs' Detect section says results without a verdict use zero credits.
const NO_VERDICT: ReadonlyMap<string, string> = new Map([
  ["too_short", "Not enough text for a verdict. Select at least 150 words of English, or 200 words of Spanish, Portuguese or French. No credits were used."],
  ["no_language_long_enough", "Your selection mixes languages and none of them has enough words for a verdict (150 in English, 200 in Spanish, Portuguese or French). Select a longer passage in one language. No credits were used."],
  ["too_many_unscored", "We couldn't analyze enough of this text for a verdict. No credits were used. Try again in a minute."],
]);

function isWholeTextLanguage(language: string): boolean {
  return language === "es" || language === "fr";
}

export function formatDetection(detection: Detection): string {
  const { verdict, score, reason, sentences } = detection;
  const lines: string[] = [];
  if (!verdict || score == null) {
    // The API docs' Detect section charges only when there is a verdict.
    lines.push(NO_VERDICT.get(reason ?? "") ?? "No verdict for this text. No credits were used.");
  } else {
    if (verdict.basis === "dominant_language") {
      lines.push(`AI score ${number(score)}/100: ${LABELS[verdict.label]}.`);
    } else {
      lines.push(`Overall AI score ${number(score)}/100.`);
      for (const { language, words, label } of verdict.parts) {
        lines.push(`${LANGUAGES.get(language) ?? language.toUpperCase()} (${quantity(words, "word")}): ${LABELS[label]}.`);
      }
    }
    const credits = creditSummary(detection);
    if (credits) lines.push(credits);
  }

  const flagged = sentences.filter(({ color }) => color === "ai" || color === "suspicious").length;
  const scored = flagged + sentences.filter(({ color }) => color === "human").length;
  if (scored) {
    lines.push(`The detector scored ${quantity(scored, "sentence")} and flagged ${number(flagged)} as AI-written or suspicious.`);
  } else if (verdict && score != null) {
    const wholeTextVerdict = verdict.basis === "dominant_language"
      ? isWholeTextLanguage(verdict.language)
      : verdict.parts.length > 0 && verdict.parts.every(({ language }) => isWholeTextLanguage(language));
    if (wholeTextVerdict) {
      lines.push("Spanish and French get a verdict for the whole text, so no sentences are highlighted.");
    }
  }
  return lines.join("\n");
}

export function rewriteOutput(task: HumanizeTask): string | undefined {
  if ((task.status === "completed" || task.status === "partial") && typeof task.output === "string" && task.output.trim()) {
    return task.output;
  }
}

export function formatHumanize(task: HumanizeTask, skippedWords: number): string {
  if (task.status === "completed" || task.status === "partial") {
    if (rewriteOutput(task) === undefined) {
      const message = "The rewrite came back empty, so your text wasn't changed.";
      const { creditsCharged } = task;
      if (creditsCharged === 0) return `${message} No credits were used. Try again.`;
      if (creditsCharged != null && creditsCharged > 0) {
        return `${message} ${quantity(creditsCharged, "credit")} ${creditsCharged === 1 ? "was" : "were"} used. Contact support@aicheckerhumanizer.com and we'll sort it out.`;
      }
      return message;
    }
    const parts = ["Humanized.", creditSummary(task)];
    if (task.status === "partial") parts.push("Some passages couldn't be rewritten and were left unchanged. You weren't charged for them.");
    if (skippedWords > 0) {
      const skipped = skippedWords === 1 ? "was skipped because its" : "were skipped because their";
      parts.push(`${quantity(skippedWords, "word")} ${skipped} language or the selected mode isn't supported.`);
    }
    return parts.filter(Boolean).join(" ");
  }
  // The API docs' Task statuses table lists zero credits for unchanged, failed and cancelled tasks.
  if (task.status === "unchanged") return "The rewrite left your text as it was. No credits were used.";
  if (task.status === "failed" && task.reason === "not_humanized") {
    return "No rewrite came back with a likely human-written rating from our detector, so your text is unchanged. No credits were used. Try again, or choose a different rewrite mode.";
  }
  if (task.status === "failed" && (task.reason === "queue_timeout" || task.reason === "unavailable")) {
    return "The rewriter is busy right now. No credits were used. Try again in a minute.";
  }
  if (task.status === "cancelled") return "This rewrite was stopped. No credits were used.";
  return "The rewrite failed. No credits were used. Try again in a minute.";
}

export function formatBalance({ creditsRemaining, batches = [] }: Balance): string {
  const message = `You have ${number(creditsRemaining)} API credits.`;
  if (creditsRemaining === 0) return message;
  let earliest: NonNullable<Balance["batches"]>[number] | undefined;
  for (const batch of batches) {
    if (batch.remaining > 0 && (!earliest || Date.parse(batch.expiresAt) < Date.parse(earliest.expiresAt))) {
      earliest = batch;
    }
  }
  if (!earliest) return message;
  const expiring = earliest.remaining === creditsRemaining ? "They" : `${number(earliest.remaining)} of them`;
  return `${message} ${expiring} expire on ${earliest.expiresAt.slice(0, 10)}.`;
}
