import { execSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { appConfig, appRoot } from "../config";
import { HighDemandError, ProhibitedContentError } from "./errors";
import { Logger } from "./logger";
import { ensureTempDir } from "./temp";
import type { AIRequest } from "./types";

const ioDir = join(appRoot, ".temp");
const instructionPath = join(ioDir, "INSTRUCTION.md");
const promptPath = join(ioDir, "PROMPT.md");
const outputPath = join(ioDir, "output.txt");

export async function opencodeAgentFallbackRequest({
  instruction,
  prompt,
  body: additionalBody,
}: AIRequest) {
  mkdirSync(ioDir, { recursive: true });
  writeFileSync(
    instructionPath,
    [
      "You are operating in api-fallback-handler mode.",
      "CRITICAL: Do NOT output the result as text in the chat. You MUST use the Write tool to save your complete output directly to the file .temp/output.txt (always overwrite). Do NOT use echo, cat, or any other method — use the Write tool only.",
      "",
      ...instruction.split("\n").map((line) => line.trim()),
    ].join("\n"),
  );
  writeFileSync(
    promptPath,
    [
      "You are operating in api-fallback-handler mode.",
      "CRITICAL: Do NOT output the result as text in the chat. You MUST use the Write tool to save your complete output directly to the file .temp/output.txt (always overwrite). Do NOT use echo, cat, or any other method — use the Write tool only.",
      "",
      ...prompt.split("\n").map((line) => line.trim()),
      "",
      additionalBody
        ? `<reponse_format>\n${JSON.stringify(additionalBody, null, 2)}\n</reponse_format>`
        : "Output must be in HTML format with SAME number of lines as <original_text>",
    ].join("\n"),
  );
  writeFileSync(outputPath, "(empty)");
  let retryCount = 0;
  while (true) {
    try {
      const command = `opencode run "Act as api-fallback-handler agent. Read .temp/PROMPT.md and follow its instructions. You MUST use the Write tool to save your complete output to .temp/output.txt. Do NOT output text in chat." --auto --model ${appConfig.model.opencode} --agent api-fallback-handler`;
      execSync(command, {
        cwd: appRoot,
        stdio: "inherit",
        timeout: 1000 * 60 * 10,
        killSignal: "SIGKILL",
      });
      if (additionalBody) {
        const output = readFileSync(outputPath, "utf-8");
        if (!output) {
          writeFileSync(outputPath, JSON.stringify({}, null, 2));
        }
      }
    } catch {}
    const output = readFileSync(outputPath, "utf-8");
    if (output === "(empty)") {
      Logger.error(
        `OpenCode returned empty output. Retrying OpenCode request...`,
      );
      retryCount++;
      if (retryCount > 3) {
        Logger.error(
          `OpenCode returned empty output after 3 retries. Exiting.`,
        );
        rmSync(instructionPath);
        rmSync(promptPath);
        rmSync(outputPath);
        throw new HighDemandError();
      }
      continue;
    }
    rmSync(instructionPath);
    rmSync(promptPath);
    rmSync(outputPath);
    return output;
  }
}

// ── OpenCode Console API ──
//
// OpenCode Console (https://opencode.ai/console/models) as a gateway: one
// OPENCODE_API_KEY reaches Console's own catalog plus every provider connected
// to the workspace, forwarded by Console. Selection is `appConfig.model.opencode`
// in `<provider>/<model>` form (same as `opencode models` prints):
//
//   opencode/<model>            → built-in catalog, chat completions
//   <configKey>/<model>         → that connection, dialect from providerSchema
//   conn_…/<model>              → raw connection id
//   <model>                     → built-in catalog (no provider prefix)
//
// oa-compat connections speak chat completions; google connections need
// `/models/<model>:generateContent` instead (see
// https://opencode.ai/docs/console/api/providers).
const CONSOLE_ROOT = "https://opencode.ai";
const CONSOLE_API = `${CONSOLE_ROOT}/inference`;

/** The built-in connection's config key; its models live on the inference API. */
const BUILT_IN = "opencode";

// Connection metadata is stable, so keep it in-process for an hour.
const CONNECTIONS_TTL_MS = 60 * 60 * 1000;

type Connection = {
  id: string;
  configKey?: string;
  providerSchema?: string;
};

/** Where a selected model is served from, and which dialect it speaks. */
type ConsoleTarget = {
  url: string;
  model: string;
  schema: "oa-compat" | "google";
};

function getApiKey() {
  if (appConfig.opencodeAPIKeys.length === 0) {
    Logger.error("No OpenCode API keys provided in config.");
    return;
  }
  const nonExpiredKeys = appConfig.opencodeAPIKeys.filter(
    (key) => !existsSync(`.temp/${key}`),
  );
  if (nonExpiredKeys.length === 0) {
    appConfig.opencodeAPIKeys.forEach((key) => {
      if (
        Date.now() - statSync(`.temp/${key}`).ctime.getTime() >
        1000 * 60 * 60
      ) {
        rmSync(`.temp/${key}`);
        Logger.info(
          `OpenCode API key ${key.slice(0, 8)}... has been reset and is now available for use.`,
        );
      }
    });
    Logger.error(
      "All OpenCode API keys have been used up. Please add more keys to config.",
    );
    return;
  }
  return nonExpiredKeys[Math.floor(Math.random() * nonExpiredKeys.length)];
}

// ── Discovery (adapted from shumiq-group/apps api/services/ai/opencode.ts) ──

/**
 * Every provider connection in the workspace, each with its config key and API
 * dialect. Throws on failure — a stale index must not be cached as "no
 * connections".
 */
async function listConnections(apiKey: string): Promise<Connection[]> {
  const res = await fetch(`${CONSOLE_ROOT}/console/api/providers`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    // Bounded: this runs on the request path, and a stalled console API would
    // otherwise block every AI completion in the process.
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok)
    throw new Error(`opencode connections API returned ${res.status}`);
  const connections = (await res.json().catch(() => null)) as
    Connection[] | null;
  if (!Array.isArray(connections)) {
    throw new Error("opencode connections API returned an unexpected body");
  }
  return connections;
}

let cache: { at: number; byKey: Map<string, Connection> } | null = null;

/** Connection by config key (or raw id), refreshed hourly. */
async function connectionIndex(
  apiKey: string,
): Promise<Map<string, Connection>> {
  if (cache && Date.now() - cache.at < CONNECTIONS_TTL_MS) return cache.byKey;
  const byKey = new Map<string, Connection>();
  try {
    for (const connection of await listConnections(apiKey)) {
      if (connection.configKey) byKey.set(connection.configKey, connection);
      byKey.set(connection.id, connection);
    }
  } catch (err) {
    Logger.warn(
      `opencode: connection lookup failed — ${err instanceof Error ? err.message : String(err)}`,
    );
    throw err;
  }
  cache = { at: Date.now(), byKey };
  return byKey;
}

/** Splits `<provider>/<model>`; a bare value is a Console model. */
function parseSelection(selection: string): {
  provider?: string;
  model: string;
} {
  const slash = selection.indexOf("/");
  if (slash === -1) return { model: selection };
  return {
    provider: selection.slice(0, slash),
    model: selection.slice(slash + 1),
  };
}

/**
 * Resolves the config selection to the endpoint that serves it. Throws when
 * the connection is unknown, so the caller can fall back instead of silently
 * calling the wrong model.
 */
async function resolveTarget(
  selection: string,
  apiKey: string,
): Promise<ConsoleTarget> {
  const { provider, model: rawModel } = parseSelection(selection.trim());
  // shortcut: `#high` etc. is the CLI variant syntax (`model#variant`), not
  // part of the API model id — strip it; revisit if a model id ever needs `#`.
  const model = rawModel.split("#")[0] ?? rawModel;

  if (!provider || provider === BUILT_IN) {
    return {
      url: `${CONSOLE_API}/openai/v1/chat/completions`,
      model,
      schema: "oa-compat",
    };
  }

  const connection = (await connectionIndex(apiKey)).get(provider);
  if (!connection) throw new Error(`unknown opencode connection: ${provider}`);

  if (connection.providerSchema === "google") {
    return {
      url: `${CONSOLE_API}/custom/${connection.id}/models/${model}:generateContent`,
      model,
      schema: "google",
    };
  }

  // shortcut: only google vs oa-compat are handled; any other dialect is
  // assumed oa-compat — add a branch here when such a connection is selected.
  return {
    url: `${CONSOLE_API}/custom/${connection.id}/chat/completions`,
    model,
    schema: "oa-compat",
  };
}

export async function opencodeRequest({
  instruction,
  prompt,
  body: additionalBody,
}: AIRequest) {
  ensureTempDir();

  let target: ConsoleTarget;
  try {
    const lookupKey = getApiKey();
    if (!lookupKey) {
      Logger.info(
        "No available OpenCode API keys. Falling back to OpenCode agent...",
      );
      return opencodeAgentFallbackRequest({
        instruction,
        prompt,
        body: additionalBody,
      });
    }
    target = await resolveTarget(appConfig.model.opencode, lookupKey);
  } catch (e) {
    Logger.error(
      `Failed to resolve OpenCode model ${appConfig.model.opencode}: ${e instanceof Error ? e.message : String(e)}. Falling back to OpenCode agent...`,
    );
    return opencodeAgentFallbackRequest({
      instruction,
      prompt,
      body: additionalBody,
    });
  }

  // Loop to retry on 503 errors, which indicate the model is overloaded
  let retryCount = 0;
  while (true) {
    Logger.debug(`Sending request to OpenCode API (${target.model})`);
    const start = Date.now();
    const apiKey = getApiKey();
    if (!apiKey) {
      Logger.info(
        "No available OpenCode API keys. Falling back to OpenCode agent...",
      );
      return opencodeAgentFallbackRequest({
        instruction,
        prompt,
        body: additionalBody,
      });
    }

    let responseText: string;
    try {
      const res = await fetch(target.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(
          target.schema === "google"
            ? {
                contents: [{ parts: [{ text: prompt }] }],
                systemInstruction: { parts: [{ text: instruction }] },
                safetySettings: [
                  {
                    category: "HARM_CATEGORY_HARASSMENT",
                    threshold: "BLOCK_NONE",
                  },
                  {
                    category: "HARM_CATEGORY_HATE_SPEECH",
                    threshold: "BLOCK_NONE",
                  },
                  {
                    category: "HARM_CATEGORY_SEXUALLY_EXPLICIT",
                    threshold: "BLOCK_NONE",
                  },
                  {
                    category: "HARM_CATEGORY_DANGEROUS_CONTENT",
                    threshold: "BLOCK_NONE",
                  },
                ],
                // Merge REST-style generationConfig overrides (e.g. responseMimeType, responseSchema)
                generationConfig: {
                  temperature: 1.0,
                  ...(additionalBody as { generationConfig?: object })
                    ?.generationConfig,
                },
              }
            : (() => {
                const chatRequest: Record<string, unknown> = {
                  model: target.model,
                  messages: [
                    { role: "system", content: instruction },
                    { role: "user", content: prompt },
                  ],
                  temperature: 1.0,
                  stream: false,
                };
                // Apply additional body params (e.g. responseFormat). The
                // Gemini-shaped generationConfig is google-dialect only —
                // don't leak it into a chat-completions request.
                const { generationConfig: _generationConfig, ...rest } =
                  (additionalBody ?? {}) as Record<string, unknown>;
                Object.assign(chatRequest, rest);
                return chatRequest;
              })(),
        ),
        signal: AbortSignal.timeout(1000 * 60 * 60),
      });

      if (!res.ok) {
        const body = await res.text().catch(() => "");
        Logger.debug(
          `Response received from OpenCode API with status ${res.status} after ${Math.round((Date.now() - start) / 1000)} seconds`,
        );
        Logger.error(
          `OpenCode API Error: ${res.status} - ${body.slice(0, 300)}`,
        );

        // Handle server overload (503): honor Retry-After header
        if (res.status === 503) {
          const retryAfter = Number(res.headers.get("Retry-After"));
          const waitSeconds =
            Number.isFinite(retryAfter) && retryAfter > 0
              ? retryAfter
              : 2 ** retryCount;
          Logger.warn(`Retrying after ${waitSeconds} seconds...`);
          retryCount++;
          if (retryCount > 5) {
            if (appConfig.skipHighDemand) throw new HighDemandError();
            return opencodeAgentFallbackRequest({
              instruction,
              prompt,
              body: additionalBody,
            });
          }
          await new Promise((res) => setTimeout(res, waitSeconds * 1000));
          continue;
        }

        // Handle rate limit (429) with key rotation
        if (res.status === 429) {
          Logger.error(
            "OpenCode API key rate limit reached. Marking current key as used and retrying with next key...",
          );
          writeFileSync(`.temp/${apiKey}`, "used");
          await new Promise((res) => setTimeout(res, 5000));
          continue;
        }

        process.exit(1);
      }

      Logger.debug(
        `Response received from OpenCode API after ${Math.round((Date.now() - start) / 1000)} seconds`,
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

      if (target.schema === "google") {
        const parts = (
          data as {
            candidates?: Array<{
              content?: { parts?: Array<{ text?: string }> };
            }>;
          }
        )?.candidates?.at(0)?.content?.parts;
        responseText = (parts ?? []).map((part) => part.text ?? "").join("");
        if (!responseText) {
          Logger.error(`No text returned`);
          Logger.error(`Response text: ${dataStr}`);
          continue;
        }
      } else {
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
      }
    } catch (e) {
      if (e instanceof ProhibitedContentError || e instanceof HighDemandError) {
        throw e;
      }
      // Network-level failure or unexpected client error
      Logger.error(
        `Request to OpenCode API failed after ${Math.round((Date.now() - start) / 1000)} seconds`,
      );
      Logger.error(e);
      process.exit(1);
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
