import { Type } from '../model/native/index';
import type { AgentTool } from '../core';
import {
  InlineHtmlPublishSchema,
  INLINE_HTML_MAX_CHARS,
  type InlineHtmlPublish,
} from '../foundation/contracts/agent/inline-html';

/** What a model-written page is told about where it runs. Kept in one place so the tool and the docs agree. */
export const PRESENT_HTML_GUIDE = [
  'Show the user an analysis as an interactive page inside the conversation. Write one HTML fragment or document.',
  'The host must render this untrusted HTML in an isolated viewer. Use self-contained content without network requests, CDN scripts, remote images or fonts; image bytes must use data: URLs.',
  'Use <style> for responsive styling and inline SVG or canvas for charts. Only use scripts when the host explicitly supports them. Do not assume product-specific CSS variables or injected browser APIs.',
  'Attach source content as JSON or CSV so figures remain traceable to archived records. If the host advertises a source-reader bridge, use only that documented API; this tool does not grant network or filesystem access.',
  'The host labels the card as model-generated. Cite evidence for verified claims and distinguish unconfirmed content.',
  `Keep the page compact (aim for under 30,000 characters): everything you write here stays in your own context for the rest of the conversation. The hard limit is ${INLINE_HTML_MAX_CHARS} characters. The host publishes it after this run ends normally; do not say it is already published.`,
].join(' ');

const slug = (name: string, index: number) => {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return `${base || 'source'}-${index + 1}`;
};

export function createHtmlPresentation(
  enqueue: (request: InlineHtmlPublish, signal?: AbortSignal) => Promise<void>,
): AgentTool {
  return {
    name: 'present_result',
    label: 'Present an interactive page',
    executionMode: 'sequential',
    description: PRESENT_HTML_GUIDE,
    parameters: Type.Object(
      {
        title: Type.String({ minLength: 1, maxLength: 200 }),
        summary: Type.String({
          maxLength: 4000,
          description:
            'Plain text. Shown in the conversation and as the fallback if the page cannot render.',
        }),
        html: Type.String({ minLength: 1, maxLength: INLINE_HTML_MAX_CHARS }),
        sources: Type.Optional(
          Type.Array(
            Type.Object(
              {
                name: Type.String({
                  minLength: 1,
                  maxLength: 200,
                  description: 'A file-like name without slashes, e.g. sales.json',
                }),
                mediaType: Type.Union([
                  Type.Literal('application/json'),
                  Type.Literal('text/plain'),
                  Type.Literal('text/csv'),
                ]),
                content: Type.String({ maxLength: 100_000 }),
              },
              { additionalProperties: false },
            ),
            { maxItems: 32 },
          ),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (_id, params, signal) => {
      const input = params as {
        title: string;
        summary: string;
        html: string;
        sources?: Array<{
          name: string;
          mediaType: 'application/json' | 'text/plain' | 'text/csv';
          content: string;
        }>;
      };
      const sources = (input.sources ?? []).map((source, index) => ({
        id: slug(source.name, index),
        name: source.name,
        mediaType: source.mediaType,
        content: source.content,
        origin: 'model' as const,
      }));
      // The model chooses neither the key nor the origin: a page is identified by what it contains.
      const body = JSON.stringify([input.title, input.summary, input.html, sources]);
      let hash = 5381;
      for (let i = 0; i < body.length; i += 1) hash = ((hash * 33) ^ body.charCodeAt(i)) >>> 0;
      const request = InlineHtmlPublishSchema.parse({
        key: `html-${hash.toString(36)}-${body.length}`,
        kind: 'html',
        title: input.title,
        summary: input.summary,
        html: input.html,
        sources,
      });
      signal?.throwIfAborted();
      await enqueue(request, signal);
      return {
        content: [
          {
            type: 'text',
            text: 'Page queued. The host will publish it after this run finishes normally; do not claim it is already published.',
          },
        ],
        details: {
          status: 'queued',
          title: request.title,
          sources: sources.map((source) => source.id),
        },
      };
    },
  };
}
