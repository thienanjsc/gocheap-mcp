/**
 * Máy chủ OAuth tối giản cho bản MCP từ xa.
 *
 * Claude.ai và ChatGPT kết nối MCP từ xa bằng OAuth (đăng ký client động + PKCE), không có ô để dán API key.
 * Ở bước uỷ quyền, GOCheap hiện một trang để đối tác nhập API key; key được kiểm tra với Open API rồi gói
 * (đã mã hoá) vào token. Mỗi lần AI gọi công cụ, server mở token lấy lại key và gọi Open API như bản cục bộ.
 * Không lưu gì xuống đĩa: client_id, mã uỷ quyền và token đều là dữ liệu mã hoá bằng MCP_SECRET (xem seal.ts).
 */
import { randomBytes } from 'node:crypto';
import type { Request, Response } from 'express';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthClientInformationFull, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { modeOfKey } from './client.js';
import { Sealer } from './seal.js';

const REQUEST_TTL = 10 * 60; // trang nhập key mở tối đa 10 phút
const CODE_TTL = 5 * 60;
const ACCESS_TTL = 60 * 60;
const REFRESH_TTL = 30 * 24 * 60 * 60;

export interface OAuthOptions {
  sealer: Sealer;
  /** Địa chỉ /mcp công khai; token chỉ dùng được cho đúng địa chỉ này. */
  resourceUrl: URL;
  /** Gọi thử Open API bằng key: trả null nếu dùng được, hoặc thông báo lỗi để hiện cho người dùng. */
  verifyKey: (apiKey: string) => Promise<string | null>;
  /** Số lần nhập key tối đa mỗi IP trong 10 phút. */
  maxAttemptsPerIp?: number;
}

type RequestPayload = { c: string; ru: string; cc: string; st?: string; sc?: string[]; rs?: string };
type CodePayload = { c: string; ru: string; cc: string; key: string; sc?: string[]; rs?: string; j: string };
type TokenPayload = { c: string; key: string; sc?: string[]; rs?: string };

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] as string);

const sameResource = (a: string, b: string) => a.replace(/#.*$/, '').replace(/\/$/, '') === b.replace(/#.*$/, '').replace(/\/$/, '');

export class GoCheapOAuthProvider implements OAuthServerProvider {
  private readonly usedCodes = new Map<string, number>();
  private readonly attempts = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly options: OAuthOptions) {}

  get clientsStore(): OAuthRegisteredClientsStore {
    const { sealer } = this.options;
    return {
      getClient: (clientId: string) => {
        const opened = sealer.open<{ info: Omit<OAuthClientInformationFull, 'client_id'> }>('client', clientId);
        return opened ? { ...opened.info, client_id: clientId } : undefined;
      },
      registerClient: (client) => {
        const { client_id: _ignored, ...info } = client as OAuthClientInformationFull;
        return { ...info, client_id: sealer.seal('client', { info }, 0) };
      },
    };
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const request = this.options.sealer.seal(
      'request',
      {
        c: client.client_id,
        ru: params.redirectUri,
        cc: params.codeChallenge,
        st: params.state,
        sc: params.scopes,
        rs: params.resource?.href,
      } satisfies RequestPayload,
      REQUEST_TTL,
    );
    this.renderPage(res, 200, { request, clientName: client.client_name, redirectUri: params.redirectUri });
  }

  /** POST /authorize/confirm: người dùng bấm Cho phép (kèm API key) hoặc Từ chối. */
  readonly confirm = async (req: Request, res: Response): Promise<void> => {
    const body = (req.body || {}) as Record<string, string>;
    const pending = this.options.sealer.open<RequestPayload>('request', String(body.request || ''));
    if (!pending) {
      this.renderMessage(res, 400, 'Phiên kết nối đã hết hạn. Hãy quay lại Claude hoặc ChatGPT và bấm kết nối lại.');
      return;
    }
    if (body.action === 'deny') {
      res.redirect(302, this.redirectWith(pending.ru, { error: 'access_denied', state: pending.st }));
      return;
    }

    const show = (status: number, error: string) =>
      this.renderPage(res, status, { request: String(body.request), redirectUri: pending.ru, error });

    if (!this.allowAttempt(req.ip || 'unknown')) {
      show(429, 'Bạn đã thử quá nhiều lần. Vui lòng đợi 10 phút rồi thử lại.');
      return;
    }
    const apiKey = String(body.api_key || '').trim();
    if (!modeOfKey(apiKey)) {
      show(400, 'API key phải bắt đầu bằng gc_test_ hoặc gc_live_.');
      return;
    }
    const problem = await this.options.verifyKey(apiKey);
    if (problem) {
      show(400, problem);
      return;
    }

    const code = this.options.sealer.seal(
      'code',
      { c: pending.c, ru: pending.ru, cc: pending.cc, key: apiKey, sc: pending.sc, rs: pending.rs, j: randomBytes(12).toString('hex') } satisfies CodePayload,
      CODE_TTL,
    );
    res.redirect(302, this.redirectWith(pending.ru, { code, state: pending.st }));
  };

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    return this.openCode(client, authorizationCode).cc;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
  ): Promise<OAuthTokens> {
    const code = this.openCode(client, authorizationCode);
    if (redirectUri !== undefined && redirectUri !== code.ru) throw new InvalidGrantError('redirect_uri không khớp');
    this.pruneUsedCodes();
    if (this.usedCodes.has(code.j)) throw new InvalidGrantError('Mã uỷ quyền đã được dùng');
    this.usedCodes.set(code.j, code.exp);
    return this.issueTokens({ c: code.c, key: code.key, sc: code.sc, rs: code.rs });
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string): Promise<OAuthTokens> {
    const token = this.options.sealer.open<TokenPayload>('refresh', refreshToken);
    if (!token || token.c !== client.client_id) throw new InvalidGrantError('Refresh token không hợp lệ hoặc đã hết hạn');
    return this.issueTokens({ c: token.c, key: token.key, sc: token.sc, rs: token.rs });
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const opened = this.options.sealer.open<TokenPayload>('access', token);
    if (!opened) throw new InvalidTokenError('Token không hợp lệ hoặc đã hết hạn');
    if (opened.rs && !sameResource(opened.rs, this.options.resourceUrl.href)) {
      throw new InvalidTokenError('Token không dành cho máy chủ này');
    }
    return {
      token,
      clientId: opened.c,
      scopes: opened.sc || [],
      expiresAt: opened.exp,
      extra: { apiKey: opened.key },
    };
  }

  private issueTokens(payload: TokenPayload): OAuthTokens {
    const { sealer } = this.options;
    return {
      access_token: sealer.seal('access', payload, ACCESS_TTL),
      token_type: 'Bearer',
      expires_in: ACCESS_TTL,
      refresh_token: sealer.seal('refresh', payload, REFRESH_TTL),
      scope: payload.sc?.join(' '),
    };
  }

  private openCode(client: OAuthClientInformationFull, authorizationCode: string) {
    const code = this.options.sealer.open<CodePayload>('code', authorizationCode);
    if (!code || code.c !== client.client_id) throw new InvalidGrantError('Mã uỷ quyền không hợp lệ hoặc đã hết hạn');
    return code;
  }

  private pruneUsedCodes() {
    const now = Math.floor(Date.now() / 1000);
    for (const [id, exp] of this.usedCodes) if (exp < now) this.usedCodes.delete(id);
  }

  private allowAttempt(ip: string): boolean {
    const now = Date.now();
    const max = this.options.maxAttemptsPerIp ?? 10;
    const entry = this.attempts.get(ip);
    if (!entry || entry.resetAt < now) {
      if (this.attempts.size > 10_000) this.attempts.clear();
      this.attempts.set(ip, { count: 1, resetAt: now + 10 * 60 * 1000 });
      return true;
    }
    entry.count += 1;
    return entry.count <= max;
  }

  private redirectWith(redirectUri: string, params: Record<string, string | undefined>): string {
    const url = new URL(redirectUri);
    for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, value);
    return url.href;
  }

  private setPageHeaders(res: Response) {
    res.set({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      // Không đặt form-action: trình duyệt áp nó cả cho bước chuyển hướng về Claude/ChatGPT sau khi gửi form.
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'",
    });
  }

  private renderPage(res: Response, status: number, view: { request: string; clientName?: string; redirectUri: string; error?: string }) {
    let app = 'Ứng dụng AI';
    try {
      app = view.clientName?.trim() || new URL(view.redirectUri).host;
    } catch {
      /* giữ tên mặc định */
    }
    this.setPageHeaders(res);
    res.status(status).send(
      layout(`
      <h1>Kết nối GOCheap</h1>
      <p><b>${escapeHtml(app)}</b> muốn báo giá, đặt, xem và huỷ chuyến GOCheap thay cho tài khoản đối tác của bạn.</p>
      ${view.error ? `<p class="error">${escapeHtml(view.error)}</p>` : ''}
      <form method="post" action="/authorize/confirm">
        <input type="hidden" name="request" value="${escapeHtml(view.request)}">
        <label for="api_key">API key đối tác</label>
        <input id="api_key" name="api_key" type="password" autocomplete="off" spellcheck="false" placeholder="gc_test_... hoặc gc_live_..." required>
        <p class="hint">Key do GOCheap cấp cho doanh nghiệp của bạn. Key <code>gc_test_</code> chỉ đặt chuyến thử trên sandbox; key <code>gc_live_</code> đặt chuyến thật.</p>
        <div class="actions">
          <button type="submit" name="action" value="allow">Cho phép</button>
          <button type="submit" name="action" value="deny" class="secondary" formnovalidate>Từ chối</button>
        </div>
      </form>
      <p class="hint">Chưa có API key? Liên hệ GOCheap tại <a href="https://developer.gocheap.app">developer.gocheap.app</a>.</p>`),
    );
  }

  private renderMessage(res: Response, status: number, message: string) {
    this.setPageHeaders(res);
    res.status(status).send(layout(`<h1>Kết nối GOCheap</h1><p class="error">${escapeHtml(message)}</p>`));
  }
}

const layout = (content: string) => `<!doctype html>
<html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kết nối GOCheap</title>
<style>
  body { font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: #f6f7f9; color: #1f2933; margin: 0; }
  main { max-width: 440px; margin: 48px auto; background: #fff; border-radius: 12px; padding: 28px; box-shadow: 0 1px 4px rgba(0,0,0,.08); }
  h1 { font-size: 22px; margin: 0 0 12px; color: #f26722; }
  label { display: block; font-weight: 600; margin: 18px 0 6px; }
  input[type=password] { width: 100%; box-sizing: border-box; padding: 10px 12px; font-size: 15px; border: 1px solid #c8ced6; border-radius: 8px; }
  .hint { font-size: 13px; color: #5f6b7a; }
  .error { background: #fdecea; color: #a12a1b; padding: 10px 12px; border-radius: 8px; }
  .actions { display: flex; gap: 10px; margin-top: 18px; }
  button { flex: 1; padding: 11px; font-size: 15px; border: 0; border-radius: 8px; background: #f26722; color: #fff; cursor: pointer; }
  button.secondary { background: #e6e9ee; color: #1f2933; }
  a { color: #f26722; }
</style></head>
<body><main>${content}</main></body></html>`;
