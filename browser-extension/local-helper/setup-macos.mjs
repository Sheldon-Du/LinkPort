import { constants } from "node:fs";
import { access, chmod, copyFile, mkdir, mkdtemp, rename, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";

const browsers = [["Google", "Chrome"], ["Microsoft Edge"]];

function shQuote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function macLauncher(node, script, downloads) {
  return `#!/bin/sh
unset NODE_OPTIONS NODE_PATH
export WEB_VIDEO_EXTRACTOR_DOWNLOADS=${shQuote(downloads)}
exec ${shQuote(node)} ${shQuote(script)} "$@"
`;
}

async function writeAtomic(destination, contents) {
  const folder = path.dirname(destination);
  await mkdir(folder, { recursive: true });
  const stage = await mkdtemp(path.join(folder, ".web-video-extractor-"));
  const file = path.join(stage, "manifest.json");
  try {
    await writeFile(file, contents, { mode: 0o600 });
    await rename(file, destination);
  } finally {
    await rm(file, { force: true });
    await rmdir(stage).catch(() => {});
  }
}

export async function configureMacHelper({ home, source, host, origin, args }) {
  const applicationSupport = path.join(home, "Library", "Application Support");
  const registrationPaths = browsers.map(browser =>
    path.join(applicationSupport, ...browser, "NativeMessagingHosts", host + ".json"));
  if (args[0] === "--unregister") {
    await Promise.all(registrationPaths.map(file => rm(file, { force: true })));
    return;
  }

  const [node, ytdlp, ffmpeg] = args;
  if (![node, ytdlp, ffmpeg].every(file => typeof file === "string" && path.isAbsolute(file))) {
    throw new Error("请用 Install-Local-Helper.command 定位 Node.js、yt-dlp 和 FFmpeg。");
  }
  const ffprobe = path.join(path.dirname(ffmpeg), "ffprobe");
  await Promise.all([node, ytdlp, ffmpeg, ffprobe].map(async file => {
    try {
      await access(file, constants.X_OK);
    } catch {
      throw new Error(`找不到可运行的组件 ${file}。`);
    }
  }));

  const target = path.join(applicationSupport, "WebVideoExtractor");
  await mkdir(target, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(path.join(target, ".setup-"));
  const launcherName = "VideoExtractorHost.sh";
  try {
    await copyFile(path.join(source, "host.mjs"), path.join(stage, "host.mjs"));
    await writeFile(path.join(stage, "config.json"), JSON.stringify({ ytdlp, ffmpeg, origin }), { mode: 0o600 });
    const stagedLauncher = path.join(stage, launcherName);
    await writeFile(stagedLauncher, macLauncher(node, path.join(target, "host.mjs"), path.join(home, "Downloads")));
    await chmod(stagedLauncher, 0o700);
    // Publish the launcher after the script and its configuration are in place.
    for (const file of ["host.mjs", "config.json", launcherName]) {
      await rename(path.join(stage, file), path.join(target, file));
    }
  } finally {
    for (const file of ["host.mjs", "config.json", launcherName]) {
      await rm(path.join(stage, file), { force: true });
    }
    await rmdir(stage).catch(() => {});
  }

  const registration = JSON.stringify({
    name: host, description: "Web Video Extractor local helper", path: path.join(target, launcherName),
    type: "stdio", allowed_origins: [origin]
  }, null, 2);
  for (const file of registrationPaths) await writeAtomic(file, registration);
}
