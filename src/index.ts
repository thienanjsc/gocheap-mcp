import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { GoCheapClient, loadConfig } from './client.js';
import { registerTools } from './tools.js';

async function main() {
  const config = loadConfig();
  const client = new GoCheapClient(config);
  const server = new McpServer(
    { name: 'gocheap', version: '0.1.0' },
    {
      instructions: [
        `GOCheap Open API (${config.mode === 'test' ? 'sandbox' : 'production'}): đặt tài xế lái hộ, taxi sân bay, xe hợp đồng.`,
        'Quy trình đặt chuyến: list_services → search_places (nếu cần place_id) → get_quote → đọc lại giá và thông tin cho người dùng, chờ xác nhận → create_booking.',
        'Không bao giờ tạo chuyến khi người dùng chưa đồng ý giá. Theo dõi chuyến bằng get_booking.',
      ].join(' '),
    },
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
