import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import * as fs from "node:fs";
import * as path from "node:path";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const API_BASE = "https://context7.com/api/v2";
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

// ---------------------------------------------------------------------------
// In-memory cache (same args → cached for CACHE_TTL)
// ---------------------------------------------------------------------------

const cache = new Map<string, { data: unknown; timestamp: number }>();

function getCached(key: string): unknown | undefined {
  const entry = cache.get(key);
  if (entry && Date.now() - entry.timestamp < CACHE_TTL) return entry.data;
  cache.delete(key);
  return undefined;
}

function setCache(key: string, data: unknown): void {
  cache.set(key, { data, timestamp: Date.now() });
}

// ---------------------------------------------------------------------------
// API key resolution: env → config file in extension directory
// ---------------------------------------------------------------------------

function getApiKey(): string | null {
  // 1. Environment variable
  const envKey = process.env.CONTEXT7_API_KEY;
  if (envKey) return envKey;

  // 2. Config file alongside this extension
  try {
    const configPath = path.join(__dirname, "config.json");
    const raw = fs.readFileSync(configPath, "utf-8");
    const config = JSON.parse(raw) as { apiKey?: string };
    return config.apiKey || null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
  // -- context7_search -------------------------------------------------------

  pi.registerTool({
    name: "context7_search",
    label: "Context7 Search",
    description:
      "Search Context7 for a library's ID by name and query. " +
      "Returns matching libraries with their libraryId for use with context7_query.",
    promptSnippet: "Search Context7 for library IDs by name and query",
    promptGuidelines: [
      "Use context7_search to find the correct libraryId for a library, framework, or package before calling context7_query.",
      "Along with context7_search, use context7_query when you need up-to-date documentation for a library not in your training data.",
    ],
    parameters: Type.Object({
      libraryName: Type.String({
        description: "Library name to search for (e.g., 'next.js', 'react', 'express')",
      }),
      query: Type.String({
        description:
          "User query to rank results by relevance (e.g., 'how can i setup ssr', 'how can i configure routing with default routes')",
      }),
    }),
    renderCall(args, theme, _context) {
      let text = theme.fg("toolTitle", theme.bold("context7_search ")) + theme.fg("accent", args.libraryName);
      text += " " + theme.fg("dim", `"${args.query}"`);
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded, isPartial }, theme, _context) {
      if (isPartial) {
        return new Text(theme.fg("warning", "Searching..."), 0, 0);
      }

      const details = result.details as Record<string, unknown> | undefined;

      if (details?.isError) {
        return new Text(theme.fg("error", "✗ Search failed"), 0, 0);
      }

      const results = details?.results as Array<Record<string, unknown>> | undefined;
      if (!results || results.length === 0) {
        return new Text(theme.fg("dim", "No matching libraries found"), 0, 0);
      }

      let text = theme.fg("success", `✓ ${results.length} result(s)`);
      if (expanded) {
        for (const r of results) {
          const name = (r.name ?? r.libraryName ?? "?") as string;
          const id = (r.libraryId ?? r.id ?? "?") as string;
          text += `\n  ${theme.fg("accent", name)} ${theme.fg("dim", `\`${id}\``)}`;
        }
      }
      return new Text(text, 0, 0);
    },

    async execute(_toolCallId, params, signal) {
      const apiKey = getApiKey();
      if (!apiKey) {
        return {
          content: [
            {
              type: "text",
              text: missingKeyError,
            },
          ],
          details: { isError: true },
        };
      }

      const cacheKey = `search:${params.libraryName}:${params.query}`;
      const cached = getCached(cacheKey);
      if (cached) return cached as { content: unknown[]; details: unknown };

      try {
        const url =
          `${API_BASE}/libs/search?` +
          `libraryName=${encodeURIComponent(params.libraryName)}` +
          `&query=${encodeURIComponent(params.query)}`;

        const response = await fetch(url, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal,
        });

        if (!response.ok) {
          const text = await response.text();
          return {
            content: [
              {
                type: "text",
                text: `Context7 API error (${response.status}): ${text}`,
              },
            ],
            details: { isError: true, status: response.status },
          };
        }

        const data = await response.json();

        // Normalize: the API may return `results` array or a single object
        const raw = data.results ?? data;
        const list: Array<Record<string, unknown>> = Array.isArray(raw) ? raw : [raw];

        if (list.length === 0) {
          const result = {
            content: [{ type: "text", text: "No matching libraries found." }],
            details: { results: [] },
          };
          setCache(cacheKey, result);
          return result;
        }

        const formatted = list
          .map((item) => {
            const id = item.id ?? item.libraryId ?? "Unknown";
            const description = item.description ?? "Unknown";
            const versions =
              Array.isArray(item.versions) && item.versions.length > 0 ? item.versions.join(", ") : "Unknown";

            return `- id: \`${id}\`, description: ${description}, versions: ${versions}`;
          })
          .join("\n");

        const result = {
          content: [{ type: "text", text: formatted }],
          details: { results: list },
        };
        setCache(cacheKey, result);
        return result;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [
            {
              type: "text",
              text: `Error searching Context7: ${message}`,
            },
          ],
          details: { isError: true },
        };
      }
    },
  });

  // -- context7_query --------------------------------------------------------

  pi.registerTool({
    name: "context7_query",
    label: "Context7 Query",
    description:
      "Query Context7 for documentation on a library using its libraryId. " +
      "Optionally pin a specific version. Returns relevant documentation text.",
    promptSnippet: "Query Context7 for library documentation by libraryId",
    promptGuidelines: [
      "Always call context7_search first to find the correct libraryId, then use context7_query to retrieve documentation.",
      "Use context7_query when you need current documentation for a specific library or framework for the task you're working on or if user requests it.",
    ],
    parameters: Type.Object({
      libraryId: Type.String({
        description: "Library ID from context7_search results (e.g., '/vercel/next.js', '/microsoft/typescript'). ",
      }),
      query: Type.String({
        description: "Question or task to get documentation for (e.g., 'setup ssr', 'how to use middleware')",
      }),
      version: Type.Optional(
        Type.String({
          description:
            "Optional version tag to pin (e.g., 'v14.3.0', 'v2', 'canary'). " + "Appended to libraryId as /<version>.",
        }),
      ),
    }),
    renderCall(args, theme, _context) {
      let text = theme.fg("toolTitle", theme.bold("context7_query ")) + theme.fg("accent", args.libraryId);
      if (args.version) {
        text += theme.fg("dim", `@${args.version}`);
      }
      text += " " + theme.fg("dim", `"${args.query}"`);
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded, isPartial }, theme, _context) {
      if (isPartial) {
        return new Text(theme.fg("warning", "Fetching docs..."), 0, 0);
      }

      const details = result.details as Record<string, unknown> | undefined;

      if (details?.isError) {
        return new Text(theme.fg("error", "✗ Query failed"), 0, 0);
      }

      const content = result.content as Array<{ type: string; text: string }> | undefined;
      const body = content?.[0]?.text ?? "";
      const lines = body.split("\n").length;
      const chars = body.length;

      const id = details?.libraryId ?? "?";
      const query = details?.query ?? "?";

      let text = theme.fg("success", `✓ Docs for `) + theme.fg("accent", String(id));
      text += theme.fg("dim", ` — ${lines} lines, ${chars} chars`);

      if (expanded && body) {
        // Show a truncated preview (first ~500 chars)
        const preview = body.length > 500 ? body.slice(0, 500) + "..." : body;
        text += "\n" + theme.fg("dim", preview);
      }
      return new Text(text, 0, 0);
    },

    async execute(_toolCallId, params, signal) {
      const apiKey = getApiKey();
      if (!apiKey) {
        return {
          content: [
            {
              type: "text",
              text: missingKeyError,
            },
          ],
          details: { isError: true },
        };
      }

      // Build libraryId with optional version suffix
      const resolvedId = params.version ? `${params.libraryId}/${params.version}` : params.libraryId;

      const cacheKey = `query:${resolvedId}:${params.query}`;
      const cached = getCached(cacheKey);
      if (cached) return cached as { content: unknown[]; details: unknown };

      try {
        const url =
          `${API_BASE}/context?` +
          `libraryId=${encodeURIComponent(resolvedId)}` +
          `&query=${encodeURIComponent(params.query)}` +
          `&type=txt`;

        const response = await fetch(url, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal,
        });

        if (!response.ok) {
          const text = await response.text();
          return {
            content: [
              {
                type: "text",
                text: `Context7 API error (${response.status}): ${text}`,
              },
            ],
            details: { isError: true, status: response.status },
          };
        }

        const text = await response.text();

        if (!text || text.trim().length === 0) {
          return {
            content: [
              {
                type: "text",
                text: "Context7 returned an empty response — no documentation found for that query.",
              },
            ],
            details: { libraryId: resolvedId, query: params.query },
          };
        }

        const result = {
          content: [{ type: "text", text }],
          details: { libraryId: resolvedId, query: params.query },
        };
        setCache(cacheKey, result);
        return result;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [
            {
              type: "text",
              text: `Error querying Context7: ${message}`,
            },
          ],
          details: { isError: true },
        };
      }
    },
  });
}

// ---------------------------------------------------------------------------
// Shared error message (kept DRY)
// ---------------------------------------------------------------------------

const missingKeyError =
  "Context7 API key is not set.\n\n" +
  "Set it in one of two ways:\n" +
  "1. Environment variable: `export CONTEXT7_API_KEY=your-key`\n" +
  '2. Config file: add `{"apiKey": "your-key"}` to ' +
  "`.pi/extensions/context7/config.json`\n\n" +
  "Get a key at https://context7.com";
