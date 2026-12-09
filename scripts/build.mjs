// Đóng gói hai file chạy độc lập (không cần npm install khi dùng):
//   dist/gocheap-mcp.mjs       bản cục bộ (stdio) cho Claude Code, Claude Desktop, Cursor, VS Code
//   dist/gocheap-mcp-http.mjs  bản từ xa (HTTP + OAuth) cho Claude.ai, ChatGPT
import { build } from 'esbuild';

const common = { bundle: true, platform: 'node', target: 'node20', format: 'esm', logLevel: 'info' };

await build({ ...common, entryPoints: ['src/index.ts'], outfile: 'dist/gocheap-mcp.mjs', banner: { js: '#!/usr/bin/env node' } });

// express và các thư viện của nó dùng require() kiểu CommonJS: cấp require cho bản ESM.
await build({
  ...common,
  entryPoints: ['src/http.ts'],
  outfile: 'dist/gocheap-mcp-http.mjs',
  banner: { js: "#!/usr/bin/env node\nimport { createRequire as __gcCreateRequire } from 'node:module';\nconst require = __gcCreateRequire(import.meta.url);" },
});
