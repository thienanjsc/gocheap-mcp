/**
 * Đóng gói dữ liệu thành chuỗi mã hoá (AES-256-GCM) để server từ xa không cần cơ sở dữ liệu:
 * client_id, mã uỷ quyền, access token và refresh token đều là dữ liệu đã mã hoá bằng MCP_SECRET.
 * Không có MCP_SECRET thì không đọc hay giả mạo được; đổi MCP_SECRET thì mọi token cũ mất hiệu lực.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export type SealKind = 'client' | 'request' | 'code' | 'access' | 'refresh';

export class Sealer {
  private readonly key: Buffer;

  constructor(secret: string) {
    if (!secret || secret.length < 32) throw new Error('MCP_SECRET phải dài ít nhất 32 ký tự');
    this.key = createHash('sha256').update(`gocheap-mcp-seal:${secret}`).digest();
  }

  /** ttlSeconds = 0: không hết hạn (dùng cho client_id). */
  seal(kind: SealKind, data: Record<string, unknown>, ttlSeconds: number): string {
    const payload = { ...data, k: kind, exp: ttlSeconds !== 0 ? Math.floor(Date.now() / 1000) + ttlSeconds : 0 };
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(kind));
    const body = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64url');
  }

  /** Trả null nếu chuỗi sai, bị sửa, sai loại hoặc đã hết hạn. */
  open<T extends Record<string, unknown>>(kind: SealKind, token: string): (T & { exp: number }) | null {
    try {
      const raw = Buffer.from(token, 'base64url');
      if (raw.length < 12 + 16 + 2) return null;
      const iv = raw.subarray(0, 12);
      const tag = raw.subarray(raw.length - 16);
      const body = raw.subarray(12, raw.length - 16);
      const decipher = createDecipheriv('aes-256-gcm', this.key, iv);
      decipher.setAAD(Buffer.from(kind));
      decipher.setAuthTag(tag);
      const payload = JSON.parse(Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8'));
      if (payload.k !== kind) return null;
      if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
      return payload;
    } catch {
      return null;
    }
  }
}
