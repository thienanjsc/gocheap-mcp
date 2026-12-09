# GOCheap MCP

MCP server cho [GOCheap Open API](https://developer.gocheap.app). Cho phép AI agent (Claude, Cursor, VS Code Copilot và các ứng dụng hỗ trợ MCP) báo giá, đặt, tra cứu và huỷ chuyến tài xế bằng API key của đối tác.

## Công cụ

| Công cụ | Việc làm | Endpoint |
|---|---|---|
| `list_services` | Dịch vụ được mở, loại xe | `GET /services` |
| `search_places` | Tìm địa điểm, lấy `place_id` | `GET /places/search` |
| `get_quote` | Báo giá | `POST /quotes` |
| `create_booking` | Tạo chuyến từ quote đã được người dùng xác nhận | `POST /bookings` |
| `get_booking` | Xem chuyến | `GET /bookings/{booking_id}` |
| `list_bookings` | Danh sách chuyến, đối soát | `GET /bookings` |
| `cancel_booking` | Huỷ chuyến | `POST /bookings/{booking_id}/cancel` |
| `list_webhooks` | Webhook đã đăng ký | `GET /webhooks` |
| `send_webhook_test` | Gửi sự kiện thử | `POST /webhooks/{webhook_id}/test-event` |
| `simulate_booking` | Giả lập trạng thái (chỉ sandbox) | `POST /sandbox/bookings/{booking_id}/simulate` |

## An toàn

- `create_booking` bắt buộc `user_confirmed: true`: AI chỉ được tạo chuyến sau khi người dùng đồng ý giá và thông tin chuyến.
- Gọi lại `create_booking` với cùng `quote_id` không tạo chuyến thứ hai (Idempotency-Key cố định theo quote).
- Key `gc_live_` (production): MCP từ chối tạo và huỷ chuyến trừ khi đặt `GOCHEAP_ALLOW_LIVE_WRITE=true`.
- API key chỉ nằm trong biến môi trường của MCP server, không trả về cho AI và không ghi log.

## Cấu hình

| Biến | Bắt buộc | Ý nghĩa |
|---|---|---|
| `GOCHEAP_API_URL` | Có | Base URL GOCheap gửi kèm API key |
| `GOCHEAP_API_KEY` | Có | `gc_test_...` (sandbox) hoặc `gc_live_...` (production) |
| `GOCHEAP_ALLOW_LIVE_WRITE` | Không | `true` để cho phép tạo/huỷ chuyến bằng key production |
| `GOCHEAP_LANGUAGE` | Không | `vi` (mặc định) hoặc `en`, ngôn ngữ thông báo lỗi |

## Cài đặt

Cần Node.js 20 trở lên. File chạy là [`dist/gocheap-mcp.mjs`](dist/gocheap-mcp.mjs), đã đóng gói sẵn, không cần `npm install`. Base URL và API key do GOCheap gửi riêng cho từng đối tác.

### Claude Code (plugin)

Đặt biến môi trường trước khi mở Claude Code:

```bash
export GOCHEAP_API_URL=<base URL sandbox>
export GOCHEAP_API_KEY=gc_test_...
```

Trong Claude Code:

```
/plugin marketplace add thienanjsc/gocheap-mcp
/plugin install gocheap@gocheap
```

Plugin gồm MCP server và skill `gocheap-dat-chuyen` hướng dẫn AI quy trình báo giá → xác nhận → đặt chuyến.

### Tải file chạy

Các cách cài dưới đây cần file `gocheap-mcp.mjs` trên máy:

```bash
git clone https://github.com/thienanjsc/gocheap-mcp.git
# hoặc chỉ tải một file:
curl -LO https://raw.githubusercontent.com/thienanjsc/gocheap-mcp/main/dist/gocheap-mcp.mjs
```

### Claude Code (chỉ MCP)

```bash
claude mcp add gocheap \
  --env GOCHEAP_API_URL=<base URL sandbox> \
  --env GOCHEAP_API_KEY=gc_test_... \
  -- node /duong/dan/gocheap-mcp/dist/gocheap-mcp.mjs
```

### Claude Desktop, Cursor, VS Code

Thêm vào file cấu hình MCP của ứng dụng (`claude_desktop_config.json`, `.cursor/mcp.json`, ...):

```json
{
  "mcpServers": {
    "gocheap": {
      "command": "node",
      "args": ["/duong/dan/gocheap-mcp/dist/gocheap-mcp.mjs"],
      "env": {
        "GOCHEAP_API_URL": "<base URL sandbox>",
        "GOCHEAP_API_KEY": "gc_test_..."
      }
    }
  }
}
```

## Bản từ xa (Claude.ai, ChatGPT)

[`dist/gocheap-mcp-http.mjs`](dist/gocheap-mcp-http.mjs) là cùng bộ công cụ, chạy trên máy chủ GOCheap qua HTTP (Streamable HTTP). Người dùng không cần cài gì: họ thêm địa chỉ `https://<máy chủ>/mcp` vào ứng dụng AI, rồi đăng nhập bằng API key đối tác ở trang của GOCheap.

Cách đăng nhập: Claude.ai và ChatGPT kết nối bằng OAuth (đăng ký client động, PKCE). Ở bước uỷ quyền, máy chủ hiện trang nhập API key, gọi thử `GET /services` để kiểm tra, rồi cấp token. Key được mã hoá bằng `MCP_SECRET` bên trong token (AES-256-GCM), không lưu xuống đĩa và không trả về cho AI. Access token sống 1 giờ, refresh token 30 ngày; key bị thu hồi ở GOCheap thì token cũng hết tác dụng. Key `gc_test_` đi sandbox, `gc_live_` đi production.

### Triển khai

```bash
npm install && npm run build                 # hoặc dùng sẵn dist/gocheap-mcp-http.mjs đã commit
cp deploy/.env.example deploy/.env           # điền MCP_PUBLIC_URL, MCP_SECRET, base URL Open API
cd deploy && docker compose up -d --build
```

Đặt nginx (mẫu ở `deploy/nginx.conf.example`) với HTTPS trước cổng 8096. Kiểm tra: `curl https://<máy chủ>/healthz` và `curl https://<máy chủ>/.well-known/oauth-authorization-server`.

Không dùng Docker thì chạy thẳng: `node dist/gocheap-mcp-http.mjs` với các biến trong `deploy/.env.example`.

Lưu ý: Open API thấy mọi lệnh gọi đến từ IP máy chủ MCP. Đối tác đang bật giới hạn IP cần được thêm IP này, nếu không trang đăng nhập sẽ báo lỗi.

### Người dùng kết nối

- **Claude.ai**: Settings → Connectors → Add custom connector, dán `https://<máy chủ>/mcp`, bấm Connect, nhập API key.
- **ChatGPT**: bật Developer mode trong Settings → Apps & Connectors, tạo connector với địa chỉ trên, chọn xác thực OAuth, rồi nhập API key khi được hỏi.

Vị trí menu có thể khác theo gói tài khoản và phiên bản ứng dụng.

## Phát triển

```bash
npm install
npm test        # build + kiểm tra cấu hình, header, xử lý lỗi, luồng OAuth của bản từ xa
npm run build   # tạo dist/gocheap-mcp.mjs và dist/gocheap-mcp-http.mjs
```

Sửa `src/`, chạy `npm run build` và commit cả hai file trong `dist/` (plugin cài từ git dùng trực tiếp `dist/gocheap-mcp.mjs`).

## Giấy phép

[MIT](LICENSE)
