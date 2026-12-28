import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

// -----------------------------------------------------------
// 教材静态资源：图片/OCR/目录共 20 多 MB，不进 Vite 打包（不放进 public/，
// 打包时不会被复制进 dist），开发时由这个中间件从工程外的 ../textbook 直接服务；
// 线上则把同一目录传到站点根下的 /textbook/，由 nginx 当普通静态文件托管。
// -----------------------------------------------------------
const textbookRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../textbook',
);
const TEXTBOOK_TYPES: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8',
};

function textbookStatic(): Plugin {
  const mw = (req: any, res: any, next: () => void) => {
    const url: string = (req.url || '').split('?')[0];
    if (!url.startsWith('/textbook/')) return next();
    let rel: string;
    try {
      rel = decodeURIComponent(url.slice('/textbook/'.length));
    } catch {
      res.statusCode = 400;
      res.end('bad path');
      return;
    }
    const fp = path.resolve(textbookRoot, rel);
    // 防目录穿越：只允许 textbookRoot 里面的文件
    if (fp !== textbookRoot && !fp.startsWith(textbookRoot + path.sep)) {
      res.statusCode = 403;
      res.end('forbidden');
      return;
    }
    fs.stat(fp, (err, st) => {
      if (err || !st.isFile()) {
        res.statusCode = 404;
        res.end('not found');
        return;
      }
      res.setHeader('Content-Type', TEXTBOOK_TYPES[path.extname(fp).toLowerCase()] ?? 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-cache');
      fs.createReadStream(fp).pipe(res);
    });
  };
  return {
    name: 'mathmate-textbook-static',
    configureServer(server) {
      server.middlewares.use(mw);
    },
    configurePreviewServer(server) {
      server.middlewares.use(mw);
    },
  };
}

export default defineConfig({
  plugins: [textbookStatic()],
  // -----------------------------------------------------------
  // 双入口：index.html 是生成式主应用，courseware.html 是互动课件板块。
  // 分成两个 HTML 而不是放进同一个 SPA，是为了让课件能单独打包、单独投屏，
  // 也为了在课件还没稳定时不牵连主应用。
  // -----------------------------------------------------------
  build: {
    rollupOptions: {
      input: {
        main: 'index.html',
        courseware: 'courseware.html',
      },
    },
  },
  server: {
    port: 5173,
    host: '127.0.0.1',
    // -----------------------------------------------------------
    // LLM 代理：浏览器直接调 api.deepseek.com 会被 CORS 拦下
    // （服务商不允许任意网页带着密钥访问它的接口）。
    // 让 vite 开发服务器替我们转发：页面只请求同源的 /llm-api，
    // vite 把它转发到真正的 API，浏览器以为自己在访问本机。
    // -----------------------------------------------------------
    proxy: {
      '/llm-api': {
        target: 'https://api.deepseek.com',
        changeOrigin: true,
        // 转发时把 "/llm-api" 前缀去掉：/llm-api/chat/completions
        //   → https://api.deepseek.com/chat/completions
        rewrite: (path) => path.replace(/^\/llm-api/, ''),
      },
      // -----------------------------------------------------------
      // 视觉模型代理（阶段 4）：同样的 CORS 问题，同样的解法。
      // 智谱的接口路径是 /api/paas/v4/...，所以：
      //   /vl-api/api/paas/v4/chat/completions
      //     → https://open.bigmodel.cn/api/paas/v4/chat/completions
      // -----------------------------------------------------------
      '/vl-api': {
        target: 'https://open.bigmodel.cn',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/vl-api/, ''),
      },
    },
  },
});
