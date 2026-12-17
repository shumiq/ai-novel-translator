import { appConfig } from "../config";
import { HighDemandError, ProhibitedContentError } from "./errors";
import { Logger } from "./logger";
import { opencodeAgentFallbackRequest } from "./opencode";
import { ensureTempDir } from "./temp";
import type { AIRequest } from "./types";

// LM Studio serves an OpenAI-compatible API at <host>/v1/chat/completions.
// Local server — no API keys, so the fallback to the OpenCode agent covers
// every failure mode (server down, bad status, prohibited content).
export async function lmstudioRequest({
  instruction,
  prompt,
  body: additionalBody,
}: AIRequest) {
  ensureTempDir();

  // Loop to retry on 503 errors, which indicate the model is still loading
  let retryCount = 0;
  while (true) {
    Logger.debug(
      `Sending request to LM Studio API (${appConfig.model.lmstudio})`,
    );
    const start = Date.now();

    let responseText: string;
    try {
      // Apply additional body params (e.g. responseFormat). The Gemini-shaped
      // generationConfig is google-dialect only — don't leak it into the
      // chat-completions request.
      const { generationConfig: _generationConfig, ...rest } =
        (additionalBody ?? {}) as Record<string, unknown>;

      const res = await fetch(`${appConfig.lmstudioHost}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: appConfig.model.lmstudio,
          messages: [
            { role: "system", content: instruction },
            { role: "user", content: prompt },
          ],
          temperature: 1.0,
          stream: false,
          ...rest,
        }),
        signal: AbortSignal.timeout(1000 * 60 * 60 * 2),
        // Local LLM sends nothing until generation finishes; disable Bun's
        // 5-minute socket idle timeout or it aborts mid-generation.
        timeout: 0,
      });

      if (!res.ok) {
        const body = await res.text().catch(() => "");
        Logger.debug(
          `Response received from LM Studio API with status ${res.status} after ${Math.round((Date.now() - start) / 1000)} seconds`,
        );
        Logger.error(
          `LM Studio API Error: ${res.status} - ${body.slice(0, 300)}`,
        );

        // Handle server overload (503): honor Retry-After header
        if (res.status === 503) {
          const retryAfter = Number(res.headers.get("Retry-After"));
          const waitSeconds = Math.min(
            Number.isFinite(retryAfter) && retryAfter > 0
              ? retryAfter
              : 2 ** retryCount,
            30,
          );
          Logger.warn(`Retrying after ${waitSeconds} seconds...`);
          retryCount++;
          await new Promise((res) => setTimeout(res, waitSeconds * 1000));
          continue;
        }

        Logger.info("Falling back to OpenCode agent...");
        return opencodeAgentFallbackRequest({
          instruction,
          prompt,
          body: additionalBody,
        });
      }

      Logger.debug(
        `Response received from LM Studio API after ${Math.round((Date.now() - start) / 1000)} seconds`,
      );

      const data: unknown = await res.json().catch(() => null);
      const dataStr = JSON.stringify(data);

      // Check for content policy violations
      if (
        dataStr.includes("PROHIBITED_CONTENT") ||
        dataStr.includes("content_policy_violation")
      ) {
        if (appConfig.skipProhibitedContent) {
          throw new ProhibitedContentError();
        }
        return opencodeAgentFallbackRequest({
          instruction,
          prompt,
          body: additionalBody,
        });
      }

      const content = (
        data as {
          choices?: Array<{
            message?: {
              content?: string | Array<{ text?: string }> | null;
            };
          }>;
        }
      )?.choices?.at(0)?.message?.content;
      if (typeof content === "string") {
        responseText = content;
      } else if (Array.isArray(content)) {
        // Multi-part content — concatenate the text parts
        responseText = content.map((part) => part.text ?? "").join("");
      } else {
        responseText = "";
      }
      if (!responseText) {
        Logger.error(`No content returned in choice`);
        Logger.error(`Response: ${dataStr}`);
        continue;
      }
    } catch (e) {
      if (e instanceof ProhibitedContentError || e instanceof HighDemandError) {
        throw e;
      }
      // Network-level failure — the local server may be down or busy
      Logger.error(
        `Request to LM Studio API failed after ${Math.round((Date.now() - start) / 1000)} seconds`,
      );
      Logger.error(e);
      return opencodeAgentFallbackRequest({
        instruction,
        prompt,
        body: additionalBody,
      });
    }

    // Some models wrap output in markdown code fences — strip them
    // Regex breakdown:
    // [\{\[\<] : Find the first {, [, or <
    // .* : Match everything in between (greedily)
    // [\}\]\>] : Find the last }, ], or >
    const match = responseText.match(/([\{\[\<].*[\}\]\>])/s);
    if (match) {
      responseText = match[0];
    }
    responseText = responseText.replaceAll("`", "");

    return responseText;
  }
}
