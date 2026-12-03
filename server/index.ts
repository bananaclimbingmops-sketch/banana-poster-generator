/**
 * 生产服务器
 *
 * 功能：
 * 1. 静态文件服务（Vite 构建产物）
 * 2. /api/remove-bg 和 /api/health 反向代理到 rembg Python 服务（端口 5001）
 *    - rembg 按需启动：第一次收到请求时才启动，空闲 10 分钟后自动退出
 * 3. /api/sticker/* 反向代理到贴纸合成 Python 服务（端口 5002）
 * 4. helmet 安全响应头
 * 5. compression Gzip 压缩
 * 6. morgan 访问日志
 * 7. SIGTERM 优雅关闭
 */
import express from "express";
import { createServer } from "http";
import path from "path";
import { fileURLToPath } from "url";
import { spawn } from "child_process";
import http from "http";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const app = express();
  const server = createServer(app);

  const isProduction = process.env.NODE_ENV === "production";
  const port = Number(process.env.PORT) || 3000;
  let shuttingDown = false;

  // ── rembg 按需启动管理 ────────────────────────────────────────────────────
  const rembgScriptPath = path.resolve(__dirname, "..", "rembg_server.py");
  let rembgProcess: ReturnType<typeof spawn> | null = null;
  let rembgReady = false;
  let rembgStarting = false;
  let rembgReadyCallbacks: Array<(err?: Error) => void> = [];

  function startRembg(): void {
    if (rembgStarting || rembgReady) return;
    rembgStarting = true;
    rembgReady = false;
    console.log("[rembg] Starting rembg service on demand...");

    const proc = spawn("python3.11", [rembgScriptPath], {
      detached: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    rembgProcess = proc;
    let settled = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let healthReq: http.ClientRequest | undefined;
    const startupTimer = setTimeout(() => {
      console.warn("[rembg] Startup timeout (30s).");
      settle(new Error("rembg startup timeout"));
    }, 30000);

    function settle(err?: Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(startupTimer);
      if (pollTimer) clearTimeout(pollTimer);
      healthReq?.destroy();
      rembgStarting = false;
      rembgReady = !err;
      if (err) {
        rembgProcess = null;
        try { proc.kill(); } catch { /* ignore */ }
      } else {
        console.log("[rembg] Service HTTP health is ready.");
      }
      const cbs = rembgReadyCallbacks.splice(0);
      cbs.forEach(cb => cb(err));
    }

    function pollHealth(): void {
      if (settled) return;
      let probeFinished = false;
      const retry = () => {
        if (probeFinished || settled) return;
        probeFinished = true;
        pollTimer = setTimeout(pollHealth, 500);
      };
      healthReq = http.get("http://127.0.0.1:5001/api/health", (healthRes) => {
        let body = "";
        healthRes.setEncoding("utf8");
        healthRes.on("data", (chunk: string) => {
          body += chunk;
          if (body.length > 4096) healthReq?.destroy();
        });
        healthRes.on("error", retry);
        healthRes.on("end", () => {
          if (settled) return;
          try {
            if (healthRes.statusCode === 200 && JSON.parse(body).status === "ok") {
              probeFinished = true;
              settle();
              return;
            }
          } catch { /* invalid health response is not ready */ }
          retry();
        });
      });
      healthReq.on("error", retry);
      healthReq.setTimeout(1000, () => healthReq?.destroy());
    }

    proc.stdout?.on("data", (d: Buffer) => console.log("[rembg]", d.toString().trim()));
    proc.stderr?.on("data", (d: Buffer) => console.error("[rembg]", d.toString().trim()));
    proc.on("error", () => {
      console.error("[rembg] Process spawn failed.");
      settle(new Error("rembg spawn failed"));
    });
    proc.on("exit", (code: number | null) => {
      console.log(`[rembg] Process exited with code ${code}. Will restart on next request.`);
      if (!settled) {
        settle(new Error("rembg exited before ready"));
      } else if (rembgProcess === proc) {
        rembgProcess = null;
        rembgReady = false;
        rembgStarting = false;
      }
    });
    pollHealth();
  }

  function ensureRembgReady(callback: (err?: Error) => void): void {
    if (rembgReady) {
      callback();
      return;
    }
    rembgReadyCallbacks.push(callback);
    if (!rembgStarting) {
      startRembg();
    }
  }

  // ── rembg 请求中间件：按需启动后再代理 ──────────────────────────────────
  const rembgErrorReasons: Record<string, { status: number; message: string }> = {
    POOF_NOT_CONFIGURED: { status: 503, message: "精准抠图服务尚未配置，请选择免费抠图或稍后重试" },
    POOF_AUTH_ERROR: { status: 503, message: "精准抠图服务认证失败，请联系管理员或选择免费抠图" },
    POOF_CREDITS_EXHAUSTED: { status: 402, message: "精准抠图额度已用尽，请选择免费抠图或联系管理员充值" },
    POOF_RATE_LIMITED: { status: 429, message: "精准抠图请求过于频繁，请稍后重试或选择免费抠图" },
    POOF_TIMEOUT: { status: 504, message: "精准抠图请求超时，请稍后重试" },
    POOF_CONNECTION_ERROR: { status: 503, message: "精准抠图服务暂不可用，请稍后重试" },
    POOF_UPSTREAM_ERROR: { status: 502, message: "精准抠图服务处理失败，请稍后重试" },
    POOF_INVALID_OUTPUT: { status: 502, message: "精准抠图未返回有效透明PNG，请稍后重试" },
    REMBG_PROCESSING_ERROR: { status: 502, message: "抠图处理失败，请检查图片后重试" },
  };
  function proxyToRembg(req: express.Request, res: express.Response): void {
    let completed = false;
    let proxyReq: http.ClientRequest | undefined;
    // 包含冷启动的总预算 100s < Python 105s < 贴纸外层代理 120s。
    const timer = setTimeout(() => {
      fail(504, "抠图请求超时，请稍后重试");
    }, 100000);
    const cleanup = () => {
      completed = true;
      clearTimeout(timer);
    };
    res.on("finish", cleanup);
    res.on("close", () => {
      cleanup();
      proxyReq?.destroy();
    });
    function fail(status: number, message: string, reasonCode?: string): void {
      if (completed) return;
      cleanup();
      if (res.headersSent) {
        res.destroy();
      } else {
        res.status(status).json({ success: false, error_code: "REMBG_FAILED", error: message, ...(reasonCode ? { reason_code: reasonCode } : {}) });
      }
      proxyReq?.destroy();
    }
    ensureRembgReady((err) => {
      if (completed) return;
      if (err) {
        const timedOut = err.message === "rembg startup timeout";
        fail(timedOut ? 504 : 503, timedOut ? "抠图服务启动超时，请稍后重试" : "抠图服务启动失败，请稍后重试");
        return;
      }

      // 手动代理请求到 rembg
      const options: http.RequestOptions = {
        hostname: "127.0.0.1",
        port: 5001,
        path: req.originalUrl,
        method: req.method,
        headers: req.headers,
      };

      proxyReq = http.request(options, (proxyRes) => {
        if (completed) {
          proxyRes.destroy();
          return;
        }
        if ((proxyRes.statusCode || 200) >= 400) {
          const status = proxyRes.statusCode === 503 || proxyRes.statusCode === 504 ? proxyRes.statusCode : 502;
          let errorBody = "";
          const upstreamFailure = () => {
            // 仅接受固定契约+白名单原因，绝不透传上游提示、正文或任意reason_code。
            try {
              const data = JSON.parse(errorBody);
              const reason = data?.reason_code;
              if (data?.success === false && data?.error_code === "REMBG_FAILED" && typeof reason === "string" && Object.prototype.hasOwnProperty.call(rembgErrorReasons, reason)) {
                const safe = rembgErrorReasons[reason];
                fail(safe.status, safe.message, reason);
                return;
              }
            } catch { /* unknown response falls through to a fixed safe error */ }
            if (errorBody.includes("api_sunset") || errorBody.includes("API Sunset")) {
              fail(502, "精准抠图服务的旧 API 已停止服务，当前无法使用。可选择免费抠图，或手动关闭 AI 自动抠图后生成。", "API_SUNSET");
            } else {
              fail(status, status === 504 ? "抠图请求超时，请稍后重试" : "抠图服务处理失败，请稍后重试");
            }
          };
          proxyRes.setEncoding("utf8");
          proxyRes.on("data", (chunk: string) => {
            errorBody = (errorBody + chunk).slice(0, 8192);
          });
          proxyRes.on("end", upstreamFailure);
          proxyRes.on("error", upstreamFailure);
          return;
        }
        res.writeHead(proxyRes.statusCode || 200, proxyRes.headers);
        proxyRes.on("error", () => fail(502, "抠图服务响应失败，请稍后重试"));
        proxyRes.pipe(res, { end: true });
      });

      proxyReq.on("error", () => {
        console.error("[rembg] Proxy request failed.");
        fail(502, "抠图服务连接失败，请稍后重试");
      });

      req.pipe(proxyReq, { end: true });
    });
  }

  // ── 启动贴纸合成 Python 微服务（常驻，内存占用小）────────────────────────
  const stickerScriptPath = path.resolve(__dirname, "..", "sticker_server.py");
  const spawnSticker = () => spawn("python3.11", [stickerScriptPath], {
      detached: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, REMBG_SERVER_URL: `http://127.0.0.1:${port}/api/remove-bg` },
    });
  let stickerProcess = spawnSticker();
  let stickerRestartTimer: ReturnType<typeof setTimeout> | undefined;

  function attachStickerListeners(proc: ReturnType<typeof spawn>) {
    proc.stdout?.on("data", (d: Buffer) =>
      console.log("[sticker]", d.toString().trim()),
    );
    proc.stderr?.on("data", (d: Buffer) =>
      console.error("[sticker]", d.toString().trim()),
    );
    const restart = () => {
      if (shuttingDown || stickerRestartTimer) return;
      console.warn("[sticker] process unavailable, restarting in 3s...");
      stickerRestartTimer = setTimeout(() => {
        stickerRestartTimer = undefined;
        if (shuttingDown) return;
        console.log("[sticker] Restarting sticker service...");
        stickerProcess = spawnSticker();
        attachStickerListeners(stickerProcess);
      }, 3000);
    };
    proc.on("exit", restart);
    proc.on("error", restart);
  }

  attachStickerListeners(stickerProcess);
  console.log("[server] sticker Python service starting on port 5002...");

  // ── 安全中间件：helmet ──────────────────────────────────────────────────────
  if (isProduction) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { default: helmet } = await import("helmet" as any);
      app.use(helmet({
        contentSecurityPolicy: false,
        crossOriginResourcePolicy: { policy: 'cross-origin' },
        crossOriginEmbedderPolicy: false,
      }));
      console.log("[server] helmet security headers enabled");
    } catch {
      console.warn("[server] helmet not installed, skipping");
    }

    // ── 压缩中间件：compression ───────────────────────────────────────────────
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { default: compression } = await import("compression" as any);
      app.use(compression());
      console.log("[server] gzip compression enabled");
    } catch {
      console.warn("[server] compression not installed, skipping");
    }
  }

  // ── 访问日志：morgan ────────────────────────────────────────────────────────
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { default: morgan } = await import("morgan" as any);
    app.use(morgan(isProduction ? "combined" : "dev"));
  } catch {
    console.warn("[server] morgan not installed, skipping");
  }

  // ── /api/sticker/* 反向代理到贴纸合成服务（端口 5002）─────────────────────
  const { createProxyMiddleware } = await import("http-proxy-middleware");
  app.use(
    "/api/sticker",
    createProxyMiddleware({
      target: "http://127.0.0.1:5002",
      changeOrigin: true,
      pathRewrite: { "^/": "/api/sticker/" },
      proxyTimeout: 120000,
      timeout: 120000,
    }),
  );

  // ── /api/remove-bg 和 /api/health 按需启动 rembg ──────────────────────────
  app.use("/api/remove-bg", (req, res) => proxyToRembg(req, res));
  app.use("/api/health", (req, res) => proxyToRembg(req, res));

  // ── 静态文件服务 ────────────────────────────────────────────────────────────
  const staticPath = path.resolve(__dirname, "..", "dist", "public");

  app.use(
    express.static(staticPath, {
      maxAge: isProduction ? "1d" : 0,
      setHeaders(res, filePath) {
        if (filePath.endsWith(".html")) {
          res.setHeader("Cache-Control", "no-cache");
        }
      },
    }),
  );

  // ── 域名验证文件 ────────────────────────────────────────────────────────────
  app.get("/aae062b3f7d8de5c12e1686f2688ce9b.txt", (_req, res) => {
    res.setHeader("Content-Type", "text/plain");
    res.send("fa0ebf200013048823d8f474d1ab1e5c563f3b8a");
  });

  // ── 客户端路由回退 ──────────────────────────────────────────────────────────
  app.get("*", (_req, res) => {
    res.sendFile(path.join(staticPath, "index.html"));
  });

  server.timeout = 150000;
  server.keepAliveTimeout = 150000;

  server.listen(port, () => {
    console.log(
      `[server] Running on http://localhost:${port}/ (${process.env.NODE_ENV ?? "development"})`,
    );
  });

  // ── 优雅关闭 ────────────────────────────────────────────────────────────────
  process.on("SIGTERM", () => {
    console.log("[server] SIGTERM received, shutting down...");
    shuttingDown = true;
    if (stickerRestartTimer) clearTimeout(stickerRestartTimer);
    try { if (rembgProcess) rembgProcess.kill(); } catch { /* ignore */ }
    try { stickerProcess.kill(); } catch { /* ignore */ }
    server.close(() => {
      console.log("[server] HTTP server closed");
      process.exit(0);
    });
  });
}

startServer().catch((err) => {
  console.error("[server] Failed to start:", err);
  process.exit(1);
});
