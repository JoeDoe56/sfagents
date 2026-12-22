/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 *
 * Adapted for SF Agents from qwen-code packages/core/src/tools/mcp-tool.ts
 * (`DiscoveredMCPTool`, `transformMcpContentToParts`, `getDisplayFromParts`).
 * Keeps: normalization of text,
 * image/audio, embedded resource, resource link and structuredContent
 * blocks, and isError handling. Output is text because OpenAI-compatible
 * tool messages are text; binary blocks are shown as images, saved as files
 * or, when neither is possible, summarized. Removed: MCP apps,
 * classifier projection, progress streaming, persisted output files, and
 * MCP tools as model tools (agents reach MCP through `sfa-mcp`, ./sfa-mcp.ts).
 */

import { createHash } from 'node:crypto';
import { MCP_TOOL_PREFIX } from '../tools/tool-names.js';
import { MAX_SHOWN_SIDE, MAX_VIEW_IMAGE_BYTES } from '../tools/sfa-view.js';
import type { ToolImage } from '../tools/tools.js';
import { getErrorMessage } from '../utils/errors.js';
import { imageInfo } from '../utils/image-info.js';
import type { McpCallResult } from './manager.js';

const MAX_FUNCTION_NAME = 64;

/** Model-facing name: mcp__<server>__<tool>, made provider-safe and ≤ 64 chars. */
export function mcpFunctionName(server: string, tool: string): string {
  const sanitized = tool.replace(/[^A-Za-z0-9_-]/g, '_');
  const full = `${MCP_TOOL_PREFIX}${server}__${sanitized}`;
  if (full.length <= MAX_FUNCTION_NAME && sanitized === tool) return full;
  const hash = createHash('sha256').update(`${server}\0${tool}`).digest('hex').slice(0, 8);
  const room = MAX_FUNCTION_NAME - `${MCP_TOOL_PREFIX}${server}__`.length - hash.length - 1;
  return `${MCP_TOOL_PREFIX}${server}__${sanitized.slice(0, Math.max(1, room))}_${hash}`;
}

/** Key used for autoApprove matching, based on the server's own tool name. */
export function mcpApprovalKey(server: string, tool: string): string {
  return `${MCP_TOOL_PREFIX}${server}__${tool}`;
}

type Block = Record<string, unknown>;

/** Where binary data of a result can go; without either it is only described. */
export interface McpMedia {
  /** Shows the model an image with the shell call's result; false when it cannot (any more). */
  showImage?: (image: ToolImage) => boolean;
  /** Saves data where the agent can open it; returns the path in its container. */
  saveFile?: (mime: string, data: Buffer) => string;
}

/** Shows or saves binary data, and says in text what became of it. */
export function placeMcpData(what: string, mime: string, base64: string, media: McpMedia = {}): string {
  const data = Buffer.from(base64, 'base64');
  // The bytes decide, not the label: a model refuses a request with a mislabelled or oversized image.
  const image = imageInfo(data);
  if (image && data.length <= MAX_VIEW_IMAGE_BYTES && Math.max(image.width, image.height) <= MAX_SHOWN_SIDE && media.showImage?.({ mime: image.mime, data, label: what })) {
    return `[${what}: ${image.mime}, ${image.width}x${image.height}, shown to you as an image]`;
  }
  const about = `${what}: ${image?.mime ?? mime}, ${data.length} bytes`;
  if (!media.saveFile) return `[${about}; binary content is not shown]`;
  try {
    const file = media.saveFile(image?.mime ?? mime, data);
    return `[${about}, saved as ${file}${image ? `; look at it with sfa-view image ${file}` : ''}]`;
  } catch (error) {
    return `[${about}; it could not be saved: ${getErrorMessage(error)}]`;
  }
}

/** Converts an MCP CallToolResult into model-facing text. */
export function transformMcpResult(toolName: string, result: McpCallResult, media?: McpMedia): string {
  const parts: string[] = [];
  const structured = result.structuredContent;
  const structuredText = structured !== undefined ? JSON.stringify(structured) : undefined;
  const content = Array.isArray(result.content) ? (result.content as Block[]) : undefined;
  if (!content) {
    return structuredText ?? '[Error: Could not parse tool response]';
  }
  for (const block of content) {
    switch (block['type']) {
      case 'text':
        parts.push(String(block['text'] ?? ''));
        break;
      case 'image':
      case 'audio': {
        const data = typeof block['data'] === 'string' ? block['data'] : '';
        parts.push(placeMcpData(`${block['type']} from ${toolName}`, String(block['mimeType'] ?? 'unknown'), data, media));
        break;
      }
      case 'resource': {
        const resource = block['resource'] as Block | undefined;
        if (typeof resource?.['text'] === 'string') {
          parts.push(resource['text']);
        } else if (typeof resource?.['blob'] === 'string') {
          parts.push(placeMcpData(`resource ${String(resource['uri'] ?? '')} from ${toolName}`, String(resource['mimeType'] ?? 'application/octet-stream'), resource['blob'], media));
        }
        break;
      }
      case 'resource_link':
        parts.push(`Resource Link: ${String(block['title'] ?? block['name'] ?? '')} at ${String(block['uri'] ?? '')}`);
        break;
      default:
        break;
    }
  }
  // Servers may already include the serialized structured payload as text.
  if (structuredText !== undefined && !parts.includes(structuredText)) parts.unshift(structuredText);
  return parts.join('\n');
}
