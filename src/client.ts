/**
 * Gọi GOCheap Open API (/open-api/v1). Base URL và API key lấy từ biến môi trường,
 * không bao giờ trả key về cho AI hay ghi ra log.
 */

export type Mode = 'test' | 'live';

export interface ClientConfig {
  baseUrl: string;
  apiKey: string;
  mode: Mode;
  /** Cho phép tạo/huỷ chuyến bằng key live. Mặc định tắt. */
  allowLiveWrite: boolean;
  language: 'vi' | 'en';
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ClientConfig {
  const baseUrl = (env.GOCHEAP_API_URL || '').trim().replace(/\/+$/, '');
  const apiKey = (env.GOCHEAP_API_KEY || '').trim();
  if (!baseUrl) throw new Error('Thiếu biến môi trường GOCHEAP_API_URL (base URL GOCheap gửi kèm API key)');
  if (!/^https:\/\//i.test(baseUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(baseUrl)) {
    throw new Error('GOCHEAP_API_URL phải là địa chỉ https://');
  }
  if (!apiKey) throw new Error('Thiếu biến môi trường GOCHEAP_API_KEY');
  let mode: Mode;
  if (apiKey.startsWith('gc_test_')) mode = 'test';
  else if (apiKey.startsWith('gc_live_')) mode = 'live';
  else throw new Error('GOCHEAP_API_KEY phải bắt đầu bằng gc_test_ hoặc gc_live_');
  return {
    baseUrl,
    apiKey,
    mode,
    allowLiveWrite: env.GOCHEAP_ALLOW_LIVE_WRITE === 'true',
    language: env.GOCHEAP_LANGUAGE === 'en' ? 'en' : 'vi',
  };
}

/** Nhận biết sandbox/production theo tiền tố key; null nếu không giống key GOCheap. */
export function modeOfKey(apiKey: string): Mode | null {
  const match = /^gc_(test|live)_[\x21-\x7e]{8,200}$/.exec(apiKey);
  if (!match) return null;
  return match[1] === 'test' ? 'test' : 'live';
}

/** Bỏ dấu / cuối, chỉ nhận https (hoặc http tới localhost khi chạy thử). */
export function normalizeBaseUrl(raw: string | undefined, name: string): string {
  const baseUrl = (raw || '').trim().replace(/\/+$/, '');
  if (!baseUrl) throw new Error(`Thiếu biến môi trường ${name}`);
  if (!/^https:\/\//i.test(baseUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(baseUrl)) {
    throw new Error(`${name} phải là địa chỉ https://`);
  }
  return baseUrl;
}

export interface ApiResult<T> {
  data: T;
  /** Có ở GET /bookings */
  pagination?: unknown;
  /** POST /bookings gửi lại cùng Idempotency-Key: GOCheap trả kết quả lần đầu */
  replayed: boolean;
}

export interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  idempotencyKey?: string;
}

export class GoCheapClient {
  constructor(private readonly config: ClientConfig, private readonly fetchImpl: typeof fetch = fetch) {}

  get mode(): Mode {
    return this.config.mode;
  }

  get canWrite(): boolean {
    return this.config.mode === 'test' || this.config.allowLiveWrite;
  }

  async request<T = unknown>(method: string, path: string, options: RequestOptions = {}): Promise<ApiResult<T>> {
    const url = new URL(this.config.baseUrl + path);
    for (const [key, value] of Object.entries(options.query || {})) {
      if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = {
      Authorization: `ApiKey ${this.config.apiKey}`,
      Accept: 'application/json',
      'x-language': this.config.language,
      'User-Agent': 'gocheap-mcp/0.2.0',
    };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new ApiError(0, 'network_error', `Không gọi được GOCheap API: ${(error as Error).message}`);
    }

    const text = await response.text();
    let payload: any = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      throw new ApiError(response.status, 'invalid_response', `GOCheap API trả nội dung không phải JSON (HTTP ${response.status})`);
    }
    if (!response.ok || payload?.success === false) {
      const err = payload?.error || {};
      let message = err.message || `HTTP ${response.status}`;
      const retryAfter = response.headers.get('retry-after');
      if (response.status === 429 && retryAfter) message += ` (thử lại sau ${retryAfter} giây)`;
      throw new ApiError(response.status, err.code || 'http_error', message, err.details);
    }
    return {
      data: payload?.data as T,
      pagination: payload?.pagination,
      replayed: response.headers.get('idempotent-replayed') === 'true',
    };
  }
}
