---
name: gocheap-dat-chuyen
description: Đặt, theo dõi và huỷ chuyến tài xế GOCheap (lái hộ ô tô, lái hộ xe máy, taxi sân bay, xe hợp đồng) qua MCP gocheap. Dùng khi người dùng muốn báo giá, đặt tài xế, hỏi trạng thái chuyến, huỷ chuyến, hoặc kiểm thử tích hợp GOCheap Open API trên sandbox.
---

# Đặt chuyến GOCheap

Dùng các công cụ của MCP server `gocheap`.

## Quy trình đặt chuyến

1. `list_services` để biết dịch vụ được mở và `car_types` (taxi sân bay, xe hợp đồng bắt buộc chọn loại xe).
2. Điểm đón và điểm đến: gọi `search_places` lấy `place_id`. Nhiều kết quả thì hỏi lại người dùng chọn đúng địa điểm, không tự đoán.
3. `get_quote` với dịch vụ, điểm đón, điểm đến, giờ đón (bỏ trống là đi ngay).
4. Đọc lại cho người dùng: dịch vụ, điểm đón, điểm đến, giờ đón, chiều đi hay hai chiều, và **mọi lựa chọn trong `price_options`** (giá theo km, gói giờ, gói ngày: tên, mô tả, giá VND). **Chờ người dùng chọn một lựa chọn và đồng ý.**
5. Hỏi tên và số điện thoại khách nếu chưa có (tài xế gọi số này khi đến đón).
6. `create_booking` với `quote_id`, `price_option_id` của lựa chọn người dùng chọn và `user_confirmed: true`. Báo lại `booking_id` và trạng thái.

Quote hết hạn sau vài phút (`expires_at`). Hết hạn hoặc `create_booking` trả `quote_expired` thì báo giá lại và xin xác nhận lại nếu giá thay đổi.

## Theo dõi và huỷ

- `get_booking` để xem trạng thái: `searching` → `driver_assigned` → `driver_arriving` → `in_progress` → `completed`, hoặc `cancelled`.
- `cancel_booking` chỉ khi người dùng yêu cầu huỷ đúng chuyến đó. Chuyến đã bắt đầu thì không huỷ được (`cannot_cancel`).

## Sandbox

- Key `gc_test_` là sandbox, tách biệt với production. `simulate_booking` chuyển trạng thái chuyến để thử luồng webhook; môi trường đang tắt giả lập sẽ trả `simulate_disabled`.
- Key `gc_live_` là production: MCP chỉ tạo hoặc huỷ chuyến khi quản trị viên bật `GOCHEAP_ALLOW_LIVE_WRITE=true`.

## Không được

- Không tạo chuyến khi người dùng chưa xác nhận giá và thông tin.
- Không bịa `place_id`, `quote_id`, `booking_id`; luôn lấy từ kết quả công cụ.
- Không gửi số CMND/CCCD vào `customer.external_id`.

Tài liệu đầy đủ: https://developer.gocheap.app/llms.txt
