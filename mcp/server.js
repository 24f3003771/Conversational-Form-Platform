#!/usr/bin/env node
// FormChat MCP server over stdio (Claude Desktop / Claude Code local use).
// For remote connectors use the HTTP endpoint at <app>/mcp instead.
// Logs go to stderr only: stdout carries the protocol.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildServer } from './tools.js';

const apiUrl = process.env.FORMCHAT_API_URL || 'http://localhost:4000';
const apiKey = process.env.FORMCHAT_API_KEY;
if (!apiKey) { console.error('FORMCHAT_API_KEY is not set'); process.exit(1); }

await buildServer({ apiUrl, apiKey }).connect(new StdioServerTransport());
console.error(`FormChat MCP server connected (API ${apiUrl})`);
