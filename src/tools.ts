import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ApiError, GoCheapClient } from './client.js';

const serviceId = z
  .enum(['thue-tai-xe', 'lai-ho-xe-may', 'taxi-san-bay', 'xe-hop-dong'])
  .describe('thue-tai-xe: lái hộ ô tô; lai-ho-xe-may: lái hộ xe máy; taxi-san-bay, xe-hop-dong: xe kèm tài xế, cần car_type');

const location = z
  .union([
    z.object({ place_id: z.string().min(1).describe('place_id lấy từ search_places') }).strict(),
    z
      .object({
        lat: z.number().min(8).max(24),
        lng: z.number().min(102).max(110),
        address: z.string().min(1).max(255),
      })
      .strict(),
  ])
  .describe('Một trong hai: { place_id } từ search_places, hoặc { lat, lng, address }');

const isoTime = z.string().datetime({ offset: true }).describe('ISO 8601 kèm múi giờ, ví dụ 2026-12-05T19:30:00+07:00');

const bookingStatus = z.enum(['searching', 'driver_assigned', 'driver_arriving', 'in_progress', 'completed', 'cancelled']);

/** Kết quả trả cho AI: JSON gọn, có thể đọc lại được. */
const json = (value: unknown): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
});

const failure = (error: unknown): CallToolResult => {
  if (error instanceof ApiError) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({ http_status: error.status, code: error.code, message: error.message, details: error.details }, null, 2),
        },
      ],
    };
  }
  return { isError: true, content: [{ type: 'text', text: (error as Error).message || String(error) }] };
};

const run = async (fn: () => Promise<unknown>): Promise<CallToolResult> => {
  try {
    return json(await fn());
  } catch (error) {
    return failure(error);
  }
};

const liveWriteBlocked = (): CallToolResult => ({
  isError: true,
  content: [
    {
      type: 'text',
      text: 'Đang dùng key production (gc_live_) và chưa bật GOCHEAP_ALLOW_LIVE_WRITE=true, nên MCP không tạo hoặc huỷ chuyến. Dùng key sandbox để thử, hoặc để người quản trị bật biến này.',
    },
  ],
});

/**
 * Idempotency-Key cố định theo quote: AI gọi lại create_booking với cùng quote_id (ví dụ sau khi mất kết nối)
 * thì GOCheap trả lại chuyến đã tạo thay vì tạo chuyến thứ hai.
 */
export const idempotencyKeyFor = (quoteId: string) => createHash('sha256').update(`gocheap-mcp:${quoteId}`).digest('hex');

/** Hướng dẫn chung gửi cho AI khi kết nối, dùng cho cả bản cục bộ và bản từ xa. */
export const serverInstructions = (mode: 'test' | 'live') =>
  [
    `GOCheap Open API (${mode === 'test' ? 'sandbox' : 'production'}): đặt tài xế lái hộ, taxi sân bay, xe hợp đồng.`,
    'Quy trình đặt chuyến: list_services → search_places (nếu cần place_id) → get_quote → đọc lại mọi lựa chọn trong price_options (giá theo km, gói giờ, gói ngày) cho người dùng chọn, chờ xác nhận → create_booking với price_option_id đã chọn.',
    'Không bao giờ tạo chuyến khi người dùng chưa đồng ý giá. Theo dõi chuyến bằng get_booking.',
  ].join(' ');

export function registerTools(server: McpServer, client: GoCheapClient): void {
  const env = client.mode === 'test' ? 'sandbox' : 'production';

  server.registerTool(
    'list_services',
    {
      title: 'Danh sách dịch vụ',
      description: `Liệt kê các dịch vụ GOCheap được mở cho tài khoản này (${env}), kèm car_types của taxi sân bay và xe hợp đồng. Gọi trước get_quote để biết service và car_type hợp lệ.`,
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    () => run(async () => (await client.request('GET', '/services')).data),
  );

  server.registerTool(
    'search_places',
    {
      title: 'Tìm địa chỉ',
      description: 'Tìm địa điểm theo tên hoặc địa chỉ tại Việt Nam, trả về place_id dùng cho get_quote. Truyền lat/lng gần đúng để ưu tiên kết quả gần.',
      inputSchema: {
        q: z.string().min(3).max(255).describe('Từ khoá, ví dụ "Sân bay Nội Bài"'),
        lat: z.number().optional(),
        lng: z.number().optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ q, lat, lng }) => run(async () => (await client.request('GET', '/places/search', { query: { q, lat, lng } })).data),
  );

  server.registerTool(
    'get_quote',
    {
      title: 'Báo giá chuyến',
      description: [
        'Báo giá một chuyến. Trả về quote_id, quãng đường, giờ đón, expires_at và price_options: mọi lựa chọn giá (VND) xếp từ rẻ đến đắt, gồm giá theo km (option_id standard) và với lái hộ là các gói giờ, gói ngày.',
        'Quote có hạn và chỉ dùng được một lần. Sau khi có giá, PHẢI đọc lại cho người dùng dịch vụ, điểm đón, điểm đến, giờ đón và TẤT CẢ lựa chọn trong price_options (tên, mô tả, giá), để người dùng chọn một lựa chọn và đồng ý trước khi gọi create_booking.',
        'pick_up_time bỏ trống là đi ngay. Chuyến hai chiều: ways = two_way và return_time.',
      ].join(' '),
      inputSchema: {
        service: serviceId,
        pick_up: location,
        destination: location,
        pick_up_time: isoTime.optional(),
        ways: z.enum(['one_way', 'two_way']).optional(),
        return_time: isoTime.optional().describe('Giờ về của chuyến two_way'),
        car_type: z.string().optional().describe('Bắt buộc với taxi-san-bay, xe-hop-dong; lấy từ list_services'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) => run(async () => (await client.request('POST', '/quotes', { body: args })).data),
  );

  server.registerTool(
    'create_booking',
    {
      title: 'Đặt chuyến',
      description: [
        `Tạo chuyến từ một quote_id (${env}).`,
        client.mode === 'live'
          ? 'Đây là chuyến THẬT: GOCheap điều phối tài xế ngay sau khi tạo.'
          : 'Chuyến sandbox: dùng simulate_booking để chuyển trạng thái.',
        'Chỉ gọi khi người dùng đã chọn lựa chọn giá và xác nhận rõ ràng giá, thông tin chuyến trong cuộc trò chuyện; đặt user_confirmed = true để xác nhận điều đó.',
        'Gọi lại với cùng quote_id không tạo chuyến thứ hai.',
      ].join(' '),
      inputSchema: {
        quote_id: z.string().min(1),
        price_option_id: z
          .string()
          .max(64)
          .optional()
          .describe('option_id người dùng đã chọn trong price_options của get_quote. Bỏ trống là default_option_id (thường là giá theo km).'),
        user_confirmed: z
          .literal(true)
          .describe('true nghĩa là người dùng đã đồng ý giá và thông tin chuyến. Không tự đặt true khi người dùng chưa xác nhận.'),
        customer: z
          .object({
            name: z.string().min(1).max(100),
            phone: z.string().min(8).max(20).describe('Tài xế gọi số này khi đến đón'),
            external_id: z.string().max(128).optional().describe('Mã khách phía đối tác (đã băm nếu là định danh cá nhân)'),
          })
          .strict(),
        partner_reference_id: z
          .string()
          .max(64)
          .optional()
          .describe('Mã đơn phía đối tác, duy nhất. Bỏ trống thì MCP tự sinh dạng mcp-<uuid>.'),
        vehicle: z
          .object({ model: z.string().max(100).optional(), license_plate: z.string().max(20).optional() })
          .strict()
          .optional()
          .describe('Xe của khách, chỉ cho dịch vụ lái hộ'),
        flight_code: z.string().max(20).optional(),
        payment_method: z.enum(['cash', 'partner_invoice']).optional().describe('Mặc định cash: khách trả tài xế'),
        note: z.string().max(500).optional().describe('Ghi chú cho tài xế'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ user_confirmed: _confirmed, partner_reference_id, ...rest }) => {
      if (!client.canWrite) return liveWriteBlocked();
      return run(async () => {
        const result = await client.request('POST', '/bookings', {
          body: { ...rest, partner_reference_id: partner_reference_id || `mcp-${randomUUID()}` },
          idempotencyKey: idempotencyKeyFor(rest.quote_id),
        });
        return result.replayed ? { replayed: true, note: 'Chuyến đã được tạo trước đó với quote này', booking: result.data } : result.data;
      });
    },
  );

  server.registerTool(
    'get_booking',
    {
      title: 'Xem chuyến',
      description: 'Xem trạng thái và chi tiết một chuyến theo booking_id (ví dụ LX261205ABC), gồm tài xế khi đã có người nhận.',
      inputSchema: { booking_id: z.string().min(1).max(32) },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ booking_id }) => run(async () => (await client.request('GET', `/bookings/${encodeURIComponent(booking_id)}`)).data),
  );

  server.registerTool(
    'list_bookings',
    {
      title: 'Danh sách chuyến',
      description: 'Liệt kê chuyến của tài khoản, lọc theo trạng thái, khoảng thời gian tạo hoặc partner_reference_id. Dùng cho tra cứu và đối soát.',
      inputSchema: {
        status: bookingStatus.optional(),
        created_from: isoTime.optional(),
        created_to: isoTime.optional(),
        partner_reference_id: z.string().max(64).optional(),
        page: z.number().int().min(1).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) =>
      run(async () => {
        const result = await client.request('GET', '/bookings', { query: args });
        return { bookings: result.data, pagination: result.pagination };
      }),
  );

  server.registerTool(
    'cancel_booking',
    {
      title: 'Huỷ chuyến',
      description: `Huỷ một chuyến chưa bắt đầu (${env}). Chỉ gọi khi người dùng yêu cầu huỷ đúng chuyến này.`,
      inputSchema: {
        booking_id: z.string().min(1).max(32),
        reason: z.string().max(255).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ booking_id, reason }) => {
      if (!client.canWrite) return liveWriteBlocked();
      return run(async () => (await client.request('POST', `/bookings/${encodeURIComponent(booking_id)}/cancel`, { body: { reason } })).data);
    },
  );

  server.registerTool(
    'list_webhooks',
    {
      title: 'Danh sách webhook',
      description: 'Liệt kê webhook đã đăng ký của môi trường hiện tại (không gồm secret).',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    () => run(async () => (await client.request('GET', '/webhooks')).data),
  );

  server.registerTool(
    'send_webhook_test',
    {
      title: 'Gửi sự kiện thử webhook',
      description: 'Gửi sự kiện webhook.test tới một webhook để kiểm tra máy chủ nhận của đối tác; trả về mã HTTP và thời gian phản hồi.',
      inputSchema: { webhook_id: z.string().min(1).max(64) },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    ({ webhook_id }) => run(async () => (await client.request('POST', `/webhooks/${encodeURIComponent(webhook_id)}/test-event`)).data),
  );

  if (client.mode === 'test') {
    server.registerTool(
      'simulate_booking',
      {
        title: 'Giả lập trạng thái chuyến (sandbox)',
        description: [
          'Chỉ có trên sandbox. Chuyển chuyến sang trạng thái tiếp theo, GOCheap gửi webhook tương ứng.',
          'Thứ tự thường dùng: assign_driver → driver_arriving → start → complete.',
          'Khác: unassign_driver (về searching), cancel_by_driver, cancel_by_gocheap.',
        ].join(' '),
        inputSchema: {
          booking_id: z.string().min(1).max(32),
          action: z.enum(['assign_driver', 'driver_arriving', 'start', 'complete', 'unassign_driver', 'cancel_by_driver', 'cancel_by_gocheap']),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      },
      ({ booking_id, action }) =>
        run(async () => (await client.request('POST', `/sandbox/bookings/${encodeURIComponent(booking_id)}/simulate`, { body: { action } })).data),
    );
  }
}
