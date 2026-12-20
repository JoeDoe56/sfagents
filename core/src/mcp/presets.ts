/**
 * Preset MCP servers offered in Settings → MCP Servers. A preset is only a
 * definition: nothing is written to mcp.json until the person adds it, and
 * secrets are referenced as ${keyring:NAME}, never stored here.
 */

import { BRIGHT_DATA_MCP_URL } from '../web/brightdata.js';
import type { McpServerConfig } from './config.js';

export interface McpPreset {
  id: string;
  label: string;
  server: McpServerConfig;
  /** Network level an agent needs to use the server. */
  network: 'off' | 'pkg' | 'on';
}

const BRIGHT_DATA_TOOLS = ['search_engine', 'search_engine_batch', 'scrape_as_markdown', 'scrape_batch'];

export const MCP_PRESETS: readonly McpPreset[] = Object.freeze([
  {
    id: 'brightdata',
    label: 'Bright Data (web search and pages)',
    // The key is the one Settings → Web Access stores (keyring entry web:brightdata).
    server: {
      httpUrl: `${BRIGHT_DATA_MCP_URL}?token=\${keyring:web:brightdata}&tools=${BRIGHT_DATA_TOOLS.join(',')}`,
      description: 'Web search and page scraping through Bright Data',
    },
    network: 'on',
  },
]);
