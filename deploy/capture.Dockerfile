# 取像瀏覽器（P7-2，計畫 D5）：只有無畫面 Chromium，用 CPU 畫 3D。除錯埠只聽 loopback，由同一個網路命名空間的
# factory 連進來；沒有資料卷、密鑰與專案程式。沒有 fontconfig 時 Chromium 一開頁就當掉。版本跟容量試驗相同。Chrome for Testing 的 Linux 版只有 x86_64。
FROM --platform=linux/amd64 node:24-bookworm-slim AS browser
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates unzip \
  && npx --yes @puppeteer/browsers@2 install chrome-headless-shell@154.0.8037.57 --path /browser \
  && mv /browser/chrome-headless-shell/*/chrome-headless-shell-linux64 /opt/chrome

FROM --platform=linux/amd64 debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends fontconfig fonts-dejavu-core libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 \
    libdbus-1-3 libexpat1 libgbm1 libglib2.0-0 libnspr4 libnss3 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 \
    libxfixes3 libxkbcommon0 libxrandr2 tini \
  && rm -rf /var/lib/apt/lists/* && useradd --uid 10001 --create-home capture
COPY --from=browser /opt/chrome /opt/chrome
USER capture
# --no-sandbox：容器拿掉全部權限，Chromium 自己的沙箱起不來。頁面只載入本機建置檔，其他網域都解析不到
ENTRYPOINT ["tini", "--", "/opt/chrome/chrome-headless-shell", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=9222", \
  "--user-data-dir=/tmp/profile", "--no-first-run", "--no-sandbox", "--disable-dev-shm-usage", "--window-size=1280,800", \
  "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "about:blank"]
