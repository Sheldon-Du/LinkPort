import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { configureMacHelper } from "./setup-macos.mjs";

const source = path.dirname(fileURLToPath(import.meta.url));
const host = "com.webvideoextractor.local";
const windows = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
const registry = ["Google\\Chrome", "Microsoft\\Edge"].map(browser =>
  `HKCU\\Software\\${browser}\\NativeMessagingHosts\\${host}`);
const files = {
  ytdlp: {
    url: "https://github.com/yt-dlp/yt-dlp/releases/download/2026.10.26/yt-dlp.exe",
    hash: "f5389d3698ecde4ef06f4e6b1ce0294fe9ac1396228c8990b8d3416d6d177a7d"
  },
  ffmpeg: {
    url: "https://github.com/GyanD/codexffmpeg/releases/download/9.0.2/ffmpeg-9.0.2-essentials_build.7z",
    hash: "4705843ccaaf54257c16ad90f3e952ece33c17df964ecf7bfdbb0f49c7171077"
  }
};
const ffmpegHash = "3256173f3f8bffd7df12227c68adf68025edb1832273a9530688a7bb1ed8edec";
const ffprobeHash = "f0d36ecbbdd3bcfac3efa078c96c7271c2e68b3810595552ac3b7f17e9a65c52";

function run(program, args, ignoreFailure = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: "inherit", windowsHide: true, shell: false });
    child.once("error", reject);
    child.once("close", code => {
      if (code === 0 || ignoreFailure) resolve();
      else reject(new Error(`${path.basename(program)} 退出代码 ${code}`));
    });
  });
}

async function digest(file) {
  const hash = createHash("sha256");
  for await (const data of createReadStream(file)) hash.update(data);
  return hash.digest("hex");
}

async function verify(file, expected) {
  return (await digest(file).catch(() => "")) === expected;
}

async function download(asset, file) {
  await run(path.join(windows, "curl.exe"), [
    "--fail", "--location", "--proto", "=https", "--proto-redir", "=https", "--retry", "1",
    "--connect-timeout", "20", "--max-time", "180", "--output", file, asset.url
  ]);
  if (!await verify(file, asset.hash)) throw new Error(`${path.basename(file)} 的 SHA-256 校验失败。`);
}

async function extensionOrigin() {
  const manifest = JSON.parse(await readFile(path.join(source, "..", "manifest.json"), "utf8"));
  const id = createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest("hex").slice(0, 32)
    .replace(/[0-9a-f]/gu, value => "abcdefghijklmnop"[parseInt(value, 16)]);
  return `chrome-extension://${id}/`;
}

async function install() {
  if (Number(process.versions.node.split(".")[0]) < 22) {
    throw new Error("需要 Node.js 22 或更新版本。");
  }
  if (process.platform === "darwin") {
    const args = process.argv.slice(2);
    await configureMacHelper({ home: homedir(), source, host, origin: await extensionOrigin(), args });
    console.log(args[0] === "--unregister" ? "已清除浏览器中的本机助手注册。" :
      "Mac 本机助手已安装。请打开 Chrome 或 Edge，再到 YouTube 页面使用扩展。");
    return;
  }
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error("此安装包适用于 macOS 或 Windows x64。");
  }
  if (process.argv[2] === "--unregister") {
    for (const key of registry) {
      await run(path.join(windows, "reg.exe"), ["delete", key, "/f", "/reg:32"], true);
    }
    console.log("已清除浏览器中的本机助手注册。");
    return;
  }
  const prepareOnly = process.argv[2] === "--prepare-only";
  if (!process.env.LOCALAPPDATA || (prepareOnly && !process.argv[3])) throw new Error("无法定位安装目录。");
  const target = prepareOnly ? path.resolve(process.argv[3]) : path.join(process.env.LOCALAPPDATA, "WebVideoExtractor");
  await mkdir(target, { recursive: true });
  const stage = await mkdtemp(path.join(target, ".setup-"));
  try {
    const ytdlp = path.join(target, "yt-dlp.exe");
    const ffmpeg = path.join(target, "ffmpeg.exe");
    const ffprobe = path.join(target, "ffprobe.exe");
    if (!await verify(ytdlp, files.ytdlp.hash)) {
      console.log("正在获取 yt-dlp 2026.10.26…");
      const downloaded = path.join(stage, "yt-dlp.exe");
      await download(files.ytdlp, downloaded);
      await rename(downloaded, ytdlp);
    }
    if (!await verify(ffmpeg, ffmpegHash) || !await verify(ffprobe, ffprobeHash)) {
      console.log("正在获取 FFmpeg 9.0.2…");
      const archive = path.join(stage, "ffmpeg.7z");
      const base = "ffmpeg-9.0.2-essentials_build/bin/";
      await download(files.ffmpeg, archive);
      await run(path.join(windows, "tar.exe"), [
        "-xf", archive, "-C", stage, base + "ffmpeg.exe", base + "ffprobe.exe"
      ]);
      for (const [name, destination, expected] of [
        ["ffmpeg.exe", ffmpeg, ffmpegHash], ["ffprobe.exe", ffprobe, ffprobeHash]
      ]) {
        const extracted = path.join(stage, base, name);
        if (!await verify(extracted, expected)) throw new Error(`${name} 的 SHA-256 校验失败。`);
        await rename(extracted, destination);
      }
    }

    const origin = await extensionOrigin();
    const executable = path.join(target, "VideoExtractorHost.exe");
    await copyFile(path.join(source, "VideoExtractorHost.exe"), executable);
    await copyFile(path.join(source, "host.mjs"), path.join(target, "host.mjs"));
    await writeFile(path.join(target, "node-path.txt"), process.execPath, "utf8");
    await writeFile(path.join(target, "config.json"), JSON.stringify({ ytdlp, ffmpeg, origin }), "utf8");
    const registration = path.join(target, host + ".json");
    await writeFile(registration, JSON.stringify({
      name: host, description: "Web Video Extractor local helper", path: executable,
      type: "stdio", allowed_origins: [origin]
    }), "utf8");
    if (!prepareOnly) {
      for (const key of registry) {
        await run(path.join(windows, "reg.exe"), ["add", key, "/ve", "/t", "REG_SZ", "/d", registration, "/f", "/reg:32"]);
      }
    }
    console.log(prepareOnly ? "Local helper files prepared." : "本机助手已安装。请加载新版扩展，然后打开 YouTube 页面。");
  } finally {
    if (path.dirname(stage) === target && path.basename(stage).startsWith(".setup-")) {
      await rm(stage, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
    }
  }
}

try {
  await install();
} catch (error) {
  console.error("本机助手没有安装成功。", error.message);
  process.exitCode = 1;
}
