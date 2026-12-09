# Bản MCP từ xa: chỉ cần file đã đóng gói, không cần node_modules.
# Build từ thư mục gốc repo: docker build -f deploy/Dockerfile -t gocheap-mcp-http .
FROM node:20-alpine
WORKDIR /app
COPY dist/gocheap-mcp-http.mjs ./
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8096
USER node
EXPOSE 8096
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8096/healthz || exit 1
CMD ["node", "gocheap-mcp-http.mjs"]
