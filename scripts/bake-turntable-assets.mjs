/**
 * 构建期拟真黑胶唱机贴图烘焙脚本：
 * 通过项目内置 Vite 开发服务 + 本机无头 Edge/Chrome 真实 Chromium Canvas 2D 引擎，
 * 直接调用 src/utils/vinylTextureCore.ts 生成全部 17 张超采样 WebP 静态资产至 public/turntable/。
 * 修改 src/utils/vinylTexture/*.ts 后执行 `npm run bake:turntable` 即可一键重新烘焙。
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const outDir = path.join(repoRoot, "public", "turntable");

const EXPECTED_ASSET_COUNT = 17;

function getBrowserCandidates() {
  const localAppData = process.env.LOCALAPPDATA;
  const candidates = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ];
  if (localAppData) {
    candidates.push(
      path.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe")
    );
  }
  return candidates;
}

function findChromiumBinary() {
  const envBin = process.env.CHROME_BIN?.trim();
  if (envBin) {
    if (fs.existsSync(envBin)) return envBin;
    throw new Error(`环境变量 CHROME_BIN 指定的浏览器路径不存在: ${envBin}`);
  }
  for (const p of getBrowserCandidates()) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("未找到本机 Edge 或 Chrome 浏览器，无法执行无头 Canvas 烘焙（可通过 CHROME_BIN 指定路径）。");
}

const BAKE_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8" /></head>
<body>
<script type="module">
import {
  BEARING_CANVAS_SIZE,
  PLINTH_CANVAS_SIZE,
  REST_CANVAS_SIZE,
  TONEARM_METAL_SIZE,
  TONEARM_SHADOW_SIZE,
  VINYL_MICRO_SPIN_SIZE,
  VINYL_SHEEN_SIZE,
  VINYL_SURFACE_SIZE,
  renderBearingAssetsToContexts,
  renderPlinthToContext,
  renderTonearmAssetsToContexts,
  renderTonearmRestToContext,
  renderVinylMicroSpinToContext,
  renderVinylSheenToContext,
  renderVinylSurfaceToContext,
} from "/src/utils/vinylTextureCore.ts";

function makeCanvas(size) {
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D context unavailable");
  return [canvas, ctx];
}

function encodeWebp(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("toBlob failed"))),
      "image/webp",
      0.96
    );
  });
}

async function saveCanvas(name, canvas) {
  const blob = await encodeWebp(canvas);
  const res = await fetch("/__bake__/save?name=" + encodeURIComponent(name), {
    method: "POST",
    body: blob,
  });
  if (!res.ok) throw new Error("Save failed for " + name + ": " + res.status);
}

async function run() {
  try {
    const [cSurf, ctxSurf] = makeCanvas(VINYL_SURFACE_SIZE);
    renderVinylSurfaceToContext(ctxSurf);
    await saveCanvas("vinyl-surface.webp", cSurf);

    const [cSpin, ctxSpin] = makeCanvas(VINYL_MICRO_SPIN_SIZE);
    renderVinylMicroSpinToContext(ctxSpin);
    await saveCanvas("vinyl-micro-spin.webp", cSpin);

    const [cSheen, ctxSheen] = makeCanvas(VINYL_SHEEN_SIZE);
    renderVinylSheenToContext(ctxSheen);
    await saveCanvas("vinyl-sheen.webp", cSheen);

    for (const theme of ["light", "dark"]) {
      const [cPlinth, ctxPlinth] = makeCanvas(PLINTH_CANVAS_SIZE);
      renderPlinthToContext(theme, ctxPlinth);
      await saveCanvas(theme + "-plinth.webp", cPlinth);

      const [cBB, ctxBB] = makeCanvas(BEARING_CANVAS_SIZE);
      const [cBC, ctxBC] = makeCanvas(BEARING_CANVAS_SIZE);
      renderBearingAssetsToContexts(theme, ctxBB, ctxBC);
      await saveCanvas(theme + "-bearing-base.webp", cBB);
      await saveCanvas(theme + "-bearing-cap.webp", cBC);

      const [cRest, ctxRest] = makeCanvas(REST_CANVAS_SIZE);
      renderTonearmRestToContext(theme, ctxRest);
      await saveCanvas(theme + "-rest.webp", cRest);

      const [cMetal, ctxMetal] = makeCanvas(TONEARM_METAL_SIZE);
      const [cShadow, ctxShadow] = makeCanvas(TONEARM_SHADOW_SIZE);
      const [cContact, ctxContact] = makeCanvas(TONEARM_SHADOW_SIZE);
      renderTonearmAssetsToContexts(theme, ctxMetal, ctxShadow, ctxContact);
      await saveCanvas(theme + "-tonearm-metal.webp", cMetal);
      await saveCanvas(theme + "-tonearm-shadow.webp", cShadow);
      await saveCanvas(theme + "-tonearm-contact.webp", cContact);
    }

    await fetch("/__bake__/done", { method: "POST" });
  } catch (err) {
    await fetch("/__bake__/error", {
      method: "POST",
      body: String(err && err.stack ? err.stack : err),
    });
  }
}

run();
</script>
</body>
</html>`;

async function main() {
  const browserBin = findChromiumBinary();
  fs.mkdirSync(outDir, { recursive: true });

  let settled = false;
  let resolveDone;
  let rejectDone;
  const donePromise = new Promise((resolve, reject) => {
    resolveDone = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    rejectDone = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
  });

  let savedCount = 0;
  let totalBytes = 0;

  const server = await createServer({
    root: repoRoot,
    logLevel: "error",
    server: {
      host: "127.0.0.1",
      port: 0,
      strictPort: false,
    },
    plugins: [
      {
        name: "rondo-turntable-baker",
        configureServer(viteServer) {
          viteServer.middlewares.use(async (req, res, next) => {
            if (!req.url) return next();
            const url = new URL(req.url, "http://127.0.0.1");

            if (url.pathname === "/__bake__.html") {
              res.statusCode = 200;
              res.setHeader("Content-Type", "text/html; charset=utf-8");
              res.end(BAKE_HTML);
              return;
            }

            if (url.pathname === "/__bake__/save" && req.method === "POST") {
              const name = path.basename(url.searchParams.get("name") || "");
              if (!name || !name.endsWith(".webp")) {
                res.statusCode = 400;
                res.end("Invalid name");
                return;
              }
              const chunks = [];
              for await (const chunk of req) {
                chunks.push(chunk);
              }
              const buf = Buffer.concat(chunks);
              fs.writeFileSync(path.join(outDir, name), buf);
              savedCount += 1;
              totalBytes += buf.length;
              console.log(`  [${String(savedCount).padStart(2, " ")}/17] ${name.padEnd(28)} ${(buf.length / 1024).toFixed(1)} KB`);
              res.statusCode = 200;
              res.end("ok");
              return;
            }

            if (url.pathname === "/__bake__/done" && req.method === "POST") {
              res.statusCode = 200;
              res.end("ok");
              resolveDone();
              return;
            }

            if (url.pathname === "/__bake__/error" && req.method === "POST") {
              const chunks = [];
              for await (const chunk of req) {
                chunks.push(chunk);
              }
              res.statusCode = 200;
              res.end("ok");
              rejectDone(new Error(Buffer.concat(chunks).toString("utf8")));
              return;
            }

            next();
          });
        },
      },
    ],
  });

  await server.listen();
  const address = server.httpServer.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const targetUrl = `http://127.0.0.1:${port}/__bake__.html`;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rondo-bake-"));

  console.log(`开始烘焙唱机静态资产至 ${outDir} ...`);
  const child = spawn(
    browserBin,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      `--user-data-dir=${userDataDir}`,
      targetUrl,
    ],
    { stdio: "ignore" }
  );

  child.on("error", (err) => {
    rejectDone(new Error(`启动无头浏览器失败: ${err.message}`));
  });
  child.on("exit", (code, signal) => {
    if (!settled) {
      rejectDone(
        new Error(
          `无头浏览器在烘焙完成前异常退出 (code=${code ?? "null"}, signal=${signal ?? "null"})`
        )
      );
    }
  });

  const timeout = setTimeout(() => {
    rejectDone(new Error("烘焙超时（60s）"));
  }, 60_000);

  try {
    await donePromise;
    if (savedCount !== EXPECTED_ASSET_COUNT) {
      throw new Error(
        `烘焙产物数量不完整：期望 ${EXPECTED_ASSET_COUNT} 张，实际仅写入 ${savedCount} 张`
      );
    }
    console.log(`\n烘焙完成：共 ${savedCount} 张 WebP 资产，总计 ${(totalBytes / 1024).toFixed(1)} KB。`);
  } finally {
    clearTimeout(timeout);
    child.kill();
    await server.close();
    // 等待无头浏览器进程释放临时配置目录句柄后再清理
    await new Promise((r) => setTimeout(r, 200));
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // 忽略 Windows 下浏览器子进程偶发的目录释放延迟
    }
  }
}

main().catch((err) => {
  console.error("烘焙失败:", err);
  process.exit(1);
});
