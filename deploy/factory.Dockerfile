# Agent Factory 私有服務（P7-2）。在 VPS 以外建置：docker build -f deploy/factory.Dockerfile -t agent-factory:<commit> .
# 執行映像只有執行依賴、伺服器與建置檔，沒有 Vite、測試、工具與設定檔（.dockerignore 也擋掉）。
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html studio.html app.html factory-agent-proposal.html vite.config.js ./
COPY public ./public
COPY src ./src
COPY services ./services
# D 視覺品管內嵌的報告圖
COPY docs/visuals/vision-report-failures.png ./docs/visuals/
RUN npm run build:private

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production TZ=Asia/Taipei
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force && mkdir /data /restore && chown node:node /data /restore
COPY server ./server
COPY src ./src
COPY services ./services
COPY --from=build /app/dist-private ./dist-private
USER node
VOLUME /data
CMD ["node", "server/index.js"]
