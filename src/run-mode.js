// 三種執行模式（P7-2）。建置時就定下來，用不到的程式不會打包進去：
//   Mac 開發（npm run dev）       有服務，也有測試注入、工具腳本、匯出與 window.agentFactory
//   私有服務（npm run build:private） 有服務，沒有上面那些開發工具，也不能切 Hermes 佇列
//   GitHub Pages（npm run build）  靜態版，不呼叫任何後端
export const DEV = import.meta.env.DEV;
export const SERVICES = import.meta.env.DEV || import.meta.env.MODE === 'private';
