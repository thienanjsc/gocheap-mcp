/**
 * Bản MCP từ xa (Streamable HTTP) cho Claude.ai, ChatGPT và các ứng dụng kết nối MCP qua URL.
 *
 * Người dùng thêm địa chỉ https://<máy chủ>/mcp, đăng nhập bằng API key đối tác ở trang GOCheap (OAuth),
 * rồi trò chuyện để báo giá, đặt, xem và huỷ chuyến. Công cụ giống hệt bản cục bộ (tools.ts).
 *
 * Biến môi trường:
 *   MCP_PUBLIC_URL            địa chỉ công khai, ví dụ https://mcp.gocheap.vn (bắt buộc)
 *   MCP_SECRET                chuỗi ngẫu nhiên >= 32 ký tự để mã hoá token (bắt buộc, giữ bí mật)
 *   GOCHEAP_SANDBOX_URL       base URL Open API sandbox, dùng cho key gc_test_
 *   GOCHEAP_LIVE_URL          base URL Open API production, dùng cho key gc_live_
 *   GOCHEAP_ALLOW_LIVE_WRITE  true để key gc_live_ được tạo và huỷ chuyến
 *   GOCHEAP_LANGUAGE          vi (mặc định) hoặc en
 *   PORT, HOST                mặc định 8096, 127.0.0.1 (đặt sau nginx)
 *   TRUST_PROXY               số proxy phía trước, mặc định 1
 */
import express, { type Request, type Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { ApiError, GoCheapClient, modeOfKey, normalizeBaseUrl, type ClientConfig } from './client.js';
import { GoCheapOAuthProvider } from './oauth.js';
import { Sealer } from './seal.js';
import { registerTools, serverInstructions } from './tools.js';

export interface RemoteConfig {
  publicUrl: URL;
  secret: string;
  sandboxUrl?: string;
  liveUrl?: string;
  allowLiveWrite: boolean;
  language: 'vi' | 'en';
  trustProxy: number;
}

export function loadRemoteConfig(env: NodeJS.ProcessEnv = process.env): RemoteConfig {
  const publicUrl = new URL(normalizeBaseUrl(env.MCP_PUBLIC_URL, 'MCP_PUBLIC_URL'));
  const sandboxUrl = env.GOCHEAP_SANDBOX_URL ? normalizeBaseUrl(env.GOCHEAP_SANDBOX_URL, 'GOCHEAP_SANDBOX_URL') : undefined;
  const liveUrl = env.GOCHEAP_LIVE_URL ? normalizeBaseUrl(env.GOCHEAP_LIVE_URL, 'GOCHEAP_LIVE_URL') : undefined;
  if (!sandboxUrl && !liveUrl) throw new Error('Cần ít nhất một trong GOCHEAP_SANDBOX_URL, GOCHEAP_LIVE_URL');
  return {
    publicUrl,
    secret: env.MCP_SECRET || '',
    sandboxUrl,
    liveUrl,
    allowLiveWrite: env.GOCHEAP_ALLOW_LIVE_WRITE === 'true',
    language: env.GOCHEAP_LANGUAGE === 'en' ? 'en' : 'vi',
    trustProxy: Number(env.TRUST_PROXY ?? 1),
  };
}

/** Cấu hình gọi Open API cho một key; null nếu máy chủ không mở môi trường của key đó. */
export function clientConfigFor(remote: RemoteConfig, apiKey: string): ClientConfig | null {
  const mode = modeOfKey(apiKey);
  const baseUrl = mode === 'test' ? remote.sandboxUrl : mode === 'live' ? remote.liveUrl : undefined;
  if (!mode || !baseUrl) return null;
  return { baseUrl, apiKey, mode, allowLiveWrite: remote.allowLiveWrite, language: remote.language };
}

export function createApp(remote: RemoteConfig, fetchImpl: typeof fetch = fetch) {
  const sealer = new Sealer(remote.secret);
  const mcpUrl = new URL('/mcp', remote.publicUrl);

  const verifyKey = async (apiKey: string): Promise<string | null> => {
    const config = clientConfigFor(remote, apiKey);
    if (!config) {
      return modeOfKey(apiKey) === 'live'
        ? 'Máy chủ này chưa mở cho key production (gc_live_).'
        : 'Máy chủ này chưa mở cho key sandbox (gc_test_).';
    }
    try {
      await new GoCheapClient(config, fetchImpl).request('GET', '/services');
      return null;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return 'API key không đúng hoặc đã bị thu hồi.';
      if (error instanceof ApiError && error.status === 403) {
        return 'Tài khoản đối tác chưa được phép gọi từ máy chủ MCP của GOCheap (có thể do giới hạn IP). Liên hệ GOCheap để được mở.';
      }
      console.error(`verifyKey: ${(error as Error).message}`);
      return 'Không kiểm tra được API key lúc này, vui lòng thử lại sau.';
    }
  };

  const provider = new GoCheapOAuthProvider({ sealer, resourceUrl: mcpUrl, verifyKey });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', remote.trustProxy);

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: remote.publicUrl,
      resourceServerUrl: mcpUrl,
      scopesSupported: ['gocheap'],
      resourceName: 'GOCheap',
      serviceDocumentationUrl: new URL('https://developer.gocheap.app/docs/huong-dan/mcp'),
    }),
  );
  app.post('/authorize/confirm', express.urlencoded({ extended: false, limit: '16kb' }), provider.confirm);

  const bearer = requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) });

  app.post('/mcp', bearer, express.json({ limit: '1mb' }), async (req: Request, res: Response) => {
    const apiKey = String(req.auth?.extra?.apiKey || '');
    const config = clientConfigFor(remote, apiKey);
    if (!config) {
      res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Token không còn dùng được, hãy kết nối lại.' }, id: null });
      return;
    }
    // Không giữ phiên: mỗi yêu cầu dựng server mới với đúng key của người gọi.
    const server = new McpServer({ name: 'gocheap', version: '0.2.0' }, { instructions: serverInstructions(config.mode) });
    registerTools(server, new GoCheapClient(config, fetchImpl));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error(`mcp: ${(error as Error).message}`);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Lỗi máy chủ' }, id: null });
      }
    }
  });

  const methodNotAllowed = (_req: Request, res: Response) => {
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  };
  app.get('/mcp', methodNotAllowed);
  app.delete('/mcp', methodNotAllowed);

  app.get('/', (_req, res) => {
    res.type('text/plain; charset=utf-8').send(`GOCheap MCP. Thêm địa chỉ ${mcpUrl.href} vào Claude hoặc ChatGPT. Hướng dẫn: https://developer.gocheap.app/docs/huong-dan/mcp`);
  });

  return app;
}

const isMain = process.argv[1] && /gocheap-mcp-http\.mjs$|http\.js$/.test(process.argv[1]);
if (isMain) {
  try {
    const remote = loadRemoteConfig();
    const port = Number(process.env.PORT || 8096);
    const host = process.env.HOST || '127.0.0.1';
    createApp(remote).listen(port, host, () => {
      console.log(`gocheap-mcp-http đang chạy tại ${host}:${port}, công khai ở ${new URL('/mcp', remote.publicUrl).href}`);
    });
  } catch (error) {
    console.error(`gocheap-mcp-http: ${(error as Error).message}`);
    process.exit(1);
  }
}
