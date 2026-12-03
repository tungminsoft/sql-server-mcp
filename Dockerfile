# sql-server-mcp - image Docker.
#
# Trong mạng Docker, app gọi http://sql-server-mcp:47201/mcp (đặt SQL_SERVER_MCP_ALLOWED_HOSTS
# = tên service). Trang quản trị chỉ nhận Host 127.0.0.1/localhost: muốn mở từ máy chủ thì gắn
# cổng ra đúng loopback `-p 127.0.0.1:47201:47201`, không gắn 0.0.0.0.

FROM node:24-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run compile && npm prune --omit=dev

FROM node:24-slim
ENV NODE_ENV=production \
    SQL_SERVER_MCP_HOST=0.0.0.0 \
    SQL_SERVER_MCP_PORT=47201 \
    SQL_SERVER_MCP_DATA=/data
WORKDIR /app
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/out ./out
COPY public ./public
COPY package.json LICENSE ./
# Dữ liệu (chuỗi kết nối mã hoá, khoá, nhật ký) chỉ user `node` đọc được.
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
USER node
VOLUME ["/data"]
EXPOSE 47201
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:47201/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "out/index.js"]
