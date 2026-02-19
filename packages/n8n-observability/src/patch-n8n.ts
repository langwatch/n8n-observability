import { createRequire } from "module";
import fs from "fs";
import path from "path";
import { getLangWatchTracer } from "langwatch";
import { SemConvAttributes, SpanType, spanTypes } from "langwatch/observability";
import {
  AttributeValue,
  SpanStatusCode,
  type Exception,
} from "@opentelemetry/api";
import { flatten } from "flat";
import type { IExecuteData, INodeExecutionData } from "n8n-workflow";

type AnyFunction = (...args: unknown[]) => unknown;

type WorkflowMeta = { id?: string; name?: string };

type WorkflowExecutePatchable = {
  processRunExecutionData?: AnyFunction;
  processRunData?: AnyFunction;
  runNode?: AnyFunction;
};

type WorkflowExecuteInstance = {
  workflow?: WorkflowMeta;
};

const patchedFunctions = new WeakSet<AnyFunction>();

export async function applyPatches(): Promise<void> {
  // Track if any patch attempt succeeded; avoid early returns so we can patch the exact instance n8n uses
  let patchedAny = false;

  // First, try patching relative to the n8n main module entry (most reliable to match running instance)
  try {
    const localRequire = makeLocalRequire();
    const n8nEntry = localRequire.resolve("n8n");
    const requireFromN8n = createRequire(n8nEntry);
    const resolvedCorePath = requireFromN8n.resolve("n8n-core");

    debug(`Attempting to patch via n8n entry: ${resolvedCorePath}`);

    const coreFromN8n = requireFromN8n("n8n-core");

    if (coreFromN8n && typeof coreFromN8n === "object") {
      if (patchWorkflowExecute(coreFromN8n)) patchedAny = true;
    }
  } catch (e) {
    debug("Patch via n8n entry failed:", errorMessage(e));
  }

  // Second, try to find n8n installation and patch it directly
  const n8nPaths = [
    // Common global locations
    "/usr/local/lib/node_modules/n8n",
    "/usr/lib/node_modules/n8n",
    // From CLI path
    process.argv?.[1] ? path.resolve(process.argv[1], "..", "..") : null,
    // Current working directory
    path.resolve(process.cwd(), "node_modules", "n8n"),
    path.resolve(process.cwd(), "..", "node_modules", "n8n"),
  ].filter((p): p is string => Boolean(p));

  for (const n8nPath of n8nPaths) {
    try {
      if (fs.existsSync(path.join(n8nPath, "package.json"))) {
        const packageJson = JSON.parse(
          fs.readFileSync(path.join(n8nPath, "package.json"), "utf8")
        );
        if (packageJson.name === "n8n") {
          debug(`Found n8n installation at: ${n8nPath}`);

          // Try to patch n8n directly using the specific dist/index.js file
          try {
            const n8nIndexPath = path.join(n8nPath, "dist", "index.js");
            if (fs.existsSync(n8nIndexPath)) {
              const n8nModule = await import(n8nIndexPath);
              if (n8nModule && typeof n8nModule === "object") {
                debug(`Attempting to patch n8n directly from: ${n8nIndexPath}`);
                debug(`n8n module keys:`, Object.keys(n8nModule));

                // Try to patch the main module
                if (patchWorkflowExecute(n8nModule)) {
                  return;
                }

                // Try to patch the default export
                if (
                  n8nModule.default &&
                  typeof n8nModule.default === "object"
                ) {
                  debug(
                    `Trying default export, keys:`,
                    Object.keys(n8nModule.default)
                  );
                  if (patchWorkflowExecute(n8nModule.default)) {
                    return;
                  }
                }
              }
            }
          } catch (e) {
            debug(
              `Failed to patch n8n directly from ${n8nPath}/dist/index.js:`,
              errorMessage(e)
            );
          }

          // Try to find WorkflowExecute in n8n-core
          // Look for n8n-core/dist/execution-engine/workflow-execute.js
          const workflowExecutePaths = [
            path.join(
              n8nPath,
              "node_modules",
              "n8n-core",
              "dist",
              "execution-engine",
              "workflow-execute.js"
            ),
            path.join(
              n8nPath,
              "..",
              "node_modules",
              "n8n-core",
              "dist",
              "execution-engine",
              "workflow-execute.js"
            ),
            path.join(
              n8nPath,
              "..",
              "..",
              "node_modules",
              "n8n-core",
              "dist",
              "execution-engine",
              "workflow-execute.js"
            ),
            path.join(
              n8nPath,
              "node_modules",
              "n8n-core",
              "dist",
              "execution-engine",
              "workflow-execute.mjs"
            ),
            path.join(
              n8nPath,
              "..",
              "node_modules",
              "n8n-core",
              "dist",
              "execution-engine",
              "workflow-execute.mjs"
            ),
            path.join(
              n8nPath,
              "..",
              "..",
              "node_modules",
              "n8n-core",
              "dist",
              "execution-engine",
              "workflow-execute.mjs"
            ),
            // Also try the main n8n-core index
            path.join(n8nPath, "node_modules", "n8n-core", "dist", "index.js"),
            path.join(
              n8nPath,
              "..",
              "node_modules",
              "n8n-core",
              "dist",
              "index.js"
            ),
            path.join(
              n8nPath,
              "..",
              "..",
              "node_modules",
              "n8n-core",
              "dist",
              "index.js"
            ),
            // Try lib directory
            path.join(
              n8nPath,
              "node_modules",
              "n8n-core",
              "lib",
              "execution-engine",
              "workflow-execute.js"
            ),
            path.join(
              n8nPath,
              "..",
              "node_modules",
              "n8n-core",
              "lib",
              "execution-engine",
              "workflow-execute.js"
            ),
            path.join(
              n8nPath,
              "..",
              "..",
              "node_modules",
              "n8n-core",
              "lib",
              "execution-engine",
              "workflow-execute.js"
            ),
          ];

          for (const corePath of workflowExecutePaths) {
            try {
              debug(
                `Checking path: ${corePath}, exists: ${fs.existsSync(corePath)}`
              );

              if (fs.existsSync(corePath)) {
                debug(`Trying to import WorkflowExecute from: ${corePath}`);
                const core = await import(corePath);
                if (core && typeof core === "object") {
                  debug(`Successfully imported from: ${corePath}`);
                  if (patchWorkflowExecute(core)) {
                    patchedAny = true;
                  }
                }
              }
            } catch (e) {
              debug(`Failed to load from ${corePath}:`, errorMessage(e));
            }
          }

          // Try to find n8n-core in pnpm structure
          const pnpmPaths = [
            path.join(n8nPath, "node_modules", ".pnpm"),
            path.join(n8nPath, "..", ".pnpm"),
            path.join(n8nPath, "..", "..", ".pnpm"),
          ];

          for (const pnpmPath of pnpmPaths) {
            if (fs.existsSync(pnpmPath)) {
              try {
                const pnpmDirs = fs.readdirSync(pnpmPath);
                const n8nCoreDir = pnpmDirs.find((dir) =>
                  dir.includes("n8n-core@")
                );
                if (n8nCoreDir) {
                  debug(`Found n8n-core directory: ${n8nCoreDir}`);
                  const corePath = path.join(
                    pnpmPath,
                    n8nCoreDir,
                    "node_modules",
                    "n8n-core"
                  );
                  const workflowExecutePath = path.join(
                    corePath,
                    "dist",
                    "execution-engine",
                    "workflow-execute.js"
                  );
                  debug(
                    `Checking workflow-execute path: ${workflowExecutePath}, exists: ${fs.existsSync(workflowExecutePath)}`
                  );
                  if (fs.existsSync(workflowExecutePath)) {
                    const core = await import(workflowExecutePath);
                    if (core && typeof core === "object") {
                      debug(`Found WorkflowExecute at: ${workflowExecutePath}`);
                      if (patchWorkflowExecute(core)) {
                        patchedAny = true;
                      }
                    }
                  }
                }
              } catch (e) {
                debug(
                  `Failed to search pnpm path ${pnpmPath}:`,
                  errorMessage(e)
                );
              }
            }
          }

          // Try to find n8n-core package in node_modules
          const nodeModulesPaths = [
            path.join(n8nPath, "node_modules", "n8n-core"),
            path.join(n8nPath, "..", "node_modules", "n8n-core"),
            path.join(n8nPath, "..", "..", "node_modules", "n8n-core"),
          ];

          for (const corePath of nodeModulesPaths) {
            try {
              if (fs.existsSync(corePath)) {
                const coreIndexPath = path.join(corePath, "dist", "index.js");
                if (fs.existsSync(coreIndexPath)) {
                  debug(`Trying to import n8n-core from: ${coreIndexPath}`);
                  const core = await import(coreIndexPath);
                  if (core && typeof core === "object") {
                    debug(
                      `Successfully imported n8n-core from: ${coreIndexPath}`
                    );
                    if (patchWorkflowExecute(core)) {
                      patchedAny = true;
                    }
                  }
                }
              }
            } catch (e) {
              debug(
                `Failed to load n8n-core from ${corePath}:`,
                errorMessage(e)
              );
            }
          }
        }
      }
    } catch (e) {
      debug(`Failed to check n8n path ${n8nPath}:`, errorMessage(e));
    }
  }

  // Third, try direct approach as fallback
  try {
    try {
      const resolved = makeLocalRequire().resolve("n8n-core");
      debug("Dynamic import resolving to:", resolved);
    } catch {}
    const core = await import("n8n-core");
    if (core && typeof core === "object") {
      debug("Found n8n-core via dynamic import");
      if (patchWorkflowExecute(core)) {
        patchedAny = true;
      }
    }
  } catch (e) {
    debug("Dynamic import of n8n-core failed:", errorMessage(e));
  }

  // Fourth, try require as fallback
  try {
    const req = makeLocalRequire();
    debug("Require resolving to:", req.resolve("n8n-core"));
    const core = req("n8n-core");
    if (core && typeof core === "object") {
      debug("Found n8n-core via require");
      if (patchWorkflowExecute(core)) {
        patchedAny = true;
      }
    }
  } catch (e) {
    debug("Require of n8n-core failed:", errorMessage(e));
  }

  if (!patchedAny) {
    console.warn(
      "No n8n-core instance patched, so observability has not been enabled. Set N8N_OTEL_DEBUG=1 for more details."
    );
  }
}

function patchWorkflowExecute(core: unknown): boolean {
  const WorkflowExecute =
    core && typeof core === "object" && "WorkflowExecute" in core
      ? (core as { WorkflowExecute?: unknown }).WorkflowExecute
      : void 0;

  if (
    !WorkflowExecute ||
    typeof (WorkflowExecute as { prototype?: unknown }).prototype !== "object"
  ) {
    debug(
      "[@langwatch/n8n-observability] WorkflowExecute missing in this module"
    );
    return false;
  }

  const tracer = getLangWatchTracer("langwatch.n8n");
  const proto = (WorkflowExecute as { prototype: WorkflowExecutePatchable })
    .prototype;

  for (const name of ["processRunExecutionData", "processRunData"] as const) {
    const current = proto?.[name];
    if (!isFunction(current) || patchedFunctions.has(current)) continue;

    proto[name] = function (...args: unknown[]) {
      const self = this as unknown as WorkflowExecuteInstance;
      const workflow: WorkflowMeta =
        (args?.[0] as WorkflowMeta) ?? self?.workflow ?? {};

      debug(
        `[PATCH] ${name} called for workflow: ${workflow?.id || "unknown"}`
      );

      return tracer.withActiveSpan(
        `${workflow?.name ?? "Unnamed workflow"}`,
        {
          attributes: {
            "n8n.workflow.id": workflow?.id ?? "",
            "n8n.workflow.name": workflow?.name ?? "",
            "langwatch.span.type": "workflow" satisfies SpanType,
          },
        },
        async (span) => {
          debug(`[PATCH] Created workflow span: ${name || "unknown"}`);
          try {
            // Attempt to capture chat trigger from the WorkflowExecute instance
            const selfChat = extractChatMessagesFromObject(self);
            if (Array.isArray(selfChat) && selfChat.length > 0) {
              span.setInput("chat_messages", selfChat);
            }

            const res: unknown = await current.apply(this, args);
            const err = (
              res as { data?: { resultData?: { error?: unknown } } } | undefined
            )?.data?.resultData?.error;
            if (err) {
              span.recordException(toException(err));
              span.setStatus({
                code: SpanStatusCode.ERROR,
                message: errorMessage(err),
              });
            }
            return res;
          } catch (err) {
            debug(`[PATCH] ${name} threw: ${errorMessage(err)}`);
            span.recordException(toException(err));
            span.setStatus({
              code: SpanStatusCode.ERROR,
              message: errorMessage(err),
            });
            throw err;
          } finally {
            span.end();
          }
        }
      );
    };

    patchedFunctions.add(proto[name] as AnyFunction);
    debug("patched root:", name);
  }

  for (const name of ["runNode"] as const) {
    const current = proto?.[name];
    if (!isFunction(current) || patchedFunctions.has(current)) continue;

    proto[name] = async function (...args: unknown[]) {
      const self = this;
      const workflowArg = args[0] as WorkflowMeta | undefined;
      const executionData = args[1] as IExecuteData | undefined;
      const runIndex = args[3] as number | undefined;

      const node = executionData?.node ?? {};
      const nodeName = (node as { name?: string })?.name ?? "";
      const nodeType = (node as { type?: string })?.type ?? "";

      debug(`[PATCH] ${name} called for node: ${nodeName} (${nodeType})`);

      if (!shouldIncludeNode(nodeName, nodeType)) {
        debug(`[PATCH] Skipping node ${nodeName} due to filtering`);
        return current.apply(this, args);
      }

      const workflowMeta = workflowArg ?? {};
      const attributes: SemConvAttributes = {
        "n8n.workflow.id": workflowMeta.id ?? "unknown",
      };

      const flattenedNode = flatten(node as Record<string, unknown>, {
        delimiter: ".",
      }) as Record<string, unknown>;
      for (const [key, value] of Object.entries(flattenedNode)) {
        attributes[`n8n.node.${key}`] = toAttrValue(value);
      }

      // LangWatch + OpenTelemetry GenAI semantic attributes (pre-execution)
      const spanType = classifySpanType(nodeType, nodeName);
      if (spanType) attributes["langwatch.span.type"] = spanType;
      if (spanType === "llm") attributes["langwatch.streaming"] = false;

      const preModel = findModelInInputs(executionData);
      if (preModel?.system) attributes["gen_ai.system"] = preModel.system;
      if (preModel?.model) attributes["gen_ai.request.model"] = preModel.model;

      if (!preModel?.model && spanType === "llm") {
        const connectedModel = findConnectedModelInfo(workflowArg, nodeName);
        if (connectedModel?.system && !preModel?.system)
          attributes["gen_ai.system"] = connectedModel.system;
        if (connectedModel?.model)
          attributes["gen_ai.request.model"] = connectedModel.model;
      }

      const spanName = nodeName && nodeName.length > 0 ? nodeName : `n8n.node.execute (${name})`;
      return tracer.startActiveSpan(
        spanName,
        { attributes },
        async (span) => {
          try {
            const result: unknown = await current.apply(this, args);

            if (
              process.env.N8N_OTEL_CAPTURE_INPUT !== "false" &&
              typeof runIndex === "number"
            ) {
              const outRaw = (result as { data?: unknown[] } | undefined)
                ?.data?.[runIndex];
              if (Array.isArray(outRaw)) {
                let chatOutputSet = false;
                if (classifySpanType(nodeType, nodeName) === "llm") {
                  const assistantText = extractAssistantTextFromOutRaw(outRaw as Array<INodeExecutionData | undefined>);
                  if (assistantText && typeof assistantText === "string") {
                    const chat = [{ role: "assistant", content: assistantText }];
                    span.setOutput("chat_messages", chat);
                    chatOutputSet = true;
                  }
                }

                if (!chatOutputSet) {
                  const finalJson = (
                    outRaw as Array<INodeExecutionData | undefined>
                  ).map((item) => item?.json);
                  const s = safeJSON(finalJson);
                  if (s) span.setOutput(s);
                }

                // Token usage extraction and metrics
                if (classifySpanType(nodeType, nodeName) === "llm") {
                  let tokenUsage = extractTokenUsage(outRaw as Array<INodeExecutionData | undefined>);
                  if (!tokenUsage) {
                    const connInfo = findConnectedModelInfo(workflowArg, nodeName);
                    if (connInfo?.connectedNodeName) {
                      tokenUsage = extractTokenUsageFromSubNode(self, connInfo.connectedNodeName);
                    }
                  }
                  if (tokenUsage) {
                    span.setMetrics({
                      promptTokens: tokenUsage.promptTokens,
                      completionTokens: tokenUsage.completionTokens,
                    });
                  }
                }

                // Post-execution enrichment: map prompt/evaluation info and model from outputs
                const firstJson = (outRaw as Array<INodeExecutionData | undefined>)[0]?.json as
                  | Record<string, unknown>
                  | undefined;

                if (firstJson && typeof firstJson === "object") {
                  const compiled =
                    (firstJson["compiledPrompt"] as Record<string, unknown> | undefined) ??
                    (firstJson["prompt"] as Record<string, unknown> | undefined);

                  const extraAttrs: SemConvAttributes = {};

                  if (compiled && typeof compiled === "object") {
                    Object.assign(
                      extraAttrs,
                      extractPromptAttributesFromCompiled(compiled)
                    );
                    const pm = parseModelString(
                      (compiled as Record<string, unknown>)["model"]
                    );
                    if (pm.system) extraAttrs["gen_ai.system"] = pm.system;
                    if (pm.model) extraAttrs["gen_ai.request.model"] = pm.model;
                  }

                  if (classifySpanType(nodeType, nodeName) === "evaluation") {
                    const p = (node as { parameters?: Record<string, unknown> })
                      ?.parameters;
                    if (p) {
                      extraAttrs["langwatch.evaluation.custom"] = toAttrValue({
                        datasetSlug: p["datasetSlug"],
                        evaluatorId: p["evaluatorId"],
                        name: p["name"],
                        asGuardrail: p["asGuardrail"],
                        format: p["format"],
                      });
                    }
                  }

                  // OTel GenAI semantic convention attributes for token usage
                  if (classifySpanType(nodeType, nodeName) === "llm") {
                    let tokenUsage = extractTokenUsage(outRaw as Array<INodeExecutionData | undefined>);
                    if (!tokenUsage) {
                      const connInfo = findConnectedModelInfo(workflowArg, nodeName);
                      if (connInfo?.connectedNodeName) {
                        tokenUsage = extractTokenUsageFromSubNode(self, connInfo.connectedNodeName);
                      }
                    }
                    if (tokenUsage?.promptTokens !== undefined)
                      extraAttrs["gen_ai.usage.input_tokens"] = tokenUsage.promptTokens;
                    if (tokenUsage?.completionTokens !== undefined)
                      extraAttrs["gen_ai.usage.output_tokens"] = tokenUsage.completionTokens;
                  }

                  if (Object.keys(extraAttrs).length) {
                    span.setAttributes(extraAttrs);
                  }
                }
              }
            }

            if (process.env.N8N_OTEL_CAPTURE_INPUT !== "false") {
              const main0 = executionData?.data?.main?.[0];
              if (Array.isArray(main0)) {
                let chatInputSet = false;
                if (classifySpanType(nodeType, nodeName) === "llm") {
                  const chatMessages = extractChatMessagesFromInputs(main0 as Array<INodeExecutionData | undefined>);
                  if (Array.isArray(chatMessages) && chatMessages.length > 0) {
                    span.setInput("chat_messages", chatMessages);
                    chatInputSet = true;
                  }
                }

                if (!chatInputSet) {
                  const inputData = (
                    main0 as Array<INodeExecutionData | undefined>
                  ).map((d) => d?.json);

                  const si = safeJSON(inputData);
                  if (si) span.setInput(si);
                }
              }
            }

            return result;
          } catch (err) {
            debug(`[PATCH] ${name} threw: ${errorMessage(err)}`);
            span.recordException(toException(err));
            span.setStatus({
              code: SpanStatusCode.ERROR,
              message: errorMessage(err),
            });
            throw err;
          } finally {
            span.end();
          }
        }
      );
    };

    patchedFunctions.add(proto[name] as AnyFunction);
    debug("patched node:", name);
  }

  debug("Successfully patched WorkflowExecute");
  return true;
}

function makeLocalRequire(): NodeJS.Require {
  try {
    // Works in ESM builds
    const meta = import.meta as unknown as { url?: string };
    const url = meta?.url;
    if (url && typeof url === "string" && url.length > 0)
      return createRequire(url);
  } catch {}

  // Fallbacks for CJS builds
  const g = globalThis as unknown as { __filename?: string };
  const filename =
    typeof g.__filename === "string" && g.__filename.length > 0
      ? g.__filename
      : void 0;

  if (filename) return createRequire(filename);

  return createRequire(process.cwd());
}

const debug = (...args: unknown[]) =>
  process.env.N8N_OTEL_DEBUG &&
  console.log("[@langwatch/n8n-observability]", ...args);

function csvSet(name: string): Set<string> {
  return new Set(
    (process.env[name] || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

function shouldIncludeNode(nodeName: string, nodeType: string): boolean {
  const include = csvSet("N8N_OTEL_NODE_INCLUDE");
  const exclude = csvSet("N8N_OTEL_NODE_EXCLUDE");

  if (exclude.size && (exclude.has(nodeName) || exclude.has(nodeType)))
    return false;
  if (include.size && !(include.has(nodeName) || include.has(nodeType)))
    return false;

  return true;
}

function safeJSON(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return void 0;
  }
}

function toAttrValue(value: unknown): AttributeValue {
  if (value === null || value === void 0) return "";
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  )
    return value;

  const s = safeJSON(value);
  return s ?? String(value);
}

function toException(err: unknown): Exception {
  if (err instanceof Error || typeof err === "string") return err;
  const msg = safeJSON(err) ?? String(err);
  return { message: msg };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isFunction(value: unknown): value is AnyFunction {
  return typeof value === "function";
}

// --- Helpers for LangWatch + GenAI semantic conventions ---
type ChatMessage = { role: "system" | "user" | "assistant" | string; content: string };

function extractAssistantTextFromOutRaw(
  outRaw: Array<INodeExecutionData | undefined>
): string | undefined {
  for (const item of outRaw) {
    const json = item?.json as Record<string, unknown> | undefined;
    if (!json) continue;
    // Common shapes in n8n LangChain LLM node output
    const text =
      (json["text"] as string | undefined) ||
      (json["output_text"] as string | undefined) ||
      (json["response"] as string | undefined) ||
      (json["content"] as string | undefined);
    if (typeof text === "string" && text.length > 0) return text;
  }
}

type TokenUsage = {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
};

function extractTokenUsage(
  outRaw: Array<INodeExecutionData | undefined>
): TokenUsage | undefined {
  for (const item of outRaw) {
    const json = item?.json as Record<string, unknown> | undefined;
    if (!json) continue;

    const flat = flatten(json, { delimiter: "." }) as Record<string, unknown>;

    // LangChain camelCase (Anthropic & OpenAI in n8n), including Responses API estimate variant
    const lcPrompt = toNum(flat["tokenUsage.promptTokens"])
      ?? toNum(flat["tokenUsageEstimate.promptTokens"]);
    const lcCompletion = toNum(flat["tokenUsage.completionTokens"])
      ?? toNum(flat["tokenUsageEstimate.completionTokens"]);
    const lcTotal = toNum(flat["tokenUsage.totalTokens"])
      ?? toNum(flat["tokenUsageEstimate.totalTokens"]);
    if (lcPrompt !== undefined || lcCompletion !== undefined) {
      return { promptTokens: lcPrompt, completionTokens: lcCompletion, totalTokens: lcTotal };
    }

    // OpenAI raw API snake_case
    const oaiPrompt = toNum(flat["usage.prompt_tokens"]);
    const oaiCompletion = toNum(flat["usage.completion_tokens"]);
    const oaiTotal = toNum(flat["usage.total_tokens"]);
    if (oaiPrompt !== undefined || oaiCompletion !== undefined) {
      return { promptTokens: oaiPrompt, completionTokens: oaiCompletion, totalTokens: oaiTotal };
    }

    // Anthropic raw API
    const anthInput = toNum(flat["usage.input_tokens"]);
    const anthOutput = toNum(flat["usage.output_tokens"]);
    if (anthInput !== undefined || anthOutput !== undefined) {
      return { promptTokens: anthInput, completionTokens: anthOutput };
    }

    // Nested: llmOutput.tokenUsage.* or response.body.usage.*
    const nestedPrompt = toNum(flat["llmOutput.tokenUsage.promptTokens"])
      ?? toNum(flat["response.body.usage.prompt_tokens"]);
    const nestedCompletion = toNum(flat["llmOutput.tokenUsage.completionTokens"])
      ?? toNum(flat["response.body.usage.completion_tokens"]);
    const nestedTotal = toNum(flat["llmOutput.tokenUsage.totalTokens"])
      ?? toNum(flat["response.body.usage.total_tokens"]);
    if (nestedPrompt !== undefined || nestedCompletion !== undefined) {
      return { promptTokens: nestedPrompt, completionTokens: nestedCompletion, totalTokens: nestedTotal };
    }

    // Google Gemini
    const gemPrompt = toNum(flat["usageMetadata.promptTokenCount"]);
    const gemCompletion = toNum(flat["usageMetadata.candidatesTokenCount"]);
    const gemTotal = toNum(flat["usageMetadata.totalTokenCount"]);
    if (gemPrompt !== undefined || gemCompletion !== undefined) {
      return { promptTokens: gemPrompt, completionTokens: gemCompletion, totalTokens: gemTotal };
    }
  }
}

function toNum(v: unknown): number | undefined {
  if (typeof v === "number" && !Number.isNaN(v)) return v;
  if (typeof v === "string") {
    const n = Number(v);
    if (!Number.isNaN(n)) return n;
  }
}

function extractTokenUsageFromSubNode(
  instance: unknown,
  connectedNodeName: string
): TokenUsage | undefined {
  const self = instance as {
    runExecutionData?: {
      resultData?: {
        runData?: Record<
          string,
          Array<{ data?: Record<string, Array<Array<{ json?: unknown }>>> }>
        >;
      };
    };
  };
  const runs = self?.runExecutionData?.resultData?.runData?.[connectedNodeName];
  if (!Array.isArray(runs) || runs.length === 0) return;

  const lastRun = runs[runs.length - 1];
  if (!lastRun?.data || typeof lastRun.data !== "object") return;

  for (const connType of Object.values(lastRun.data)) {
    if (!Array.isArray(connType)) continue;
    for (const outputGroup of connType) {
      if (!Array.isArray(outputGroup)) continue;
      const result = extractTokenUsage(outputGroup as Array<INodeExecutionData | undefined>);
      if (result) return result;
    }
  }
}

// Recursively find chat trigger shape on any object (e.g., on WorkflowExecute instance)
function extractChatMessagesFromObject(obj: unknown): ChatMessage[] | undefined {
  if (!obj || typeof obj !== "object") return;

  const visited = new WeakSet<object>();
  const dfs = (o: unknown): ChatMessage[] | undefined => {
    if (!o || typeof o !== "object") return;
    const ro = o as Record<string, unknown>;
    if (visited.has(ro as object)) return;
    visited.add(ro as object);

    // Direct shape
    const sessionId = ro["sessionId"];
    const action = ro["action"];
    const chatInput = ro["chatInput"];
    if (
      typeof sessionId === "string" &&
      typeof action === "string" &&
      typeof chatInput === "string" &&
      action.toLowerCase() === "sendmessage"
    ) {
      return [{ role: "user", content: chatInput }];
    }

    // Arrays inside
    const arrayLike = ro["json"] ?? ro["payload"] ?? ro["data"] ?? ro["body"] ?? ro["items"];
    if (Array.isArray(arrayLike)) {
      for (const item of arrayLike) {
        const res = dfs(item);
        if (res?.length) return res;
      }
    }

    // Explore nested objects.
    for (const v of Object.values(ro)) {
      const res = dfs(v);
      if (res?.length) return res;
    }
  };

  return dfs(obj);
}

function extractChatMessagesFromInputs(
  main0: Array<INodeExecutionData | undefined>
): ChatMessage[] | undefined {
  // Try to locate compiledPrompt.messages or prompt.messages
  for (const item of main0) {
    const json = item?.json as Record<string, unknown> | undefined;
    if (!json) continue;
    const compiled = json["compiledPrompt"] as Record<string, unknown> | undefined;
    const prompt = json["prompt"] as Record<string, unknown> | undefined;
    const messages =
      (compiled?.["messages"] as Array<Record<string, unknown>> | undefined) ||
      (prompt?.["messages"] as Array<Record<string, unknown>> | undefined);
    if (Array.isArray(messages) && messages.length > 0) {
      const chat: ChatMessage[] = [];
      for (const m of messages) {
        const role = (m?.["role"] as string | undefined) ?? "user";
        const content = m?.["content"] as string | undefined;
        if (typeof content === "string" && content.length > 0) {
          chat.push({ role, content });
        }
      }
      if (chat.length > 0) return chat;
    }
  }
  // Fallback: look for a single user input string under common keys
  for (const item of main0) {
    const json = item?.json as Record<string, unknown> | undefined;
    if (!json) continue;
    const flat = flatten(json, { delimiter: "." }) as Record<string, unknown>;
    const userText =
      (flat["compiledPrompt.messages.1.content"] as string | undefined) ||
      (flat["prompt.messages.1.content"] as string | undefined) ||
      (flat["input"] as string | undefined) ||
      (flat["messages.1.content"] as string | undefined) ||
      (flat["request.messages.1.content"] as string | undefined) ||
      (flat["chatInput"] as string | undefined) ||
      (flat["query"] as string | undefined);
    if (typeof userText === "string" && userText.length > 0) {
      return [{ role: "user", content: userText }];
    }
  }
}
function classifySpanType(
  nodeType?: string,
  nodeName?: string
): "llm" | "prompt" | "evaluation" | undefined {
  const t = (nodeType || "").toLowerCase();
  const n = (nodeName || "").toLowerCase();

  if (t.includes("langwatchprompt") || n.includes("langwatch_prompt_retrieval"))
    return "prompt";
  if (t.includes("langwatchevaluation")) return "evaluation";
  if (t.includes(".agent") || t.includes("chainllm")) return "llm";
  if (t.includes("langchain") || t.includes("openai") || n.includes("llm"))
    return "llm";

  return void 0;
}

function parseModelString(model: unknown): { system?: string; model?: string } {
  if (typeof model !== "string" || !model) return {};
  const [system, rest] = model.split("/", 2);
  return rest
    ? { system, model: normalizeModelName(rest) }
    : { model: normalizeModelName(system) };
}

function findModelInInputs(
  executionData?: IExecuteData
): { system?: string; model?: string } | undefined {
  const main0 = executionData?.data?.main?.[0];
  if (!Array.isArray(main0)) return;

  for (const item of main0 as Array<INodeExecutionData | undefined>) {
    const json = item?.json as Record<string, unknown> | undefined;
    if (!json) continue;

    const flat = flatten(json, { delimiter: "." }) as Record<string, unknown>;
    const candidate =
      flat["compiledPrompt.model"] ??
      flat["prompt.model"] ??
      flat["model"] ??
      flat["request.model"];
    const parsed = parseModelString(candidate);
    if (parsed.system || parsed.model) return parsed;
  }
}

function findConnectedModelInfo(
  workflow: unknown,
  nodeName: string
): { system?: string; model?: string; connectedNodeName?: string } | undefined {
  const wf = workflow as {
    nodes?: Record<string, { type?: string; parameters?: Record<string, unknown> }>;
    connectionsBySourceNode?: Record<
      string,
      Record<string, Array<Array<{ node: string }>>>
    >;
  };
  if (!wf?.connectionsBySourceNode || !wf?.nodes) return;

  for (const [srcName, connTypes] of Object.entries(wf.connectionsBySourceNode)) {
    const aiLm = connTypes["ai_languageModel"];
    if (!Array.isArray(aiLm)) continue;
    for (const group of aiLm) {
      if (!Array.isArray(group)) continue;
      for (const conn of group) {
        if (conn?.node === nodeName) {
          const srcNode = wf.nodes[srcName];
          const modelParam = srcNode?.parameters?.model;
          const modelValue =
            typeof modelParam === "object" && modelParam !== null
              ? (modelParam as Record<string, unknown>)["value"]
              : modelParam;
          const system = inferProviderFromType(srcNode?.type);
          return {
            system,
            model: normalizeModelName(typeof modelValue === "string" ? modelValue : undefined),
            connectedNodeName: srcName,
          };
        }
      }
    }
  }
}

function normalizeModelName(model: string | undefined): string | undefined {
  if (!model) return;

  // Strip trailing date suffix: -YYYYMMDD
  let normalized = model.replace(/-\d{8}$/, "");

  // For Anthropic claude-* models, convert trailing major-minor to major.minor
  // e.g., claude-opus-4-6 -> claude-opus-4.6, claude-sonnet-4-5 -> claude-sonnet-4.5
  if (/^claude-/.test(normalized)) {
    normalized = normalized.replace(/-(\d+)-(\d+)$/, "-$1.$2");
  }

  return normalized;
}

function inferProviderFromType(nodeType?: string): string | undefined {
  if (!nodeType) return;
  const t = nodeType.toLowerCase();
  if (t.includes("anthropic")) return "anthropic";
  if (t.includes("openai") || t.includes("azureopenai")) return "openai";
  if (t.includes("gemini") || t.includes("google")) return "google";
  if (t.includes("mistral")) return "mistral";
  if (t.includes("ollama")) return "ollama";
  if (t.includes("groq")) return "groq";
}

function extractPromptAttributesFromCompiled(
  compiledOrPrompt: Record<string, unknown>
): SemConvAttributes {
  const out: SemConvAttributes = {};
  const id = compiledOrPrompt?.["id"];
  const handle = compiledOrPrompt?.["handle"];
  const version = compiledOrPrompt?.["version"];
  const versionId = compiledOrPrompt?.["versionId"];

  if (typeof id === "string") out["langwatch.prompt.id"] = id;
  if (typeof handle === "string") out["langwatch.prompt.handle"] = handle;

  if (typeof version === "number") out["langwatch.prompt.version.number"] = version;
  else if (typeof version === "string" && !Number.isNaN(Number(version)))
    out["langwatch.prompt.version.number"] = Number(version);

  if (typeof versionId === "string") out["langwatch.prompt.version.id"] = versionId;

  return out;
}
