import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { GoCheapClient, loadConfig } from './client.js';
import { registerTools, serverInstructions } from './tools.js';

async function main() {
  const config = loadConfig();
  const client = new GoCheapClient(config);
  const server = new McpServer(
    { name: 'gocheap', version: '0.2.0' },
    { instructions: serverInstructions(config.mode) },
  );
  registerTools(server, client);
  await server.connect(new StdioServerTransport());
  // stdout dành cho giao thức MCP, thông tin chạy ghi ra stderr
  console.error(`gocheap-mcp đang chạy (${config.mode === 'test' ? 'sandbox' : 'production'})`);
}

main().catch((error) => {
  console.error(`gocheap-mcp: ${error.message}`);
  process.exit(1);
});
