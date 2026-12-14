import { runHandsMcpShim } from '@everlit/agent';

// Launched by external agents as a stdio MCP server; forwards laptop tool calls to the host.
runHandsMcpShim().catch((err: Error) => {
  process.stderr.write(`everlit hands MCP: ${err.message}\n`);
  process.exit(1);
});
