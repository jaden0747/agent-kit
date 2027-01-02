import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseModelRef, readSuggestionModelRef } from "./prompt-suggest/config.ts";

type RegistryModel = NonNullable<ReturnType<ExtensionContext["modelRegistry"]["find"]>>;

export type FastModelSource = "fast" | "current";

export interface ResolvedFastModel {
  model: RegistryModel;
  modelKey: string;
  source: FastModelSource;
}

export interface ResolveFastModelOptions {
  agentDir?: string;
  allowCurrentFallback?: boolean;
}

export interface RunFastModelTextOptions extends ResolveFastModelOptions {
  systemPrompt: string;
  userMessage: string;
  maxTokens: number;
  temperature?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type RunFastModelTextResult =
  | { ok: true; text: string; modelKey: string; source: FastModelSource }
  | { ok: false; reason: "no_model" | "aborted" | "error"; error?: string };

export function resolveFastModel(
  ctx: Pick<ExtensionContext, "model" | "modelRegistry">,
  options?: ResolveFastModelOptions,
): ResolvedFastModel | undefined {
  const ref = readSuggestionModelRef(options?.agentDir);
  if (ref) {
    const parsed = parseModelRef(ref);
    if (parsed && typeof ctx.modelRegistry?.find === "function") {
      const model = ctx.modelRegistry.find(parsed.provider, parsed.id);
      if (model) {
        return {
          model,
          modelKey: `${model.provider}/${model.id}`,
          source: "fast",
        };
      }
    }
  }

  if (options?.allowCurrentFallback && ctx.model) {
    return {
      model: ctx.model,
      modelKey: `${ctx.model.provider}/${ctx.model.id}`,
      source: "current",
    };
  }

  return undefined;
}

export function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (
      part &&
      typeof part === "object" &&
      "type" in part &&
      part.type === "text" &&
      "text" in part &&
      typeof part.text === "string"
    ) {
      parts.push(part.text);
    }
  }
  return parts.join("");
}

export async function runFastModelText(
  ctx: Pick<ExtensionContext, "model" | "modelRegistry">,
  options: RunFastModelTextOptions,
): Promise<RunFastModelTextResult> {
  const resolved = resolveFastModel(ctx, {
    agentDir: options.agentDir,
    allowCurrentFallback: options.allowCurrentFallback,
  });
  if (!resolved) {
    return { ok: false, reason: "no_model" };
  }

  if (options.signal?.aborted) {
    return { ok: false, reason: "aborted" };
  }

  if (typeof ctx.modelRegistry?.streamSimple !== "function") {
    return { ok: false, reason: "error", error: "modelRegistry.streamSimple unavailable" };
  }

  const ac = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortRaceResolve: ((value: { __kind: "abort" } | { __kind: "timeout" }) => void) | undefined;

  const racePromise = new Promise<{ __kind: "abort" } | { __kind: "timeout" }>((resolve) => {
    abortRaceResolve = resolve;
  });

  const onExternalAbort = () => {
    ac.abort(options.signal?.reason);
    abortRaceResolve?.({ __kind: "abort" });
  };

  if (options.signal) {
    options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  if (typeof options.timeoutMs === "number" && options.timeoutMs > 0 && Number.isFinite(options.timeoutMs)) {
    timer = setTimeout(() => {
      timedOut = true;
      ac.abort(new Error(`Timed out after ${options.timeoutMs}ms`));
      abortRaceResolve?.({ __kind: "timeout" });
    }, options.timeoutMs);
    timer.unref?.();
  }

  try {
    const context = {
      systemPrompt: options.systemPrompt,
      messages: [
        {
          role: "user" as const,
          content: [{ type: "text" as const, text: options.userMessage }],
          timestamp: Date.now(),
        },
      ],
    };
    const streamOptions = {
      // Omitting `reasoning` disables thinking in Pi's SimpleStreamOptions contract.
      maxTokens: options.maxTokens,
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      signal: ac.signal,
    };

    const stream = ctx.modelRegistry.streamSimple(resolved.model, context, streamOptions);
    const resultPromise = Promise.resolve().then(() => stream.result());
    // Prevent unhandled rejection if abort/timeout wins the race while the underlying stream rejects later.
    resultPromise.catch(() => undefined);

    const outcome = await Promise.race([
      resultPromise.then((value) => ({ __kind: "result" as const, value })),
      racePromise,
    ]);

    if (outcome.__kind === "abort") {
      return { ok: false, reason: "aborted" };
    }
    if (outcome.__kind === "timeout") {
      return { ok: false, reason: "error", error: `Timed out after ${options.timeoutMs}ms` };
    }
    if (options.signal?.aborted) {
      return { ok: false, reason: "aborted" };
    }
    if (timedOut) {
      return { ok: false, reason: "error", error: `Timed out after ${options.timeoutMs}ms` };
    }

    const result = outcome.value;
    if (result.stopReason === "error") {
      return {
        ok: false,
        reason: "error",
        error: result.errorMessage || "Model returned error",
      };
    }
    if (result.stopReason === "aborted" || ac.signal.aborted) {
      return { ok: false, reason: "aborted" };
    }

    return {
      ok: true,
      text: extractTextFromContent(result.content),
      modelKey: resolved.modelKey,
      source: resolved.source,
    };
  } catch (err) {
    if (options.signal?.aborted) {
      return { ok: false, reason: "aborted" };
    }
    if (timedOut) {
      return { ok: false, reason: "error", error: `Timed out after ${options.timeoutMs}ms` };
    }
    if (ac.signal.aborted) {
      return { ok: false, reason: "aborted" };
    }
    return {
      ok: false,
      reason: "error",
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (options.signal) {
      options.signal.removeEventListener("abort", onExternalAbort);
    }
  }
}
